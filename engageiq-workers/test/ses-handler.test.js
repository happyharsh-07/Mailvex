import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { VerificationStatus } from '../src/infra/ses/client.js';
import { DomainCleanupScheduler, SUBJECT_DOMAIN_EXPIRED } from '../src/workers/ses/cleanup-scheduler.js';
import {
  DomainVerifyHandler,
  POLL_INTERVAL_MS,
  REMINDER_AFTER_ATTEMPT,
  RETRY_DELAYS_MS,
  SUBJECT_DOMAIN_REMINDER,
  SUBJECT_DOMAIN_VERIFIED,
} from '../src/workers/ses/handler.js';
import { MockPublisher, makeMockMsg, testLogger } from './helpers.js';

class MockSESChecker {
  constructor(status = VerificationStatus.Verified, err = null) {
    this.status = status;
    this.err = err;
    this.calls = 0;
  }

  async checkDomainVerification() {
    this.calls += 1;
    if (this.err) throw this.err;
    return this.status;
  }
}

class MockDomainDB {
  constructor(opts = {}) {
    this.domainStatus = opts.domainStatus ?? 'verifying';
    this.statusErr = opts.statusErr ?? null;
    this.updateErr = opts.updateErr ?? null;
    this.calls = [];
  }

  async getDomainStatus() {
    if (this.statusErr) throw this.statusErr;
    return this.domainStatus;
  }

  async updateDomainVerified(domainId, workspaceId) {
    this.calls.push({ method: 'verified', domainId, workspaceId });
    if (this.updateErr) throw this.updateErr;
  }

  async updateDomainPending(domainId, workspaceId, attempts) {
    this.calls.push({ method: 'pending', domainId, workspaceId, attempts });
    if (this.updateErr) throw this.updateErr;
  }

  async updateDomainFailed(domainId, workspaceId, attempts) {
    this.calls.push({ method: 'failed', domainId, workspaceId, attempts });
    if (this.updateErr) throw this.updateErr;
  }
}

function defaultPayload() {
  return {
    domainId: '00000000-0000-0000-0000-000000000001',
    workspaceId: '00000000-0000-0000-0000-000000000002',
    domain: 'acme.com',
  };
}

describe('DomainVerifyHandler & DomainCleanupScheduler', () => {
  it('acks, updates DB, and publishes verified event when SES returns Verified', async () => {
    const ses = new MockSESChecker(VerificationStatus.Verified);
    const db = new MockDomainDB();
    const pub = new MockPublisher();
    const h = new DomainVerifyHandler(ses, db, pub, testLogger);

    const msg = makeMockMsg(defaultPayload(), 1);
    await h.handle({}, msg);

    assert.equal(msg.acked, true);
    assert.equal(db.calls[0].method, 'verified');
    assert.equal(pub.bySubject(SUBJECT_DOMAIN_VERIFIED).length, 1);
  });

  it('naks with backoff on Pending and never auto-terminates over 50 attempts', async () => {
    const ses = new MockSESChecker(VerificationStatus.Pending);
    const db = new MockDomainDB();
    const h = new DomainVerifyHandler(ses, db, new MockPublisher(), testLogger);

    for (let attempt = 1; attempt <= 50; attempt += 1) {
      const msg = makeMockMsg(defaultPayload(), attempt);
      await h.handle({}, msg);
      assert.equal(msg.termed, false);
      assert.equal(msg.naked, true);
      assert.equal(msg.nakDelayMs, h.nextDelay(attempt));
    }
    assert.equal(h.nextDelay(100), RETRY_DELAYS_MS[RETRY_DELAYS_MS.length - 1]);
  });

  it('publishes reminder exactly at attempt 3', async () => {
    const ses = new MockSESChecker(VerificationStatus.Pending);
    const db = new MockDomainDB();
    const pub = new MockPublisher();
    const h = new DomainVerifyHandler(ses, db, pub, testLogger);

    await h.handle({}, makeMockMsg(defaultPayload(), 1));
    await h.handle({}, makeMockMsg(defaultPayload(), 2));
    assert.equal(pub.msgs.length, 0);

    await h.handle({}, makeMockMsg(defaultPayload(), REMINDER_AFTER_ATTEMPT));
    assert.equal(pub.bySubject(SUBJECT_DOMAIN_REMINDER).length, 1);

    await h.handle({}, makeMockMsg(defaultPayload(), 4));
    assert.equal(pub.bySubject(SUBJECT_DOMAIN_REMINDER).length, 1);
  });

  it('acks and marks failed when SES returns Failed', async () => {
    const ses = new MockSESChecker(VerificationStatus.Failed);
    const db = new MockDomainDB();
    const h = new DomainVerifyHandler(ses, db, new MockPublisher(), testLogger);

    const msg = makeMockMsg(defaultPayload(), 1);
    await h.handle({}, msg);
    assert.equal(msg.acked, true);
    assert.equal(db.calls[0].method, 'failed');
  });

  it('naks with PollInterval on SES API or DB failures', async () => {
    const h1 = new DomainVerifyHandler(
      new MockSESChecker(VerificationStatus.Pending, new Error('ses timeout')),
      new MockDomainDB(),
      new MockPublisher(),
      testLogger,
    );
    const m1 = makeMockMsg(defaultPayload(), 2);
    await h1.handle({}, m1);
    assert.equal(m1.naked, true);
    assert.equal(m1.nakDelayMs, POLL_INTERVAL_MS);

    const h2 = new DomainVerifyHandler(
      new MockSESChecker(VerificationStatus.Verified),
      new MockDomainDB({ updateErr: new Error('db err') }),
      new MockPublisher(),
      testLogger,
    );
    const m2 = makeMockMsg(defaultPayload(), 1);
    await h2.handle({}, m2);
    assert.equal(m2.naked, true);
    assert.equal(m2.nakDelayMs, POLL_INTERVAL_MS);
  });

  it('terms malformed, empty-field, or deleted/missing domains without calling SES', async () => {
    for (const domainStatus of ['', 'deleting', 'deleted']) {
      const ses = new MockSESChecker();
      const h = new DomainVerifyHandler(ses, new MockDomainDB({ domainStatus }), new MockPublisher(), testLogger);
      const msg = makeMockMsg(defaultPayload(), 1);
      await h.handle({}, msg);
      assert.equal(msg.termed, true);
      assert.equal(ses.calls, 0);
    }

    const ses = new MockSESChecker();
    const h = new DomainVerifyHandler(ses, new MockDomainDB(), new MockPublisher(), testLogger);
    const bad = makeMockMsg('not json');
    await h.handle({}, bad);
    assert.equal(bad.termed, true);

    const missing = makeMockMsg({ domainId: 'x', workspaceId: 'y', domain: '' });
    await h.handle({}, missing);
    assert.equal(missing.termed, true);
    assert.equal(ses.calls, 0);
  });

  it('expires stale domains in DomainCleanupScheduler', async () => {
    const expired = [];
    const db = {
      async getStaleVerifyingDomains() {
        return [
          { id: 'd1', workspaceId: 'w1', domain: 'old.com', ownerEmail: 'o@old.com', ownerName: 'Owner' },
        ];
      },
      async markDomainExpired(id) {
        expired.push(id);
      },
    };
    const pub = new MockPublisher();
    const sched = new DomainCleanupScheduler(db, pub, 60_000, 30 * 86_400_000, testLogger);
    await sched.sweep();

    assert.deepEqual(expired, ['d1']);
    assert.equal(pub.bySubject(SUBJECT_DOMAIN_EXPIRED).length, 1);
    assert.equal(pub.msgs[0].payload.domain, 'old.com');
  });
});
