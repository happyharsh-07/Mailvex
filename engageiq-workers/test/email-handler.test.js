import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_ATTEMPTS,
  RETRY_DELAYS_MS,
  STATUS_BOUNCED,
  STATUS_FAILED,
  STATUS_SENT,
  SUBJECT_DLQ,
  SUBJECT_EVENTS,
  TransactionalEmailHandler,
  nextDelay,
  validatePayload,
} from '../src/workers/email/handler.js';
import { Renderer, htmlToText } from '../src/workers/email/renderer.js';
import { MockPublisher, makeMockMsg, testLogger } from './helpers.js';

class MockSES {
  constructor(messageId = 'ses-msg-1', err = null) {
    this.messageId = messageId;
    this.err = err;
    this.calls = [];
  }

  async sendEmail(input) {
    this.calls.push(input);
    if (this.err) throw this.err;
    return { messageId: this.messageId };
  }
}

class MockEmailDB {
  constructor(opts = {}) {
    this.status = opts.status ?? 'queued';
    this.statusErr = opts.statusErr ?? null;
    this.sendingErr = opts.sendingErr ?? null;
    this.sentErr = opts.sentErr ?? null;
    this.calls = [];
  }

  async getEmailSendStatus(sendId) {
    this.calls.push({ method: 'get_status', sendId });
    if (this.statusErr) throw this.statusErr;
    return this.status;
  }

  async updateEmailSendSending(sendId) {
    this.calls.push({ method: 'sending', sendId });
    if (this.sendingErr) throw this.sendingErr;
  }

  async updateEmailSendSent(sendId, _ws, msgId) {
    this.calls.push({ method: 'sent', sendId, value: msgId });
    if (this.sentErr) throw this.sentErr;
    this.status = STATUS_SENT;
  }

  async updateEmailSendFailed(sendId, _ws, reason) {
    this.calls.push({ method: 'failed', sendId, value: reason });
    this.status = STATUS_FAILED;
  }
}

class MockLimiter {
  constructor(err = null, waitMs = 0) {
    this.err = err;
    this.waitMs = waitMs;
    this.calls = 0;
  }

  async acquire() {
    this.calls += 1;
    if (this.err) throw this.err;
    return this.waitMs;
  }
}

function validPayload() {
  return {
    jobId: 'job-001',
    workspaceId: 'ws-001',
    sendId: 'send-001',
    to: [{ email: 'user@example.com', name: 'Alice' }],
    from: { email: 'no-reply@acme.com', name: 'Acme' },
    replyTo: 'support@acme.com',
    subject: 'Welcome!',
    html: '<h1>Hello</h1>',
    text: 'Hello',
    tags: { campaign: 'onboarding' },
    provider: 'ses',
  };
}

