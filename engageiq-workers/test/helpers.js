import { createNoopLogger } from '../src/observability/logger.js';

export const testLogger = createNoopLogger();

/**
 * Creates a mock JetStream message compatible with all worker handlers.
 * @param {unknown} payload
 * @param {number} [deliveryCount=1]
 */
export function makeMockMsg(payload, deliveryCount = 1) {
  const raw = typeof payload === 'string'
    ? payload
    : Buffer.isBuffer(payload) || payload instanceof Uint8Array
      ? payload
      : JSON.stringify(payload);
  const data = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : raw;

  const msg = {
    data,
    info: { deliveryCount },
    acked: false,
    naked: false,
    nakDelayMs: undefined,
    termed: false,
    async ack() {
      msg.acked = true;
    },
    async nak(delayMs) {
      msg.naked = true;
      msg.nakDelayMs = delayMs;
    },
    async term() {
      msg.termed = true;
    },
  };
  return msg;
}

export class MockPublisher {
  constructor(err = null) {
    this.msgs = [];
    this.err = err;
  }

  async publish(subject, payload, msgId = '') {
    if (this.err) {
      throw this.err;
    }
    this.msgs.push({ subject, payload, msgId });
  }

  bySubject(subject) {
    return this.msgs.filter((m) => m.subject === subject);
  }
}

export class MockLocker {
  constructor(acquireErr = null) {
    this.locked = new Map();
    this.acquireErr = acquireErr;
  }

  async acquireLock(key, value) {
    if (this.acquireErr) {
      throw this.acquireErr;
    }
    if (this.locked.has(key)) {
      const { ErrLockNotAcquired } = await import('../src/infra/redis/client.js');
      throw ErrLockNotAcquired;
    }
    this.locked.set(key, value);
  }

  async releaseLock(key, value) {
    if (this.locked.get(key) === value) {
      this.locked.delete(key);
    }
  }
}

/**
 * In-memory atomic Redis stub supporting the token-bucket Lua script and lock commands.
 */
export class InMemoryRedis {
  constructor() {
    this.hashes = new Map();
    this.kv = new Map();
  }

  async ping() {
    return 'PONG';
  }

  async quit() {
    return 'OK';
  }

  async set(key, value, ...args) {
    const hasNx = args.includes('NX');
    if (hasNx && this.kv.has(key)) {
      return null;
    }
    this.kv.set(key, value);
    return 'OK';
  }

  async eval(script, numKeys, ...args) {
    if (script.includes('HMGET')) {
      const key = args[0];
      const rate = Number(args[1]);
      const capacity = Number(args[2]);
      const now = Number(args[3]);
      const cost = Number(args[4]);

      let entry = this.hashes.get(key);
      let tokens = entry ? entry.tokens : capacity;
      const ts = entry ? entry.ts : now;

      let elapsed = now - ts;
      if (elapsed < 0) elapsed = 0;
      tokens = Math.min(capacity, tokens + elapsed * rate);

      if (tokens < cost) {
        this.hashes.set(key, { tokens, ts: now });
        const waitMs = Math.ceil(((cost - tokens) / rate) * 1000);
        return [0, waitMs];
      }

      tokens -= cost;
      this.hashes.set(key, { tokens, ts: now });
      return [1, 0];
    }

    if (script.includes('redis.call("GET"')) {
      const key = args[0];
      const expected = args[1];
      if (this.kv.get(key) === expected) {
        this.kv.delete(key);
        return 1;
      }
      return 0;
    }

    throw new Error('Unsupported Lua script in InMemoryRedis');
  }
}
