const DURATION_UNIT_MS = {
  ns: 1e-6,
  us: 1e-3,
  'µs': 1e-3,
  'μs': 1e-3,
  ms: 1,
  s: 1000,
  m: 60 * 1000,
  h: 60 * 60 * 1000,
};

/**
 * Parses a Go-style duration string (e.g. "30s", "6h", "720h", "1h30m", "500ms")
 * or a plain integer number of milliseconds into milliseconds.
 * @param {string|number} value
 * @returns {number}
 */
export function parseDurationMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value !== 'string') {
    throw new Error(`invalid duration: ${String(value)}`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error('empty duration');
  }
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    return Number(trimmed);
  }

  let sign = 1;
  let rest = trimmed;
  if (rest.startsWith('-')) {
    sign = -1;
    rest = rest.slice(1);
  } else if (rest.startsWith('+')) {
    rest = rest.slice(1);
  }

  const tokenRe = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|s|m|h)/g;
  let total = 0;
  let matchedLength = 0;
  let match;
  while ((match = tokenRe.exec(rest)) !== null) {
    if (match.index !== matchedLength) {
      throw new Error(`invalid duration: ${value}`);
    }
    matchedLength = tokenRe.lastIndex;
    const num = Number(match[1]);
    const unit = match[2];
    total += num * DURATION_UNIT_MS[unit];
  }

  if (matchedLength !== rest.length || matchedLength === 0) {
    throw new Error(`invalid duration: ${value}`);
  }
  return sign * total;
}

function parseIntEnv(env, key, defaultValue) {
  const raw = env[key];
  if (raw === undefined || raw === '') {
    return defaultValue;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) {
    throw new Error(`invalid integer for ${key}: ${raw}`);
  }
  return parsed;
}

function parseDurationEnv(env, key, defaultValue) {
  const raw = env[key];
  if (raw === undefined || raw === '') {
    return parseDurationMs(defaultValue);
  }
  return parseDurationMs(raw);
}

/**
 * Loads and validates worker configuration from environment variables.
 * Mirrors the Go envconfig contract in internal/config/config.go.
 * @param {Record<string, string|undefined>} [env=process.env]
 */
export function loadConfig(env = process.env) {
  const required = ['NATS_URL', 'DATABASE_URL', 'REDIS_URL', 'AWS_REGION'];
  for (const key of required) {
    if (!env[key] || env[key].trim() === '') {
      throw new Error(`required key ${key} missing in environment`);
    }
  }

  return {
    natsUrl: env.NATS_URL.trim(),
    databaseUrl: env.DATABASE_URL.trim(),
    redisUrl: env.REDIS_URL.trim(),
    awsRegion: env.AWS_REGION.trim(),
    metricsPort: parseIntEnv(env, 'METRICS_PORT', 9090),
    sesRateLimitPerSec: parseIntEnv(env, 'SES_RATE_LIMIT_PER_SEC', 14),
    campaignChunkSize: parseIntEnv(env, 'CAMPAIGN_CHUNK_SIZE', 500),
    eventMaxRetries: parseIntEnv(env, 'EVENT_MAX_RETRIES', 5),
    eventBatchSize: parseIntEnv(env, 'EVENT_BATCH_SIZE', 100),
    segmentMaxRetries: parseIntEnv(env, 'SEGMENT_MAX_RETRIES', 5),
    workflowMaxRetries: parseIntEnv(env, 'WORKFLOW_MAX_RETRIES', 5),
    workflowSchedulerPollIntervalMs: parseDurationEnv(env, 'WORKFLOW_SCHEDULER_POLL_INTERVAL', '30s'),
    campaignSchedulerPollIntervalMs: parseDurationEnv(env, 'CAMPAIGN_SCHEDULER_POLL_INTERVAL', '60s'),
    domainCleanupIntervalMs: parseDurationEnv(env, 'DOMAIN_CLEANUP_INTERVAL', '6h'),
    domainVerificationStaleAfterMs: parseDurationEnv(env, 'DOMAIN_VERIFICATION_STALE_AFTER', '720h'),
    dataCleanupIntervalMs: parseDurationEnv(env, 'DATA_CLEANUP_INTERVAL', '6h'),
    dataRetainForMs: parseDurationEnv(env, 'DATA_RETAIN_FOR', '1080h'),
  };
}
