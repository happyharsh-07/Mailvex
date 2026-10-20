import Redis from 'ioredis';

export const ErrLockNotAcquired = new Error('lock not acquired');

const RELEASE_LOCK_LUA = `
  if redis.call("GET", KEYS[1]) == ARGV[1] then
    return redis.call("DEL", KEYS[1])
  end
  return 0`;

export class RedisClient {
  /**
   * @param {import('ioredis').default} r
   * @param {ReturnType<import('../../observability/logger.js').createLogger>} logger
   */
  constructor(r, logger) {
    this.r = r;
    this.logger = logger;
  }

  /**
   * @param {string} url
   * @param {ReturnType<import('../../observability/logger.js').createLogger>} logger
   * @param {{ RedisClass?: typeof Redis }} [options]
   */
  static async create(url, logger, options = {}) {
    const RedisClass = options.RedisClass ?? Redis;
    const r = new RedisClass(url, { maxRetriesPerRequest: null, lazyConnect: true });
    try {
      await r.connect();
      await r.ping();
      logger.info('redis connected');
      return new RedisClient(r, logger);
    } catch (err) {
      await r.quit().catch(() => r.disconnect());
      throw new Error(`redis ping: ${err.message}`, { cause: err });
    }
  }

  async close() {
    await this.r.quit().catch(() => this.r.disconnect());
  }

  /**
   * Attempts to acquire a distributed lock using SET NX PX.
   * Throws ErrLockNotAcquired if the lock is already held.
   * @param {string} key
   * @param {string} value
   * @param {number} ttlMs
   */
  async acquireLock(key, value, ttlMs) {
    const res = await this.r.set(key, value, 'PX', Math.max(1, Math.round(ttlMs)), 'NX');
    if (res !== 'OK') {
      throw ErrLockNotAcquired;
    }
  }

  /**
   * Releases the lock only if the stored value matches.
   * @param {string} key
   * @param {string} value
   */
  async releaseLock(key, value) {
    await this.r.eval(RELEASE_LOCK_LUA, 1, key, value);
  }
}
