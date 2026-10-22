import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config/config.js';
import { NatsClient } from './infra/nats/client.js';
import { PostgresClient } from './infra/postgres/client.js';
import { RedisClient } from './infra/redis/client.js';
import { SesClient } from './infra/ses/client.js';
import { createLogger } from './observability/logger.js';
import { register } from './observability/metrics.js';
import { ConsumerRegistry } from './queue/consumers/registry.js';
import { Publisher } from './queue/producers/publisher.js';
import { TokenBucket } from './ratelimit/token-bucket.js';
import { DataCleanupScheduler } from './workers/cleanup/scheduler.js';
import {
  CampaignStartHandler,
  SUBJECT_CAMPAIGN_CHUNK,
  SUBJECT_CAMPAIGN_START,
} from './workers/email/batcher.js';
import { CampaignChunkHandler } from './workers/email/campaign-chunk-handler.js';
import { CampaignScheduler } from './workers/email/campaign-scheduler.js';
import {
  MAX_ATTEMPTS as EMAIL_MAX_ATTEMPTS,
  RETRY_DELAYS_MS as EMAIL_RETRY_DELAYS_MS,
  SUBJECT_SEND,
  TransactionalEmailHandler,
} from './workers/email/handler.js';
import {
  EventsHandler,
  RETRY_DELAYS_MS as EVENTS_RETRY_DELAYS_MS,
  SUBJECT_EVENTS_RAW,
} from './workers/events/handler.js';
import {
  RETRY_DELAYS_MS as SEGMENTS_RETRY_DELAYS_MS,
  SUBJECT_SEGMENT_REFRESH,
  SegmentRefreshHandler,
} from './workers/segments/handler.js';
import { DomainCleanupScheduler } from './workers/ses/cleanup-scheduler.js';
import { DomainVerifyHandler } from './workers/ses/handler.js';
import { Executor } from './workers/workflows/executor.js';
import {
  RETRY_DELAYS_MS as WORKFLOWS_RETRY_DELAYS_MS,
  SUBJECT_WORKFLOW_REGISTER,
  SUBJECT_WORKFLOW_TRIGGER,
  WorkflowRegisterHandler,
  WorkflowTriggerHandler,
} from './workers/workflows/handler.js';
import { WorkflowScheduler } from './workers/workflows/scheduler.js';

const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;

/**
 * Creates the HTTP request handler for `/metrics` and `/health`.
 * @param {import('prom-client').Registry} [metricsRegistry=register]
 */
export function createMetricsRequestHandler(metricsRegistry = register) {
  return async (req, res) => {
    const urlPath = req.url?.split('?')[0];
    if (urlPath === '/health') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('ok');
      return;
    }
    if (urlPath === '/metrics') {
      try {
        const body = await metricsRegistry.metrics();
        res.writeHead(200, { 'Content-Type': metricsRegistry.contentType });
        res.end(body);
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(err.message);
      }
      return;
    }
    res.writeHead(404);
    res.end();
  };
}

/**
 * Creates the HTTP observability server exposing `/metrics` and `/health`.
 * @param {import('prom-client').Registry} [metricsRegistry=register]
 */
export function createMetricsHttpServer(metricsRegistry = register) {
  const server = http.createServer(createMetricsRequestHandler(metricsRegistry));
  server.headersTimeout = 5000;
  return server;
}

