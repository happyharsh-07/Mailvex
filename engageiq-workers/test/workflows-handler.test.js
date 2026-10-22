import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  Executor,
  NODE_TYPE_DELAY,
  NODE_TYPE_EMAIL,
  NODE_TYPE_END,
  NODE_TYPE_TRIGGER,
  STATUS_COMPLETED,
  STATUS_WAITING,
  parseDelayDurationMs,
  parseWorkflowNodes,
} from '../src/workers/workflows/executor.js';
import {
  WorkflowRegisterHandler,
  WorkflowTriggerHandler,
} from '../src/workers/workflows/handler.js';
import { WorkflowScheduler } from '../src/workers/workflows/scheduler.js';
import { MockLocker, MockPublisher, makeMockMsg, testLogger } from './helpers.js';

class MockWorkflowDB {
  constructor(opts = {}) {
    this.workflow = opts.workflow ?? null;
    this.execution = opts.execution ?? null;
    this.contact = opts.contact ?? { id: 'contact-001', email: 'alice@example.com', name: 'Alice' };
    this.createId = opts.createId ?? 'exec-001';
    this.createCreated = opts.createCreated ?? true;
    this.dueExecutions = opts.dueExecutions ?? [];
    this.getWorkflowErr = opts.getWorkflowErr ?? null;
    this.createExecErr = opts.createExecErr ?? null;
    this.calls = [];
  }

  hasCall(name) {
    return this.calls.some((c) => c.name === name);
  }

  async getWorkflow(wfId) {
    this.calls.push({ name: 'get_workflow', id: wfId });
    if (this.getWorkflowErr) throw this.getWorkflowErr;
    return this.workflow;
  }

  async getExecution(execId) {
    this.calls.push({ name: 'get_execution', id: execId });
    return this.execution;
  }

  async createExecution(wfId, _ws, contactId) {
    this.calls.push({ name: 'create_execution', id: wfId, value: contactId });
    if (this.createExecErr) throw this.createExecErr;
    return { id: this.createId, created: this.createCreated };
  }

  async advanceExecution(execId, nodeId, status) {
    this.calls.push({ name: 'advance', id: execId, value: `${nodeId}:${status}` });
  }

  async scheduleDelay(execId, nodeId) {
    this.calls.push({ name: 'schedule_delay', id: execId, value: nodeId });
  }

  async completeExecution(execId) {
    this.calls.push({ name: 'complete', id: execId });
  }

  async failExecution(execId, reason) {
    this.calls.push({ name: 'fail', id: execId, value: reason });
  }

  async fetchDueExecutions() {
    this.calls.push({ name: 'fetch_due' });
    return this.dueExecutions;
  }

  async getContactForWorkflow(contactId) {
    this.calls.push({ name: 'get_contact', id: contactId });
    return this.contact;
  }
}

function triggerEmailEndNodes() {
  return JSON.stringify([
    { id: 'n1', type: NODE_TYPE_TRIGGER, nextNode: 'n2' },
    {
      id: 'n2',
      type: NODE_TYPE_EMAIL,
      nextNode: 'n3',
      config: { subject: 'Welcome', html: '<h1>Hi</h1>', fromEmail: 'hello@acme.com' },
    },
    { id: 'n3', type: NODE_TYPE_END },
  ]);
}

function triggerDelayEmailEndNodes() {
  return JSON.stringify([
    { id: 'n1', type: NODE_TYPE_TRIGGER, nextNode: 'n2' },
    { id: 'n2', type: NODE_TYPE_DELAY, nextNode: 'n3', config: { seconds: 3600 } },
    {
      id: 'n3',
      type: NODE_TYPE_EMAIL,
      nextNode: 'n4',
      config: { subject: 'Follow-up', html: '<p>Hi</p>', fromEmail: 'hello@acme.com' },
    },
    { id: 'n4', type: NODE_TYPE_END },
  ]);
}

function validTrigger() {
  return {
    workspaceId: 'ws-001',
    workflowId: 'wf-001',
    contactId: 'contact-001',
    eventName: 'Trial Started',
    eventId: 'evt-001',
  };
}

