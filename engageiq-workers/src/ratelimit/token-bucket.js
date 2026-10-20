import { setTimeout as delay } from 'node:timers/promises';

export const ErrRateLimitExceeded = new Error('rate limit exceeded');

const LUA_TOKEN_BUCKET = `
local rate = tonumber(ARGV[1])
local capacity = tonumber(ARGV[2])
local now = tonumber(ARGV[3])
local cost = tonumber(ARGV[4])

local data = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(data[1])
local ts = tonumber(data[2])

if tokens == nil then
  tokens = capacity
  ts = now
end

local elapsed = now - ts
if elapsed < 0 then elapsed = 0 end
tokens = math.min(capacity, tokens + elapsed * rate)

if tokens < cost then
  redis.call('HMSET', KEYS[1], 'tokens', tokens, 'ts', now)
  redis.call('EXPIRE', KEYS[1], 3600)
  local wait_ms = math.ceil((cost - tokens) / rate * 1000)
  return {0, wait_ms}
end

tokens = tokens - cost
redis.call('HMSET', KEYS[1], 'tokens', tokens, 'ts', now)
redis.call('EXPIRE', KEYS[1], 3600)
return {1, 0}
`;

export class TokenBucket {
  /**
   * @param {{ eval: (script: string, numKeys: number, ...args: any[]) => Promise<any> }} rdb
   * @param {number} ratePerSec
   */
  constructor(rdb, ratePerSec) {
    const safeRate = ratePerSec < 1 ? 1 : ratePerSec;
    this.rdb = rdb;
    this.rate = safeRate;
    this.capacity = safeRate;
  }

  /**
   * Attempts to consume one token without waiting.
   * @param {string} key
   * @returns {Promise<{ allowed: boolean, waitMs: number }>}
   */
  async tryAcquire(key) {
    const nowSec = Date.now() / 1000;
    const res = await this.rdb.eval(
      LUA_TOKEN_BUCKET,
      1,
      key,
      this.rate,
      this.capacity,
      nowSec,
      1,
    );
    if (!Array.isArray(res) || res.length !== 2) {
      throw new Error(`unexpected lua result: ${JSON.stringify(res)}`);
    }
    return {
      allowed: Number(res[0]) === 1,
      waitMs: Number(res[1]) || 0,
    };
  }

  /**
   * Blocks up to maxWaitMs until a token is available.
   * Returns total time waited in ms. Throws ErrRateLimitExceeded if budget exhausted.
   * @param {{ signal?: AbortSignal }} ctx
   * @param {string} key
   * @param {number} maxWaitMs
   * @returns {Promise<number>}
   */
  async acquire(ctx, key, maxWaitMs) {
    const deadline = Date.now() + maxWaitMs;
    let totalWaitMs = 0;

    while (true) {
      if (ctx?.signal?.aborted) {
        throw ctx.signal.reason ?? new Error('context aborted');
      }
      const { allowed, waitMs } = await this.tryAcquire(key);
      if (allowed) {
        return totalWaitMs;
      }

      const sleepMs = waitMs > 0 ? waitMs : 10;
      if (Date.now() + sleepMs > deadline) {
        const err = new Error(`${ErrRateLimitExceeded.message}: would wait ${sleepMs}ms`);
        err.cause = ErrRateLimitExceeded;
        err.code = 'ERR_RATE_LIMIT_EXCEEDED';
        throw err;
      }

      await delay(sleepMs, undefined, { signal: ctx?.signal });
      totalWaitMs += sleepMs;
    }
  }
}