describe('TransactionalEmailHandler & Renderer', () => {
  it('sends valid email, updates DB, publishes delivery event, and acks', async () => {
    const ses = new MockSES('ses-123');
    const db = new MockEmailDB();
    const lim = new MockLimiter();
    const pub = new MockPublisher();
    const h = new TransactionalEmailHandler(ses, db, lim, pub, testLogger);

    const msg = makeMockMsg(validPayload(), 1);
    await h.handle({}, msg);

    assert.equal(msg.acked, true);
    assert.equal(ses.calls.length, 1);
    assert.deepEqual(db.calls.map((c) => c.method), ['get_status', 'sending', 'sent']);
    assert.equal(pub.msgs.length, 1);
    assert.equal(pub.msgs[0].subject, SUBJECT_EVENTS);
    assert.equal(pub.msgs[0].payload.status, STATUS_SENT);
    assert.equal(pub.msgs[0].msgId, 'delivery-send-001-sent');
  });

  it('naks on transient SES failure before max attempts', async () => {
    const ses = new MockSES('', new Error('temporary network timeout'));
    const db = new MockEmailDB();
    const pub = new MockPublisher();
    const h = new TransactionalEmailHandler(ses, db, new MockLimiter(), pub, testLogger);
    h.setClassifier(() => false);

    const msg = makeMockMsg(validPayload(), 1);
    await h.handle({}, msg);

    assert.equal(msg.naked, true);
    assert.equal(pub.msgs.length, 0);
  });

  it('routes to DLQ and terms on max attempts', async () => {
    const ses = new MockSES('', new Error('service unavailable'));
    const db = new MockEmailDB();
    const pub = new MockPublisher();
    const h = new TransactionalEmailHandler(ses, db, new MockLimiter(), pub, testLogger);
    h.setClassifier(() => false);

    const msg = makeMockMsg(validPayload(), MAX_ATTEMPTS);
    await h.handle({}, msg);

    assert.equal(msg.termed, true);
    assert.equal(pub.bySubject(SUBJECT_DLQ).length, 1);
    assert.equal(pub.bySubject(SUBJECT_DLQ)[0].msgId, 'dlq-send-001');
    assert.equal(pub.bySubject(SUBJECT_EVENTS)[0].payload.status, STATUS_FAILED);
  });

  it('acks and marks failed on permanent SES error', async () => {
    const err = Object.assign(new Error('MessageRejected'), { name: 'MessageRejected' });
    const ses = new MockSES('', err);
    const db = new MockEmailDB();
    const pub = new MockPublisher();
    const h = new TransactionalEmailHandler(ses, db, new MockLimiter(), pub, testLogger);

    const msg = makeMockMsg(validPayload(), 1);
    await h.handle({}, msg);

    assert.equal(msg.acked, true);
    assert.equal(db.status, STATUS_FAILED);
    assert.equal(pub.bySubject(SUBJECT_EVENTS)[0].payload.status, STATUS_FAILED);
  });

  it('terms malformed and invalid payloads without calling SES', async () => {
    const ses = new MockSES();
    const h = new TransactionalEmailHandler(ses, new MockEmailDB(), new MockLimiter(), new MockPublisher(), testLogger);

    const badJson = makeMockMsg('not json');
    await h.handle({}, badJson);
    assert.equal(badJson.termed, true);

    const p = validPayload();
    p.to = [];
    const badFields = makeMockMsg(p);
    await h.handle({}, badFields);
    assert.equal(badFields.termed, true);
    assert.equal(ses.calls.length, 0);
  });

  it('skips duplicate sends already marked sent or bounced', async () => {
    for (const status of [STATUS_SENT, STATUS_BOUNCED]) {
      const ses = new MockSES();
      const db = new MockEmailDB({ status });
      const h = new TransactionalEmailHandler(ses, db, new MockLimiter(), new MockPublisher(), testLogger);

      const msg = makeMockMsg(validPayload(), 1);
      await h.handle({}, msg);
      assert.equal(msg.acked, true);
      assert.equal(ses.calls.length, 0);
    }
  });

  it('naks when DB idempotency check or rate limit fails', async () => {
    const h1 = new TransactionalEmailHandler(
      new MockSES(),
      new MockEmailDB({ statusErr: new Error('db down') }),
      new MockLimiter(),
      new MockPublisher(),
      testLogger,
    );
    const m1 = makeMockMsg(validPayload(), 1);
    await h1.handle({}, m1);
    assert.equal(m1.naked, true);

    const h2 = new TransactionalEmailHandler(
      new MockSES(),
      new MockEmailDB(),
      new MockLimiter(new Error('rate limit exceeded')),
      new MockPublisher(),
      testLogger,
    );
    const m2 = makeMockMsg(validPayload(), 1);
    await h2.handle({}, m2);
    assert.equal(m2.naked, true);
  });

  it('acks if SES accepted even when DB updateEmailSendSent fails or event publish fails', async () => {
    const ses = new MockSES('ses-ok');
    const db = new MockEmailDB({ sentErr: new Error('db blip') });
    const pub = new MockPublisher(new Error('nats blip'));
    const h = new TransactionalEmailHandler(ses, db, new MockLimiter(), pub, testLogger);

    const msg = makeMockMsg(validPayload(), 1);
    await h.handle({}, msg);
    assert.equal(msg.acked, true);
  });

  it('generates plain-text fallback from HTML when text is empty', async () => {
    const ses = new MockSES('ses-1');
    const h = new TransactionalEmailHandler(ses, new MockEmailDB(), new MockLimiter(), new MockPublisher(), testLogger);

    const p = validPayload();
    p.text = '';
    p.html = '<p>Hello &amp; <b>world</b>!</p>';
    await h.handle({}, makeMockMsg(p, 1));

    assert.equal(ses.calls[0].textBody, 'Hello & world !');
  });

  it('validates payloads and nextDelay schedule', () => {
    assert.throws(() => validatePayload(null));
    assert.throws(() => validatePayload({ ...validPayload(), sendId: '' }));
    assert.throws(() => validatePayload({ ...validPayload(), to: [{ email: '' }] }));
    assert.throws(() => validatePayload({ ...validPayload(), from: { email: '' } }));
    assert.throws(() => validatePayload({ ...validPayload(), subject: '' }));
    assert.throws(() => validatePayload({ ...validPayload(), html: '', text: '' }));
    assert.throws(() => validatePayload({ ...validPayload(), provider: 'mailgun' }));
    assert.doesNotThrow(() => validatePayload(validPayload()));

    assert.equal(nextDelay(0), RETRY_DELAYS_MS[0]);
    assert.equal(nextDelay(1), RETRY_DELAYS_MS[0]);
    assert.equal(nextDelay(5), RETRY_DELAYS_MS[4]);
    assert.equal(nextDelay(99), RETRY_DELAYS_MS[RETRY_DELAYS_MS.length - 1]);

    const r = new Renderer();
    assert.throws(() => r.render({ subject: 'Hi', html: '', text: '' }));
    assert.equal(htmlToText('<div>Hi&nbsp;all&lt;3&gt;</div>'), 'Hi all<3>');
  });
});
