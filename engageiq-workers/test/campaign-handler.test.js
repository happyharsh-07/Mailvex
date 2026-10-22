import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  CAMPAIGN_STATUS_COMPLETED,
  CAMPAIGN_STATUS_FAILED,
  CampaignStartHandler,
  SUBJECT_CAMPAIGN_CHUNK,
  SUBJECT_CAMPAIGN_DLQ,
  SUBJECT_CAMPAIGN_START,
  validateCampaignStart,
} from '../src/workers/email/batcher.js';
import { CampaignChunkHandler } from '../src/workers/email/campaign-chunk-handler.js';
import { CampaignScheduler } from '../src/workers/email/campaign-scheduler.js';
import { MAX_ATTEMPTS, STATUS_FAILED, STATUS_SENT, SUBJECT_EVENTS } from '../src/workers/email/handler.js';
import { MockPublisher, makeMockMsg, testLogger } from './helpers.js';

class MockSegmentDB {
  constructor(contacts = [], status = 'queued') {
    this.contacts = contacts;
    this.status = status;
    this.fetchErr = null;
    this.startedTotal = null;
    this.completedEmpty = false;
  }

  async getCampaignStatus() {
    return this.status;
  }

  async fetchSegmentContactsBatch(_ws, _seg, afterId, limit) {
    if (this.fetchErr) throw this.fetchErr;
    const idx = afterId ? this.contacts.findIndex((c) => c.id === afterId) + 1 : 0;
    return this.contacts.slice(idx, idx + limit);
  }

  async bulkInsertCampaignRecipients(_cId, _ws, contacts) {
    return contacts.map((c) => ({ id: `rec-${c.id}`, email: c.email, name: c.name }));
  }

  async updateCampaignStarted(_cId, _ws, total) {
    this.startedTotal = total;
  }

  async markCampaignCompleteEmpty() {
    this.completedEmpty = true;
  }

  async updateCampaignFailed() {}
}

class MockChunkDB {
  constructor(opts = {}) {
    this.statuses = opts.statuses ?? {};
    this.totalRecipients = opts.totalRecipients ?? 3;
    this.sentCount = opts.sentCount ?? 0;
    this.failedCount = opts.failedCount ?? 0;
    this.completed = false;
    this.incErr = opts.incErr ?? null;
  }

  async getCampaignRecipientStatus(recipientId) {
    return this.statuses[recipientId] ?? 'queued';
  }

  async markCampaignRecipientSending(recipientId) {
    this.statuses[recipientId] = 'sending';
  }

  async markCampaignRecipientSent(recipientId) {
    this.statuses[recipientId] = 'sent';
  }

  async markCampaignRecipientFailed(recipientId) {
    this.statuses[recipientId] = 'failed';
  }

  async incrementCampaignCounts(_cId, _ws, sent, failed) {
    if (this.incErr) throw this.incErr;
    this.sentCount += sent;
    this.failedCount += failed;
    return {
      sentCount: this.sentCount,
      failedCount: this.failedCount,
      totalRecipients: this.totalRecipients,
    };
  }

  async markCampaignComplete() {
    if (this.totalRecipients > 0 && this.sentCount + this.failedCount >= this.totalRecipients) {
      this.completed = true;
      return true;
    }
    return false;
  }
}

function startPayload() {
  return {
    jobId: 'job-c1',
    workspaceId: 'ws-1',
    campaignId: 'camp-1',
    segmentId: 'seg-1',
    sender: { email: 'news@acme.com', name: 'Acme' },
    subject: 'Newsletter',
    html: '<p>Hi</p>',
    text: 'Hi',
  };
}

function chunkPayload(recipients) {
  return {
    campaignId: 'camp-1',
    workspaceId: 'ws-1',
    chunkId: 'camp-1-chunk-0',
    sender: { email: 'news@acme.com', name: 'Acme' },
    subject: 'Newsletter',
    html: '<p>Hi</p>',
    text: 'Hi',
    recipients,
  };
}