export async function main() {
  const logger = createLogger();
  const cfg = loadConfig();

  const rootController = new AbortController();
  const { signal } = rootController;

  const natsClient = await NatsClient.create(cfg.natsUrl, logger);
  const db = await PostgresClient.create(cfg.databaseUrl, logger);
  const rdb = await RedisClient.create(cfg.redisUrl, logger);
  const sesClient = SesClient.create(cfg.awsRegion, logger);

  const publisher = new Publisher(natsClient, logger);
  const limiter = new TokenBucket(rdb.r, cfg.sesRateLimitPerSec);
  const registry = new ConsumerRegistry(natsClient, logger);

  // 1. Domain verification consumer
  const domainHandler = new DomainVerifyHandler(sesClient, db, publisher, logger);
  await registry.register({
    stream: 'DOMAIN',
    subject: 'domain.verify.poll',
    durableName: 'domain-verify-worker',
    maxDeliver: -1,
    ackWaitMs: 60 * SECOND_MS,
    handler: (ctx, msg) => domainHandler.handle(ctx, msg),
    handlerTimeoutMs: 30 * SECOND_MS,
  });

  // 2. Transactional email consumer
  const emailHandler = new TransactionalEmailHandler(sesClient, db, limiter, publisher, logger);
  await registry.register({
    stream: 'EMAIL_SEND',
    subject: SUBJECT_SEND,
    durableName: 'email-send-worker',
    maxDeliver: EMAIL_MAX_ATTEMPTS,
    ackWaitMs: 90 * SECOND_MS,
    backOffMs: EMAIL_RETRY_DELAYS_MS,
    handler: (ctx, msg) => emailHandler.handle(ctx, msg),
    handlerTimeoutMs: 60 * SECOND_MS,
  });

  // 3. Campaign start consumer
  const campaignStart = new CampaignStartHandler(db, publisher, cfg.campaignChunkSize, logger);
  await registry.register({
    stream: 'CAMPAIGN',
    subject: SUBJECT_CAMPAIGN_START,
    durableName: 'campaign-start-worker',
    maxDeliver: EMAIL_MAX_ATTEMPTS,
    ackWaitMs: 5 * MINUTE_MS,
    backOffMs: EMAIL_RETRY_DELAYS_MS,
    handler: (ctx, msg) => campaignStart.handle(ctx, msg),
    handlerTimeoutMs: 10 * MINUTE_MS,
  });

  // 4. Campaign chunk consumer
  const campaignChunk = new CampaignChunkHandler(sesClient, db, limiter, publisher, logger);
  await registry.register({
    stream: 'CAMPAIGN',
    subject: SUBJECT_CAMPAIGN_CHUNK,
    durableName: 'campaign-chunk-worker',
    maxDeliver: EMAIL_MAX_ATTEMPTS,
    ackWaitMs: 5 * MINUTE_MS,
    backOffMs: EMAIL_RETRY_DELAYS_MS,
    handler: (ctx, msg) => campaignChunk.handle(ctx, msg),
    handlerTimeoutMs: 4 * MINUTE_MS,
  });

  // 5. Event enrichment consumer
  const eventsHandler = new EventsHandler(db, publisher, cfg.eventMaxRetries + 1, logger);
  await registry.register({
    stream: 'EVENTS_RAW',
    subject: SUBJECT_EVENTS_RAW,
    durableName: 'events-enrichment-worker',
    maxDeliver: cfg.eventMaxRetries + 1,
    ackWaitMs: 60 * SECOND_MS,
    backOffMs: EVENTS_RETRY_DELAYS_MS,
    handler: (ctx, msg) => eventsHandler.handle(ctx, msg),
    handlerTimeoutMs: 30 * SECOND_MS,
  });

  // 6. Segment computation consumer
  const segmentHandler = new SegmentRefreshHandler(db, rdb, cfg.segmentMaxRetries + 1, logger);
  await registry.register({
    stream: 'SEGMENTS',
    subject: SUBJECT_SEGMENT_REFRESH,
    durableName: 'segment-refresh-worker',
    maxDeliver: cfg.segmentMaxRetries + 1,
    ackWaitMs: 15 * MINUTE_MS,
    backOffMs: SEGMENTS_RETRY_DELAYS_MS,
    handler: (ctx, msg) => segmentHandler.handle(ctx, msg),
    handlerTimeoutMs: 12 * MINUTE_MS,
  });

  // 7. Workflow trigger consumer
  const wfTrigger = new WorkflowTriggerHandler(db, publisher, rdb, cfg.workflowMaxRetries + 1, logger);
  await registry.register({
    stream: 'WORKFLOW',
    subject: SUBJECT_WORKFLOW_TRIGGER,
    durableName: 'workflow-trigger-worker',
    maxDeliver: cfg.workflowMaxRetries + 1,
    ackWaitMs: 2 * MINUTE_MS,
    backOffMs: WORKFLOWS_RETRY_DELAYS_MS,
    handler: (ctx, msg) => wfTrigger.handle(ctx, msg),
    handlerTimeoutMs: 90 * SECOND_MS,
  });

  // 8. Workflow register consumer
  const wfRegister = new WorkflowRegisterHandler(db, logger);
  await registry.register({
    stream: 'WORKFLOW',
    subject: SUBJECT_WORKFLOW_REGISTER,
    durableName: 'workflow-register-worker',
    maxDeliver: 3,
    ackWaitMs: 30 * SECOND_MS,
    handler: (ctx, msg) => wfRegister.handle(ctx, msg),
    handlerTimeoutMs: 15 * SECOND_MS,
  });

  // Background schedulers
  const domainCleanup = new DomainCleanupScheduler(
    db,
    publisher,
    cfg.domainCleanupIntervalMs,
    cfg.domainVerificationStaleAfterMs,
    logger,
  );
  const dataCleanup = new DataCleanupScheduler(
    db,
    cfg.dataCleanupIntervalMs,
    cfg.dataRetainForMs,
    logger,
  );
  const campaignScheduler = new CampaignScheduler(
    db,
    publisher,
    cfg.campaignSchedulerPollIntervalMs,
    logger,
  );
  const executor = new Executor(db, publisher, logger);
  const workflowScheduler = new WorkflowScheduler(
    db,
    executor,
    rdb,
    cfg.workflowSchedulerPollIntervalMs,
    logger,
  );

  const schedulerTasks = [
    domainCleanup.run(signal),
    dataCleanup.run(signal),
    campaignScheduler.run(signal),
    workflowScheduler.run(signal),
  ];

  // Metrics + health HTTP server
  const srv = createMetricsHttpServer(register);
  await new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(cfg.metricsPort, () => {
      srv.removeListener('error', reject);
      resolve();
    });
  });

  logger.info('worker started', {
    metrics_port: cfg.metricsPort,
    aws_region: cfg.awsRegion,
    ses_rate_limit_per_sec: cfg.sesRateLimitPerSec,
    campaign_chunk_size: cfg.campaignChunkSize,
  });

  // Graceful shutdown
  let shuttingDown = false;
  async function shutdown(sigName) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('shutdown signal received', { signal: sigName });

    rootController.abort(new Error(`signal:${sigName}`));
    await registry.stop();
    await Promise.allSettled(schedulerTasks);

    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 10_000);
      srv.close(() => {
        clearTimeout(timer);
        resolve();
      });
    });

    await Promise.allSettled([
      rdb.close(),
      db.close(),
      natsClient.close(),
    ]);
    logger.info('shutdown complete');
  }

  process.once('SIGINT', () => { void shutdown('SIGINT'); });
  process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(JSON.stringify({ level: 'fatal', ts: new Date().toISOString(), msg: 'worker startup failed', error: err.message }));
    process.exit(1);
  });
}