describe('WorkflowTriggerHandler, RegisterHandler, Executor & WorkflowScheduler', () => {
  it('executes trigger -> email -> end and acks', async () => {
    const db = new MockWorkflowDB({
      workflow: { id: 'wf-001', workspaceId: 'ws-001', status: 'published', nodes: triggerEmailEndNodes() },
    });
    const pub = new MockPublisher();
    const h = new WorkflowTriggerHandler(db, pub, new MockLocker(), 5, testLogger);

    const msg = makeMockMsg(validTrigger(), 1);
    await h.handle({}, msg);

    assert.equal(msg.acked, true);
    assert.equal(db.hasCall('complete'), true);
    assert.equal(pub.bySubject('email.send.transactional').length, 1);
  });

  it('pauses at delay node and resumes via WorkflowScheduler', async () => {
    const wf = { id: 'wf-001', workspaceId: 'ws-001', status: 'published', nodes: triggerDelayEmailEndNodes() };
    const db = new MockWorkflowDB({
      workflow: wf,
      dueExecutions: [{ id: 'exec-001', workspaceId: 'ws-001', workflowId: 'wf-001', contactId: 'contact-001', status: STATUS_WAITING, currentNodeId: 'n2' }],
      execution: { id: 'exec-001', workspaceId: 'ws-001', workflowId: 'wf-001', contactId: 'contact-001', status: STATUS_WAITING, currentNodeId: 'n2' },
    });
    const pub = new MockPublisher();
    const locker = new MockLocker();
    const h = new WorkflowTriggerHandler(db, pub, locker, 5, testLogger);

    const msg = makeMockMsg(validTrigger(), 1);
    await h.handle({}, msg);
    assert.equal(msg.acked, true);
    assert.equal(db.hasCall('schedule_delay'), true);
    assert.equal(pub.msgs.length, 0);

    const sched = new WorkflowScheduler(db, new Executor(db, pub, testLogger), locker, 30_000, testLogger);
    await sched.poll();
    assert.equal(pub.bySubject('email.send.transactional').length, 1);
    assert.equal(db.hasCall('complete'), true);
  });

  it('handles duplicate execution, unpublished workflow, missing workflow, and invalid payloads', async () => {
    const dupDb = new MockWorkflowDB({
      workflow: { id: 'wf-001', workspaceId: 'ws-001', status: 'published', nodes: '[]' },
      createCreated: false,
    });
    const h1 = new WorkflowTriggerHandler(dupDb, new MockPublisher(), new MockLocker(), 5, testLogger);
    const mDup = makeMockMsg(validTrigger(), 1);
    await h1.handle({}, mDup);
    assert.equal(mDup.acked, true);

    const draftDb = new MockWorkflowDB({
      workflow: { id: 'wf-001', workspaceId: 'ws-001', status: 'draft', nodes: '[]' },
    });
    const h2 = new WorkflowTriggerHandler(draftDb, new MockPublisher(), new MockLocker(), 5, testLogger);
    const mDraft = makeMockMsg(validTrigger(), 1);
    await h2.handle({}, mDraft);
    assert.equal(mDraft.acked, true);
    assert.equal(draftDb.hasCall('create_execution'), false);

    const missingDb = new MockWorkflowDB({ workflow: null });
    const h3 = new WorkflowTriggerHandler(missingDb, new MockPublisher(), new MockLocker(), 5, testLogger);
    const mMissing = makeMockMsg(validTrigger(), 1);
    await h3.handle({}, mMissing);
    assert.equal(mMissing.termed, true);

    const mBad = makeMockMsg('bad');
    await h3.handle({}, mBad);
    assert.equal(mBad.termed, true);
  });

  it('skips email node silently when contact has no email', async () => {
    const db = new MockWorkflowDB({
      contact: { id: 'c1', email: '', name: '' },
    });
    const pub = new MockPublisher();
    const exec = new Executor(db, pub, testLogger);
    const status = await exec.run(
      {},
      { id: 'e1', workspaceId: 'w1', workflowId: 'wf1', contactId: 'c1', currentNodeId: '' },
      JSON.parse(triggerEmailEndNodes()),
    );
    assert.equal(status, STATUS_COMPLETED);
    assert.equal(pub.msgs.length, 0);
  });

  it('handles WorkflowRegisterHandler and parses nodes/durations', async () => {
    const db = new MockWorkflowDB({
      workflow: { id: 'wf-001', workspaceId: 'ws-001', status: 'published', nodes: '[]' },
    });
    const reg = new WorkflowRegisterHandler(db, testLogger);
    const m1 = makeMockMsg({ workspaceId: 'ws-001', workflowId: 'wf-001' });
    await reg.handle({}, m1);
    assert.equal(m1.acked, true);

    assert.equal(parseDelayDurationMs({ duration: '2h30m' }), 9_000_000);
    assert.equal(parseDelayDurationMs({ seconds: 45 }), 45_000);
    assert.throws(() => parseDelayDurationMs({}));
    assert.deepEqual(parseWorkflowNodes('[]'), []);
    assert.throws(() => parseWorkflowNodes('{bad'));
  });
});
