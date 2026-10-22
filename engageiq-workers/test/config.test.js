import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, parseDurationMs } from '../src/config/config.js';

describe('config & duration parsing', () => {
  it('parses Go-style duration strings', () => {
    assert.equal(parseDurationMs('30s'), 30_000);
    assert.equal(parseDurationMs('5m'), 300_000);
    assert.equal(parseDurationMs('6h'), 21_600_000);
    assert.equal(parseDurationMs('720h'), 720 * 3_600_000);
    assert.equal(parseDurationMs('1h30m15s'), 5_415_000);
    assert.equal(parseDurationMs('250ms'), 250);
    assert.equal(parseDurationMs(1500), 1500);
  });

  it('throws on invalid durations', () => {
    assert.throws(() => parseDurationMs(''));
    assert.throws(() => parseDurationMs('abc'));
    assert.throws(() => parseDurationMs('10x'));
  });

  it('loads defaults when only required env vars are set', () => {
    const cfg = loadConfig({
      NATS_URL: 'nats://localhost:4222',
      DATABASE_URL: 'postgres://postgres:postgres@localhost:5432/mailvex',
      REDIS_URL: 'redis://localhost:6379/0',
      AWS_REGION: 'us-east-1',
    });

    assert.equal(cfg.metricsPort, 9090);
    assert.equal(cfg.sesRateLimitPerSec, 14);
    assert.equal(cfg.campaignChunkSize, 500);
    assert.equal(cfg.eventMaxRetries, 5);
    assert.equal(cfg.eventBatchSize, 100);
    assert.equal(cfg.segmentMaxRetries, 5);
    assert.equal(cfg.workflowMaxRetries, 5);
    assert.equal(cfg.workflowSchedulerPollIntervalMs, 30_000);
    assert.equal(cfg.campaignSchedulerPollIntervalMs, 60_000);
    assert.equal(cfg.domainCleanupIntervalMs, 6 * 3_600_000);
    assert.equal(cfg.domainVerificationStaleAfterMs, 720 * 3_600_000);
    assert.equal(cfg.dataCleanupIntervalMs, 6 * 3_600_000);
    assert.equal(cfg.dataRetainForMs, 1080 * 3_600_000);
  });

  it('throws when required env vars are missing', () => {
    assert.throws(() => loadConfig({ NATS_URL: 'nats://localhost:4222' }), /DATABASE_URL/);
  });

  it('parses custom overrides', () => {
    const cfg = loadConfig({
      NATS_URL: 'nats://nats:4222',
      DATABASE_URL: 'postgres://db/app',
      REDIS_URL: 'redis://redis:6379',
      AWS_REGION: 'eu-west-1',
      METRICS_PORT: '9100',
      SES_RATE_LIMIT_PER_SEC: '25',
      CAMPAIGN_CHUNK_SIZE: '250',
      WORKFLOW_SCHEDULER_POLL_INTERVAL: '45s',
    });
    assert.equal(cfg.metricsPort, 9100);
    assert.equal(cfg.sesRateLimitPerSec, 25);
    assert.equal(cfg.campaignChunkSize, 250);
    assert.equal(cfg.workflowSchedulerPollIntervalMs, 45_000);
  });
});
