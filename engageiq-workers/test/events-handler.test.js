import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Enricher, mergeTraits } from '../src/workers/events/enricher.js';
import {
  EventsHandler,
  SUBJECT_WORKFLOW_TRIGGER,
  validatePayload,
} from '../src/workers/events/handler.js';
import { MockPublisher, makeMockMsg, testLogger } from './helpers.js';

class MockEventDB {
  constructor(opts = {}) {
    this.rawEventStatus = opts.rawEventStatus ?? {};
    this.contacts = opts.contacts ?? {};
    this.anonContacts = opts.anonContacts ?? {};
    this.triggers = opts.triggers ?? [];
    this.upsertContactId = opts.upsertContactId ?? '';
    this.upsertAnonId = opts.upsertAnonId ?? '';
    this.getStatusErr = opts.getStatusErr ?? null;
    this.markErr = opts.markErr ?? null;
    this.enrichErr = opts.enrichErr ?? null;
    this.insertErr = opts.insertErr ?? null;
    this.findContactErr = opts.findContactErr ?? null;
    this.calls = [];
  }

  hasCall(name) {
    return this.calls.some((c) => c.name === name);
  }

  async getRawEventStatus(eventId) {
    this.calls.push({ name: 'get_status', id: eventId });
    if (this.getStatusErr) throw this.getStatusErr;
    return this.rawEventStatus[eventId] ?? '';
  }

  async markRawEventProcessing(eventId) {
    this.calls.push({ name: 'mark_processing', id: eventId });
    if (this.markErr) throw this.markErr;
  }

  async markRawEventProcessed(eventId) {
    this.calls.push({ name: 'mark_processed', id: eventId });
    this.rawEventStatus[eventId] = 'processed';
  }

  async markRawEventFailed(eventId, _ws, reason) {
    this.calls.push({ name: 'mark_failed', id: eventId, value: reason });
  }

  async insertEnrichedEvent(row) {
    this.calls.push({ name: 'insert_enriched', id: row.rawEventId, value: row.contactId });
    if (this.insertErr) throw this.insertErr;
  }

  async findMatchingWorkflowTriggers() {
    this.calls.push({ name: 'find_triggers' });
    return this.triggers;
  }

  async findContactByUserId(ws, userId) {
    this.calls.push({ name: 'find_by_user', id: userId });
    if (this.findContactErr) throw this.findContactErr;
    return this.contacts[`${ws}:${userId}`] ?? null;
  }

  async findContactByAnonymousId(ws, anonId) {
    this.calls.push({ name: 'find_by_anon', id: anonId });
    if (this.findContactErr) throw this.findContactErr;
    return this.anonContacts[`${ws}:${anonId}`] ?? null;
  }

  async upsertContact(_ws, userId) {
    this.calls.push({ name: 'upsert_contact', id: userId });
    if (this.enrichErr) throw this.enrichErr;
    return this.upsertContactId || `contact-${userId}`;
  }

  async upsertAnonymousContact(_ws, anonId) {
    this.calls.push({ name: 'upsert_anon', id: anonId });
    if (this.enrichErr) throw this.enrichErr;
    return this.upsertAnonId || `anon-${anonId}`;
  }

  async mergeAnonymousIntoContact(_ws, contactId, anonId) {
    this.calls.push({ name: 'merge_anon', id: contactId, value: anonId });
  }
}

function validTrackPayload() {
  return {
    eventId: 'evt-001',
    workspaceId: 'ws-001',
    apiKeyId: 'key-001',
    eventType: 'track',
    eventName: 'Trial Upgraded',
    userId: 'user_123',
    anonymousId: 'anon_abc',
    traits: { plan: 'pro' },
    properties: { revenue: 99 },
    context: { ip: '1.2.3.4' },
    receivedAt: new Date().toISOString(),
  };
}