describe('CampaignStartHandler & CampaignChunkHandler & CampaignScheduler', () => {
  it('marks empty segment complete and publishes no chunks', async () => {
    const db = new MockSegmentDB([]);
    const pub = new MockPublisher();
    const h = new CampaignStartHandler(db, pub, 500, testLogger);

    const msg = makeMockMsg(startPayload(), 1);
    await h.handle({}, msg);

    assert.equal(msg.acked, true);
    assert.equal(db.completedEmpty, true);
    assert.equal(pub.msgs.length, 0);
  });

  it('streams 2300 contacts across 5 deterministic chunks', async () => {
    const contacts = Array.from({ length: 2300 }, (_, i) => ({
      id: `c-${String(i).padStart(4, '0')}`,
      email: `user${i}@example.com`,
      name: `User ${i}`,
    }));
    const db = new MockSegmentDB(contacts);
    const pub = new MockPublisher();
    const h = new CampaignStartHandler(db, pub, 500, testLogger);

    const msg = makeMockMsg(startPayload(), 1);
    await h.handle({}, msg);

    assert.equal(msg.acked, true);
    assert.equal(db.startedTotal, 2300);
    const chunks = pub.bySubject(SUBJECT_CAMPAIGN_CHUNK);
    assert.equal(chunks.length, 5);
    assert.equal(chunks[0].msgId, 'camp-1-chunk-0');
    assert.equal(chunks[0].payload.recipients.length, 500);
    assert.equal(chunks[4].msgId, 'camp-1-chunk-4');
    assert.equal(chunks[4].payload.recipients.length, 300);
  });

  it('skips terminal campaigns and naks on DB fetch error', async () => {
    for (const status of [CAMPAIGN_STATUS_COMPLETED, CAMPAIGN_STATUS_FAILED]) {
      const h = new CampaignStartHandler(new MockSegmentDB([], status), new MockPublisher(), 500, testLogger);
      const msg = makeMockMsg(startPayload(), 1);
      await h.handle({}, msg);
      assert.equal(msg.acked, true);
    }

    const dbErr = new MockSegmentDB();
    dbErr.fetchErr = new Error('db error');
    const h2 = new CampaignStartHandler(dbErr, new MockPublisher(), 500, testLogger);
    const m2 = makeMockMsg(startPayload(), 1);
    await h2.handle({}, m2);
    assert.equal(m2.naked, true);

    assert.throws(() => validateCampaignStart({ ...startPayload(), segmentId: '' }));
  });

  it('processes chunk recipients and marks campaign complete', async () => {
    const ses = { async sendEmail() { return { messageId: 'ses-1' }; } };
    const db = new MockChunkDB({ totalRecipients: 2 });
    const pub = new MockPublisher();
    const limiter = { async acquire() { return 0; } };
    const h = new CampaignChunkHandler(ses, db, limiter, pub, testLogger);

    const msg = makeMockMsg(
      chunkPayload([
        { recipientId: 'r1', email: 'a@x.com' },
        { recipientId: 'r2', email: 'b@x.com' },
      ]),
      1,
    );
    await h.handle({}, msg);

    assert.equal(msg.acked, true);
    assert.equal(db.completed, true);
    assert.equal(db.sentCount, 2);
    assert.equal(pub.bySubject(SUBJECT_EVENTS).length, 2);
  });

  it('handles mixed permanent + duplicate + transient errors and routes to DLQ at max attempts', async () => {
    const permErr = Object.assign(new Error('MessageRejected'), { name: 'MessageRejected' });
    const ses = {
      async sendEmail(input) {
        if (input.to[0] === 'perm@x.com') throw permErr;
        if (input.to[0] === 'trans@x.com') throw new Error('throttled');
        return { messageId: 'ses-ok' };
      },
    };
    const db = new MockChunkDB({
      statuses: { r_dup: STATUS_SENT },
      totalRecipients: 4,
    });
    const pub = new MockPublisher();
    const limiter = { async acquire() { return 0; } };
    const h = new CampaignChunkHandler(ses, db, limiter, pub, testLogger);

    const recipients = [
      { recipientId: 'r_dup', email: 'dup@x.com' },
      { recipientId: 'r_ok', email: 'ok@x.com' },
      { recipientId: 'r_perm', email: 'perm@x.com' },
      { recipientId: 'r_trans', email: 'trans@x.com' },
    ];

    // Attempt 1 -> nak
    const m1 = makeMockMsg(chunkPayload(recipients), 1);
    await h.handle({}, m1);
    assert.equal(m1.naked, true);
    assert.equal(db.statuses.r_ok, 'sent');
    assert.equal(db.statuses.r_perm, 'failed');

    // Attempt MAX_ATTEMPTS -> DLQ + term
    const mLast = makeMockMsg(chunkPayload([{ recipientId: 'r_trans', email: 'trans@x.com' }]), MAX_ATTEMPTS);
    await h.handle({}, mLast);
    assert.equal(mLast.termed, true);
    assert.equal(db.statuses.r_trans, STATUS_FAILED);
    assert.equal(pub.bySubject(SUBJECT_CAMPAIGN_DLQ).length, 1);
  });

  it('terms malformed chunk payloads', async () => {
    const h = new CampaignChunkHandler({}, new MockChunkDB(), {}, new MockPublisher(), testLogger);
    const bad = makeMockMsg('{bad');
    await h.handle({}, bad);
    assert.equal(bad.termed, true);

    const empty = makeMockMsg(chunkPayload([]));
    await h.handle({}, empty);
    assert.equal(empty.termed, true);
  });

  it('fires due scheduled campaigns via CampaignScheduler', async () => {
    const db = {
      async getDueCampaigns() {
        return [
          {
            id: 'c1',
            workspaceId: 'ws-1',
            segmentId: 'seg-1',
            senderEmail: 'hi@acme.com',
            senderName: 'Acme',
            replyTo: '',
            subject: 'Due',
            htmlBody: '<p>Hi</p>',
            textBody: 'Hi',
          },
        ];
      },
    };
    const pub = new MockPublisher();
    const sched = new CampaignScheduler(db, pub, 60_000, testLogger);
    await sched.poll();

    assert.equal(pub.bySubject(SUBJECT_CAMPAIGN_START).length, 1);
    assert.equal(pub.msgs[0].payload.campaignId, 'c1');
  });
});
