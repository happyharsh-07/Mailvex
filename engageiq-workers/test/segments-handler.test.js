import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Evaluator, parseFilterTree } from '../src/workers/segments/evaluator.js';
import { SegmentRefreshHandler, diffSets } from '../src/workers/segments/handler.js';
import { MockLocker, makeMockMsg, testLogger } from './helpers.js';

class MockSegmentDB {
  constructor(opts = {}) {
    this.segment = opts.segment ?? null;
    this.contacts = opts.contacts ?? [];
    this.currentMembers = new Set(opts.currentMembers ?? []);
    this.performedEvents = new Set(opts.performedEvents ?? []);
    this.getSegmentErr = opts.getSegmentErr ?? null;
    this.inserted = [];
    this.deleted = [];
    this.readyCount = null;
    this.statuses = [];
  }

  async getSegment() {
    if (this.getSegmentErr) throw this.getSegmentErr;
    return this.segment;
  }

  async updateSegmentStatus(_s, _w, status) {
    this.statuses.push(status);
  }

  async updateSegmentReady(_s, _w, count) {
    this.readyCount = count;
  }

  async getCurrentMemberIds() {
    return new Set(this.currentMembers);
  }

  async insertSegmentMembers(_s, _w, ids) {
    this.inserted.push(...ids);
  }

  async deleteSegmentMembers(_s, _w, ids) {
    this.deleted.push(...ids);
  }

  async streamContactsForEval(_ws, pageSize, fn) {
    for (let i = 0; i < this.contacts.length; i += pageSize) {
      await fn(this.contacts.slice(i, i + pageSize));
    }
  }

  async contactHasPerformedEvent(_ws, contactId, eventName) {
    return this.performedEvents.has(`${contactId}:${eventName}`);
  }
}

