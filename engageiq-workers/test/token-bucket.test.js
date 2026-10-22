import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ErrRateLimitExceeded, TokenBucket } from '../src/ratelimit/token-bucket.js';
import { InMemoryRedis } from './helpers.js';

function newTestLimiter(ratePerSec) {
  return new TokenBucket(new InMemoryRedis(), ratePerSec);
}

describe('TokenBucket', () => {
  it('allows burst up to capacity then denies', async () => {
    const lim = newTestLimiter(5);
    for (let i = 0; i < 5; i += 1) {
      const { allowed } = await lim.tryAcquire('ws:1');
      assert.equal(allowed, true, `call ${i} should be allowed`);
    }

    const { allowed, waitMs } = await lim.tryAcquire('ws:1');
    assert.equal(allowed, false);
    assert.ok(waitMs > 0);
  });

  it('isolates buckets per key', async () => {
    const lim = newTestLimiter(1);
    assert.equal((await lim.tryAcquire('ws:A')).allowed, true);
    assert.equal((await lim.tryAcquire('ws:A')).allowed, false);
    assert.equal((await lim.tryAcquire('ws:B')).allowed, true);
  });

  it('refills tokens over time', async () => {
    const lim = newTestLimiter(10);
    for (let i = 0; i < 10; i += 1) {
      assert.equal((await lim.tryAcquire('ws:1')).allowed, true);
    }
    assert.equal((await lim.tryAcquire('ws:1')).allowed, false);

    await new Promise((r) => setTimeout(r, 150));
    assert.equal((await lim.tryAcquire('ws:1')).allowed, true);
  });

  it('blocks in acquire until a token is available', async () => {
    const lim = newTestLimiter(5);
    for (let i = 0; i < 5; i += 1) {
      await lim.acquire({}, 'ws:1', 100);
    }

    const start = Date.now();
    const waited = await lim.acquire({}, 'ws:1', 1000);
    const elapsed = Date.now() - start;
    assert.ok(waited > 0);
    assert.ok(elapsed >= 100);
  });

  it('throws ErrRateLimitExceeded when wait budget is exceeded', async () => {
    const lim = newTestLimiter(1);
    await lim.acquire({}, 'ws:1', 50);

    await assert.rejects(
      () => lim.acquire({}, 'ws:1', 50),
      (err) => err.cause === ErrRateLimitExceeded,
    );
  });

  it('respects AbortSignal cancellation', async () => {
    const lim = newTestLimiter(1);
    const ac = new AbortController();
    await lim.acquire({ signal: ac.signal }, 'ws:1', 50);

    setTimeout(() => ac.abort(new Error('canceled')), 20);
    await assert.rejects(() => lim.acquire({ signal: ac.signal }, 'ws:1', 5000));
  });

  it('handles concurrent acquire calls accurately', async () => {
    const capacity = 20;
    const lim = newTestLimiter(capacity);
    const start = Date.now();
    const results = await Promise.all(
      Array.from({ length: 100 }, () => lim.tryAcquire('ws:concurrent')),
    );
    const elapsedSec = (Date.now() - start) / 1000;
    const count = results.filter((r) => r.allowed).length;
    const maxAllowed = capacity + Math.floor(elapsedSec * capacity) + 2;

    assert.ok(count >= capacity, `expected >= ${capacity}, got ${count}`);
    assert.ok(count <= maxAllowed, `expected <= ${maxAllowed}, got ${count}`);
  });
});
