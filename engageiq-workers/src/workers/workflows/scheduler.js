import { setTimeout as delay } from 'node:timers/promises';
import { ErrLockNotAcquired } from '../../infra/redis/client.js';
import { STATUS_WAITING, parseWorkflowNodes } from './executor.js';

export const SCHEDULER_LOCK_KEY = 'workflow:scheduler:lock';
export const SCHEDULER_LOCK_TTL_MS = 45 * 1000;
export const SCHEDULER_BATCH = 50;

export class WorkflowScheduler {
  constructor(db, executor, locker, intervalMs, logger) {
    this.db = db;
    this.executor = executor;
    this.locker = locker;
    this.intervalMs = intervalMs;
    this.logger = logger;
  }

  async run(signal) {
    this.logger.info('workflow scheduler started', { interval_ms: this.intervalMs });
    while (!signal.aborted) {
      try {
        await delay(this.intervalMs, undefined, { signal });
      } catch {
        break;
      }
      if (signal.aborted) break;
      await this.poll(signal);
    }
    this.logger.info('workflow scheduler stopped');
  }

  async poll(signal) {
    const lockVal = 'scheduler';
    try {
      await this.locker.acquireLock(SCHEDULER_LOCK_KEY, lockVal, SCHEDULER_LOCK_TTL_MS);
    } catch (err) {
      if (err === ErrLockNotAcquired) {
        return;
      }
      this.logger.warn('scheduler lock error', { error: err });
      return;
    }

    try {
      let executions;
      try {
        executions = await this.db.fetchDueExecutions(SCHEDULER_BATCH);
      } catch (err) {
        this.logger.error('fetch due executions failed', { error: err });
        return;
      }
      if (!executions || executions.length === 0) {
        return;
      }
      this.logger.info('resuming due executions', { count: executions.length });

      for (const exec of executions) {
        if (signal?.aborted) return;
        await this.resume(exec);
      }
    } finally {
      await this.locker.releaseLock(SCHEDULER_LOCK_KEY, lockVal).catch(() => {});
    }
  }

  async resume(exec) {
    const lockKey = `workflow:execution:${exec.id}`;
    const lockVal = 'scheduler-resume';
    try {
      await this.locker.acquireLock(lockKey, lockVal, 2 * 60 * 1000);
    } catch (err) {
      if (err === ErrLockNotAcquired) {
        return;
      }
      this.logger.warn('execution lock error', {
        execution_id: exec.id,
        error: err,
      });
      return;
    }

    try {
      const log = this.logger.with({
        execution_id: exec.id,
        workflow_id: exec.workflowId,
      });
      log.info('resuming execution after delay');

      let wf;
      try {
        wf = await this.db.getWorkflow(exec.workflowId, exec.workspaceId);
      } catch (err) {
        log.error('load workflow for resume failed', { error: err });
        await this.db.failExecution(exec.id, 'workflow not found during resume').catch(() => {});
        return;
      }
      if (!wf) {
        log.error('load workflow for resume failed');
        await this.db.failExecution(exec.id, 'workflow not found during resume').catch(() => {});
        return;
      }

      let nodes;
      try {
        nodes = parseWorkflowNodes(wf.nodes);
      } catch (err) {
        log.error('parse nodes for resume failed', { error: err });
        await this.db.failExecution(exec.id, `invalid workflow nodes: ${err.message}`).catch(() => {});
        return;
      }

      let latest;
      try {
        latest = await this.db.getExecution(exec.id);
      } catch {
        return;
      }
      if (!latest || latest.status !== STATUS_WAITING) {
        return;
      }

      try {
        const status = await this.executor.resumeFromDelay({}, latest, nodes);
        log.info('execution resumed', { status });
      } catch (err) {
        log.error('resume failed', { error: err });
        await this.db.failExecution(exec.id, err.message).catch(() => {});
      }
    } finally {
      await this.locker.releaseLock(lockKey, lockVal).catch(() => {});
    }
  }
}