describe('SegmentRefreshHandler & Evaluator', () => {
  it('evaluates filter tree, diffs memberships, and updates segment ready', async () => {
    const db = new MockSegmentDB({
      segment: {
        id: 'seg-1',
        workspaceId: 'ws-1',
        name: 'VIPs',
        filterTree: JSON.stringify({
          operator: 'AND',
          rules: [{ field: 'lead_score', operator: 'greater_than', value: 50 }],
        }),
      },
      contacts: [
        { id: 'c1', email: 'a@x.com', leadScore: 80 },
        { id: 'c2', email: 'b@x.com', leadScore: 20 },
        { id: 'c3', email: 'c@x.com', leadScore: 90 },
      ],
      currentMembers: ['c2', 'c3'],
    });
    const h = new SegmentRefreshHandler(db, new MockLocker(), 5, testLogger);
    const msg = makeMockMsg({ workspaceId: 'ws-1', segmentId: 'seg-1' }, 1);
    await h.handle({}, msg);

    assert.equal(msg.acked, true);
    assert.deepEqual(db.inserted, ['c1']);
    assert.deepEqual(db.deleted, ['c2']);
    assert.equal(db.readyCount, 2);
  });

  it('skips when distributed lock is already held', async () => {
    const locker = new MockLocker();
    await locker.acquireLock('segment:seg-1:refresh', 'other');
    const db = new MockSegmentDB();
    const h = new SegmentRefreshHandler(db, locker, 5, testLogger);
    const msg = makeMockMsg({ workspaceId: 'ws-1', segmentId: 'seg-1' }, 1);
    await h.handle({}, msg);

    assert.equal(msg.acked, true);
    assert.equal(db.readyCount, null);
  });

  it('terms when segment not found, malformed payload, or invalid filter JSON', async () => {
    const h1 = new SegmentRefreshHandler(new MockSegmentDB({ segment: null }), new MockLocker(), 5, testLogger);
    const m1 = makeMockMsg({ workspaceId: 'ws-1', segmentId: 'seg-404' }, 1);
    await h1.handle({}, m1);
    assert.equal(m1.termed, true);

    const mBad = makeMockMsg('bad');
    await h1.handle({}, mBad);
    assert.equal(mBad.termed, true);

    const h2 = new SegmentRefreshHandler(
      new MockSegmentDB({ segment: { id: 's1', workspaceId: 'w1', name: 'Bad', filterTree: '{broken' } }),
      new MockLocker(),
      5,
      testLogger,
    );
    const m3 = makeMockMsg({ workspaceId: 'w1', segmentId: 's1' }, 1);
    await h2.handle({}, m3);
    assert.equal(m3.termed, true);
  });

  it('naks on DB error and terms at max retries', async () => {
    const h = new SegmentRefreshHandler(
      new MockSegmentDB({ getSegmentErr: new Error('db down') }),
      new MockLocker(),
      3,
      testLogger,
    );
    const m1 = makeMockMsg({ workspaceId: 'w1', segmentId: 's1' }, 1);
    await h.handle({}, m1);
    assert.equal(m1.naked, true);

    const m3 = makeMockMsg({ workspaceId: 'w1', segmentId: 's1' }, 3);
    await h.handle({}, m3);
    assert.equal(m3.termed, true);
  });

  it('evaluates all 10 operators, AND/OR, nested JSONB properties, and event:* rules', async () => {
    const db = new MockSegmentDB({ performedEvents: ['c1:Purchased'] });
    const ev = new Evaluator(db);
    const ct = {
      id: 'c1',
      email: 'Alice@Acme.com',
      firstName: 'Alice',
      lastName: 'Smith',
      phone: '',
      lifecycleStage: 'customer',
      leadScore: 75,
      properties: JSON.stringify({ plan: 'pro', address: { city: 'NYC' } }),
      createdAt: new Date('2026-01-01T00:00:00Z'),
    };

    assert.equal(await ev.matches('w1', ct, null), true);
    assert.equal(await ev.matches('w1', ct, { field: 'lifecycle_stage', operator: 'equals', value: 'customer' }), true);
    assert.equal(await ev.matches('w1', ct, { field: 'lifecycle_stage', operator: 'not_equals', value: 'lead' }), true);
    assert.equal(await ev.matches('w1', ct, { field: 'email', operator: 'contains', value: 'acme' }), true);
    assert.equal(await ev.matches('w1', ct, { field: 'email', operator: 'starts_with', value: 'alice' }), true);
    assert.equal(await ev.matches('w1', ct, { field: 'email', operator: 'ends_with', value: '.com' }), true);
    assert.equal(await ev.matches('w1', ct, { field: 'lead_score', operator: 'greater_than', value: 70 }), true);
    assert.equal(await ev.matches('w1', ct, { field: 'lead_score', operator: 'less_than', value: 80 }), true);
    assert.equal(await ev.matches('w1', ct, { field: 'lifecycle_stage', operator: 'in', value: ['lead', 'customer'] }), true);
    assert.equal(await ev.matches('w1', ct, { field: 'lifecycle_stage', operator: 'not_in', value: ['churned'] }), true);
    assert.equal(await ev.matches('w1', ct, { field: 'first_name', operator: 'exists' }), true);
    assert.equal(await ev.matches('w1', ct, { field: 'phone', operator: 'not_exists' }), true);
    assert.equal(await ev.matches('w1', ct, { field: 'properties.address.city', operator: 'equals', value: 'NYC' }), true);
    assert.equal(await ev.matches('w1', ct, { field: 'event:Purchased', operator: 'exists' }), true);
    assert.equal(await ev.matches('w1', ct, { field: 'event:Deleted', operator: 'not_exists' }), true);
    assert.equal(
      await ev.matches('w1', ct, {
        operator: 'OR',
        rules: [
          { field: 'lead_score', operator: 'less_than', value: 10 },
          { field: 'properties.plan', operator: 'equals', value: 'pro' },
        ],
      }),
      true,
    );

    assert.equal(parseFilterTree('{}'), null);
    assert.deepEqual(diffSets(new Set(['a', 'b']), new Set(['b', 'c'])), ['a']);
  });
});
