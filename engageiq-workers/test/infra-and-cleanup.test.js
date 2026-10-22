import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RetentionPolicy } from 'nats';
import { NatsClient, STREAM_CONFIGS } from '../src/infra/nats/client.js';
import { PostgresClient } from '../src/infra/postgres/client.js';
import { ErrLockNotAcquired, RedisClient } from '../src/infra/redis/client.js';
import { SesClient, VerificationStatus, isPermanentError } from '../src/infra/ses/client.js';
import { ConsumerRegistry } from '../src/queue/consumers/registry.js';
import { Publisher } from '../src/queue/producers/publisher.js';
import { DataCleanupScheduler, SWEEP_BATCH } from '../src/workers/cleanup/scheduler.js';
import { createMetricsRequestHandler } from '../src/workers.js';
import { register } from '../src/observability/metrics.js';
import { InMemoryRedis, makeMockMsg, testLogger } from './helpers.js';

describe('DataCleanupScheduler, Infra Clients, Queue & Metrics HTTP Server', () => {
  it('sweeps audit_logs and events_raw in batches', async () => {
    let auditCalls = 0;
    let eventCalls = 0;
    const db = {
      async deleteOldAuditLogs() {
        auditCalls += 1;
        return auditCalls === 1 ? SWEEP_BATCH : 5;
      },
      async deleteOldEvents() {
        eventCalls += 1;
        return 12;
      },
    };
    const sched = new DataCleanupScheduler(db, 60_000, 45 * 86_400_000, testLogger);
    await sched.sweep(new AbortController().signal);
    assert.equal(auditCalls, 2);
    assert.equal(eventCalls, 1);
  });

  it('ensures all 7 JetStream streams on NatsClient.create', async () => {
    const added = [];
    const updated = [];
    const fakeNc = {
      status: async function* () {},
      async jetstreamManager() {
        return {
          streams: {
            async info(name) {
              if (name === 'DOMAIN') return {};
              const err = new Error('stream not found');
              err.code = '404';
              throw err;
            },
            async add(cfg) {
              added.push(cfg.name);
            },
            async update(name) {
              updated.push(name);
            },
          },
        };
      },
      jetstream() {
        return {};
      },
      async close() {},
      async drain() {},
    };

    const client = await NatsClient.create('nats://localhost:4222', testLogger, {
      connectFn: async () => fakeNc,
    });
    assert.deepEqual(updated, ['DOMAIN']);
    assert.equal(added.length, STREAM_CONFIGS.length - 1);
    assert.equal(STREAM_CONFIGS.find((s) => s.name === 'CAMPAIGN').retention, RetentionPolicy.Workqueue);
    await client.close();
  });

  it('acquires and releases Redis locks atomically', async () => {
    const rdb = new RedisClient(new InMemoryRedis(), testLogger);
    await rdb.acquireLock('k1', 'owner-1', 5000);
    await assert.rejects(() => rdb.acquireLock('k1', 'owner-2', 5000), (err) => err === ErrLockNotAcquired);

    // Wrong owner cannot release
    await rdb.releaseLock('k1', 'owner-2');
    await assert.rejects(() => rdb.acquireLock('k1', 'owner-2', 5000), (err) => err === ErrLockNotAcquired);

    // Correct owner releases
    await rdb.releaseLock('k1', 'owner-1');
    await rdb.acquireLock('k1', 'owner-2', 5000);
    await rdb.close();
  });

  it('classifies SES errors and sends emails via SesClient', async () => {
    assert.equal(isPermanentError(Object.assign(new Error('rejected'), { name: 'MessageRejected' })), true);
    assert.equal(isPermanentError(new Error('network timeout')), false);

    const sesV1 = {
      async send() {
        return { MessageId: 'msg-999' };
      },
    };
    const sesV2 = {
      async send() {
        return { DkimAttributes: { Status: 'SUCCESS' } };
      },
    };
    const ses = new SesClient({ sesV1, sesV2 }, testLogger);
    assert.equal(await ses.checkDomainVerification('acme.com'), VerificationStatus.Verified);
    const res = await ses.sendEmail({
      from: 'hi@acme.com',
      fromName: 'Acme',
      to: ['u@x.com'],
      subject: 'Subj',
      htmlBody: '<p>Hi</p>',
    });
    assert.equal(res.messageId, 'msg-999');
    await assert.rejects(() => ses.sendEmail({ from: 'hi@acme.com', to: [], subject: 'x' }));
  });

  it('publishes with msgID via Publisher and naks on unhandled handler error in ConsumerRegistry', async () => {
    const published = [];
    const pub = new Publisher(
      {
        js: {
          async publish(subject, data, opts) {
            published.push({ subject, data: JSON.parse(Buffer.from(data).toString()), opts });
          },
        },
      },
      testLogger,
    );
    await pub.publish('email.send.transactional', { ok: true }, 'dedup-1');
    assert.equal(published[0].opts.msgID, 'dedup-1');

    const registry = new ConsumerRegistry({ jsm: {}, js: {} }, testLogger);
    const msg = makeMockMsg({ hello: 'world' });
    await registry.dispatch(
      {
        subject: 'test.subj',
        handlerTimeoutMs: 5000,
        async handler() {
          throw new Error('boom');
        },
      },
      msg,
    );
    assert.equal(msg.naked, true);
  });

  it('executes parameterized queries on PostgresClient and serves /health and /metrics', async () => {
    const queries = [];
    const fakePool = {
      async query(q, params) {
        queries.push({ q, params });
        if (q.includes('FROM domains WHERE id')) return { rows: [{ status: 'verified' }], rowCount: 1 };
        if (q.includes('RETURNING sent_count')) {
          return { rows: [{ sent_count: 2, failed_count: 1, total_recipients: 3 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 1 };
      },
      async connect() {
        return {
          async query() { return { rows: [{ id: 'r1', email: 'a@b.com', name: '' }] }; },
          release() {},
        };
      },
      async end() {},
    };

    const pgClient = new PostgresClient(fakePool, testLogger);
    assert.equal(await pgClient.getDomainStatus('d1', 'w1'), 'verified');
    const prog = await pgClient.incrementCampaignCounts('c1', 'w1', 1, 0);
    assert.deepEqual(prog, { sentCount: 2, failedCount: 1, totalRecipients: 3 });

    const handler = createMetricsRequestHandler(register);
    async function invoke(url) {
      let statusCode = 0;
      let headers = {};
      let body = '';
      await handler(
        { url },
        {
          writeHead(code, hdrs = {}) {
            statusCode = code;
            headers = hdrs;
          },
          end(chunk = '') {
            body += String(chunk);
          },
        },
      );
      return { statusCode, headers, body };
    }

    const healthRes = await invoke('/health');
    assert.equal(healthRes.statusCode, 200);
    assert.equal(healthRes.body, 'ok');

    const metricsRes = await invoke('/metrics');
    assert.equal(metricsRes.statusCode, 200);
    assert.match(metricsRes.body, /email_processed_total/);
    assert.match(metricsRes.body, /workflow_triggers_total/);

    const notFoundRes = await invoke('/unknown');
    assert.equal(notFoundRes.statusCode, 404);
  });
});