describe('EventsHandler & Enricher', () => {
  it('processes track event, persists enriched event, and acks', async () => {
    const db = new MockEventDB({ upsertContactId: 'contact-1' });
    const h = new EventsHandler(db, new MockPublisher(), 5, testLogger);
    const msg = makeMockMsg(validTrackPayload(), 1);
    await h.handle({}, msg);

    assert.equal(msg.acked, true);
    assert.equal(db.hasCall('insert_enriched'), true);
    assert.equal(db.hasCall('mark_processed'), true);
  });

  it('links existing contact without upserting', async () => {
    const db = new MockEventDB({
      contacts: {
        'ws-001:user_123': { id: 'existing-contact', userId: 'user_123', traits: '{"plan":"free"}' },
      },
    });
    const h = new EventsHandler(db, new MockPublisher(), 5, testLogger);
    const msg = makeMockMsg(validTrackPayload(), 1);
    await h.handle({}, msg);

    assert.equal(msg.acked, true);
    assert.equal(db.hasCall('find_by_user'), true);
    assert.equal(db.hasCall('upsert_contact'), false);
  });

  it('creates anonymous profile when userId is absent', async () => {
    const db = new MockEventDB({ upsertAnonId: 'anon-1' });
    const h = new EventsHandler(db, new MockPublisher(), 5, testLogger);
    const p = validTrackPayload();
    p.userId = '';
    const msg = makeMockMsg(p, 1);
    await h.handle({}, msg);

    assert.equal(msg.acked, true);
    assert.equal(db.hasCall('upsert_anon'), true);
  });

  it('handles identify and alias events with anonymous merge', async () => {
    const db1 = new MockEventDB({
      upsertContactId: 'c-id',
      anonContacts: { 'ws-001:anon_abc': { id: 'anon-old' } },
    });
    const h1 = new EventsHandler(db1, new MockPublisher(), 5, testLogger);
    await h1.handle({}, makeMockMsg({ ...validTrackPayload(), eventType: 'identify', eventName: '' }));
    assert.equal(db1.hasCall('merge_anon'), true);

    const db2 = new MockEventDB({ upsertContactId: 'c-canon' });
    const h2 = new EventsHandler(db2, new MockPublisher(), 5, testLogger);
    await h2.handle({}, makeMockMsg({ ...validTrackPayload(), eventType: 'alias', eventName: '' }));
    assert.equal(db2.hasCall('merge_anon'), true);
  });

  it('publishes workflow trigger with workflowId and deterministic msgId', async () => {
    const db = new MockEventDB({
      upsertContactId: 'contact-1',
      triggers: [{ workflowId: 'wf-001', eventName: 'Trial Upgraded', eventType: 'track' }],
    });
    const pub = new MockPublisher();
    const h = new EventsHandler(db, pub, 5, testLogger);
    await h.handle({}, makeMockMsg(validTrackPayload(), 1));

    const triggers = pub.bySubject(SUBJECT_WORKFLOW_TRIGGER);
    assert.equal(triggers.length, 1);
    assert.equal(triggers[0].payload.workflowId, 'wf-001');
    assert.equal(triggers[0].payload.workspaceId, 'ws-001');
    assert.equal(triggers[0].payload.eventId, 'evt-001');
    assert.equal(triggers[0].msgId, 'wf-wf-001-evt-001');
  });

  it('drops duplicates and terms malformed/invalid payloads', async () => {
    const db = new MockEventDB({ rawEventStatus: { 'evt-001': 'processed' } });
    const h = new EventsHandler(db, new MockPublisher(), 5, testLogger);
    const dup = makeMockMsg(validTrackPayload(), 1);
    await h.handle({}, dup);
    assert.equal(dup.acked, true);
    assert.equal(db.hasCall('insert_enriched'), false);

    const bad = makeMockMsg('not json');
    await h.handle({}, bad);
    assert.equal(bad.termed, true);

    const missing = makeMockMsg({ ...validTrackPayload(), eventId: '' });
    await h.handle({}, missing);
    assert.equal(missing.termed, true);
  });

  it('naks on transient DB error and marks failed + terms at max retries', async () => {
    const db = new MockEventDB({ enrichErr: new Error('db timeout') });
    const h = new EventsHandler(db, new MockPublisher(), 5, testLogger);

    const m1 = makeMockMsg(validTrackPayload(), 1);
    await h.handle({}, m1);
    assert.equal(m1.naked, true);

    const m5 = makeMockMsg(validTrackPayload(), 5);
    await h.handle({}, m5);
    assert.equal(m5.termed, true);
    assert.equal(db.hasCall('mark_failed'), true);
  });

  it('merges traits and validates payloads', async () => {
    const merged = mergeTraits('{"plan":"free","role":"owner"}', { plan: 'pro', extra: null });
    assert.deepEqual(merged, { plan: 'pro', role: 'owner' });

    const enricher = new Enricher(new MockEventDB(), testLogger);
    const unlinked = await enricher.enrich({
      eventId: 'e1',
      workspaceId: 'w1',
      eventType: 'track',
    });
    assert.equal(unlinked.contactId, '');

    assert.throws(() => validatePayload({ eventId: '', workspaceId: 'w1', eventType: 'track' }));
    assert.throws(() => validatePayload({ eventId: 'e1', workspaceId: 'w1', eventType: '' }));
  });
});
