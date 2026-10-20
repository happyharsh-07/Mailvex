import pg from 'pg';

const { Pool } = pg;

export class PostgresClient {
  /**
   * @param {import('pg').Pool} pool
   * @param {ReturnType<import('../../observability/logger.js').createLogger>} logger
   */
  constructor(pool, logger) {
    this.pool = pool;
    this.logger = logger;
  }

  /**
   * @param {string} databaseUrl
   * @param {ReturnType<import('../../observability/logger.js').createLogger>} logger
   * @param {{ PoolClass?: typeof Pool }} [options]
   */
  static async create(databaseUrl, logger, options = {}) {
    const PoolClass = options.PoolClass ?? Pool;
    const pool = new PoolClass({
      connectionString: databaseUrl,
      max: 10,
      min: 2,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    });

    try {
      await pool.query('SELECT 1');
      logger.info('postgres connected');
      return new PostgresClient(pool, logger);
    } catch (err) {
      await pool.end().catch(() => {});
      throw new Error(`db ping: ${err.message}`, { cause: err });
    }
  }

  async close() {
    await this.pool.end();
  }

  // ============================================================
  // domains table (domain verification worker)
  // ============================================================

  async getDomainStatus(domainId, workspaceId) {
    const q = 'SELECT status FROM domains WHERE id = $1 AND workspace_id = $2';
    const res = await this.pool.query(q, [domainId, workspaceId]);
    if (res.rows.length === 0) return '';
    return res.rows[0].status ?? '';
  }

  async updateDomainVerified(domainId, workspaceId) {
    const q = `UPDATE domains
      SET status = 'verified',
          verified_at = COALESCE(verified_at, NOW()),
          updated_at = NOW()
      WHERE id = $1 AND workspace_id = $2
        AND deleted_at IS NULL
        AND status NOT IN ('deleting', 'deleted')`;
    await this.pool.query(q, [domainId, workspaceId]);
  }

  async updateDomainPending(domainId, workspaceId, attempts) {
    const q = `UPDATE domains
      SET status = 'pending',
          verification_attempts = $3,
          last_verification_check_at = NOW(),
          updated_at = NOW()
      WHERE id = $1 AND workspace_id = $2
        AND deleted_at IS NULL
        AND status NOT IN ('deleting', 'deleted')`;
    await this.pool.query(q, [domainId, workspaceId, attempts]);
  }

  async updateDomainFailed(domainId, workspaceId, attempts) {
    const q = `UPDATE domains
      SET status = 'failed',
          verification_attempts = $3,
          last_verification_check_at = NOW(),
          updated_at = NOW()
      WHERE id = $1 AND workspace_id = $2
        AND deleted_at IS NULL
        AND status NOT IN ('deleting', 'deleted')`;
    await this.pool.query(q, [domainId, workspaceId, attempts]);
  }

  async getStaleVerifyingDomains(staleDurationMs, limit) {
    const q = `
      SELECT d.id, d.workspace_id, d.domain,
             u.email AS owner_email,
             COALESCE(u.first_name, '') AS owner_name
      FROM domains d
      JOIN workspaces w ON w.id = d.workspace_id
      JOIN users u ON u.id = w.owner_user_id
      WHERE d.status IN ('pending', 'verifying')
        AND d.deleted_at IS NULL
        AND d.verification_started_at <= NOW() - ($1 * INTERVAL '1 second')
      ORDER BY d.verification_started_at
      LIMIT $2`;
    const res = await this.pool.query(q, [staleDurationMs / 1000, limit]);
    return res.rows.map((r) => ({
      id: r.id,
      workspaceId: r.workspace_id,
      domain: r.domain,
      ownerEmail: r.owner_email,
      ownerName: r.owner_name,
    }));
  }

  async markDomainExpired(domainId, workspaceId) {
    const q = `UPDATE domains
      SET status = 'failed',
          last_verification_check_at = NOW(),
          updated_at = NOW()
      WHERE id = $1 AND workspace_id = $2
        AND status IN ('pending', 'verifying')
        AND deleted_at IS NULL`;
    await this.pool.query(q, [domainId, workspaceId]);
  }

  // ============================================================
  // email_sends table (transactional email worker)
  // ============================================================

  async getEmailSendStatus(sendId, workspaceId) {
    const q = 'SELECT status FROM email_sends WHERE send_id = $1 AND workspace_id = $2';
    const res = await this.pool.query(q, [sendId, workspaceId]);
    if (res.rows.length === 0) return '';
    return res.rows[0].status ?? '';
  }

  async updateEmailSendSending(sendId, workspaceId) {
    const q = `UPDATE email_sends
      SET status = 'sending', updated_at = NOW()
      WHERE send_id = $1 AND workspace_id = $2 AND status IN ('queued', 'failed', 'sending')`;
    await this.pool.query(q, [sendId, workspaceId]);
  }

  async updateEmailSendSent(sendId, workspaceId, providerMessageId) {
    const q = `UPDATE email_sends
      SET status = 'sent',
          provider_message_id = $3,
          failure_reason = NULL,
          updated_at = NOW()
      WHERE send_id = $1 AND workspace_id = $2 AND status NOT IN ('bounced')`;
    await this.pool.query(q, [sendId, workspaceId, providerMessageId]);
  }

  async updateEmailSendFailed(sendId, workspaceId, reason) {
    const q = `UPDATE email_sends
      SET status = 'failed',
          failure_reason = $3,
          updated_at = NOW()
      WHERE send_id = $1 AND workspace_id = $2 AND status NOT IN ('sent', 'bounced')`;
    await this.pool.query(q, [sendId, workspaceId, reason]);
  }

  // ============================================================
  // segments + contacts (campaign batcher)
  // ============================================================

  async fetchSegmentContactsBatch(workspaceId, segmentId, afterId, limit) {
    const q = `
      SELECT c.id, c.email, COALESCE(c.first_name, '') AS name
      FROM contacts c
      INNER JOIN segment_memberships sm
              ON sm.contact_id = c.id
             AND sm.workspace_id = c.workspace_id
      WHERE c.workspace_id = $1
        AND sm.segment_id = $2
        AND c.status = 'active'
        AND COALESCE(c.is_suppressed, false) = false
        AND COALESCE(c.is_email_valid, true) = true
        AND ($3::text = '' OR c.id > $3::uuid)
      ORDER BY c.id
      LIMIT $4`;
    const res = await this.pool.query(q, [workspaceId, segmentId, afterId ?? '', limit]);
    return res.rows.map((r) => ({
      id: r.id,
      email: r.email,
      name: r.name,
    }));
  }

  // ============================================================
  // campaigns table
  // ============================================================

  async getCampaignStatus(campaignId, workspaceId) {
    const q = 'SELECT status FROM campaigns WHERE id = $1 AND workspace_id = $2';
    const res = await this.pool.query(q, [campaignId, workspaceId]);
    if (res.rows.length === 0) return '';
    return res.rows[0].status ?? '';
  }

  async updateCampaignStarted(campaignId, workspaceId, totalRecipients) {
    const q = `UPDATE campaigns
      SET status = 'sending',
          total_recipients = $3,
          started_at = COALESCE(started_at, NOW()),
          updated_at = NOW()
      WHERE id = $1 AND workspace_id = $2 AND status IN ('queued', 'sending')`;
    await this.pool.query(q, [campaignId, workspaceId, totalRecipients]);
  }

  async incrementCampaignCounts(campaignId, workspaceId, sentDelta, failedDelta) {
    const q = `UPDATE campaigns
      SET sent_count = sent_count + $3,
          failed_count = failed_count + $4,
          updated_at = NOW()
      WHERE id = $1 AND workspace_id = $2
      RETURNING sent_count, failed_count, total_recipients`;
    const res = await this.pool.query(q, [campaignId, workspaceId, sentDelta, failedDelta]);
    const row = res.rows[0];
    return {
      sentCount: Number(row.sent_count),
      failedCount: Number(row.failed_count),
      totalRecipients: Number(row.total_recipients),
    };
  }

  async markCampaignComplete(campaignId, workspaceId) {
    const q = `UPDATE campaigns
      SET status = 'completed',
          completed_at = NOW(),
          updated_at = NOW()
      WHERE id = $1
        AND workspace_id = $2
        AND completed_at IS NULL
        AND total_recipients > 0
        AND sent_count + failed_count >= total_recipients`;
    const res = await this.pool.query(q, [campaignId, workspaceId]);
    return res.rowCount === 1;
  }

  async markCampaignCompleteEmpty(campaignId, workspaceId) {
    const q = `UPDATE campaigns
      SET status = 'completed',
          completed_at = NOW(),
          total_recipients = 0,
          started_at = COALESCE(started_at, NOW()),
          updated_at = NOW()
      WHERE id = $1 AND workspace_id = $2 AND status NOT IN ('completed', 'failed')`;
    await this.pool.query(q, [campaignId, workspaceId]);
  }

  async updateCampaignFailed(campaignId, workspaceId, reason) {
    const q = `UPDATE campaigns
      SET status = 'failed',
          failure_reason = $3,
          completed_at = NOW(),
          updated_at = NOW()
      WHERE id = $1 AND workspace_id = $2 AND status NOT IN ('completed', 'failed')`;
    await this.pool.query(q, [campaignId, workspaceId, reason]);
  }

  // ============================================================
  // campaign_recipients table
  // ============================================================

  async bulkInsertCampaignRecipients(campaignId, workspaceId, contacts) {
    if (!contacts || contacts.length === 0) {
      return [];
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const q = `
        INSERT INTO campaign_recipients
            (id, campaign_id, workspace_id, contact_id, email, name, status, created_at, updated_at)
        VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, 'queued', NOW(), NOW())
        ON CONFLICT (campaign_id, contact_id) DO UPDATE SET updated_at = NOW()
        RETURNING id, email, COALESCE(name, '') AS name`;

      const out = [];
      for (const ct of contacts) {
        const res = await client.query(q, [campaignId, workspaceId, ct.id, ct.email, ct.name ?? '']);
        out.push({
          id: res.rows[0].id,
          email: res.rows[0].email,
          name: res.rows[0].name,
        });
      }
      await client.query('COMMIT');
      return out;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async getCampaignRecipientStatus(recipientId, workspaceId) {
    const q = 'SELECT status FROM campaign_recipients WHERE id = $1 AND workspace_id = $2';
    const res = await this.pool.query(q, [recipientId, workspaceId]);
    if (res.rows.length === 0) return '';
    return res.rows[0].status ?? '';
  }

  async markCampaignRecipientSending(recipientId, workspaceId) {
    const q = `UPDATE campaign_recipients
      SET status = 'sending', updated_at = NOW()
      WHERE id = $1 AND workspace_id = $2 AND status IN ('queued', 'failed', 'sending')`;
    await this.pool.query(q, [recipientId, workspaceId]);
  }

  async markCampaignRecipientSent(recipientId, workspaceId, providerMessageId) {
    const q = `UPDATE campaign_recipients
      SET status = 'sent',
          provider_message_id = $3,
          failure_reason = NULL,
          sent_at = COALESCE(sent_at, NOW()),
          updated_at = NOW()
      WHERE id = $1 AND workspace_id = $2 AND status NOT IN ('bounced')`;
    await this.pool.query(q, [recipientId, workspaceId, providerMessageId]);
  }

  async markCampaignRecipientFailed(recipientId, workspaceId, reason) {
    const q = `UPDATE campaign_recipients
      SET status = 'failed',
          failure_reason = $3,
          updated_at = NOW()
      WHERE id = $1 AND workspace_id = $2 AND status NOT IN ('sent', 'bounced')`;
    await this.pool.query(q, [recipientId, workspaceId, reason]);
  }

  // ============================================================
  // TTL cleanup queries
  // ============================================================

  async deleteOldAuditLogs(retainForMs, limit) {
    const q = `
      DELETE FROM audit_logs
      WHERE id IN (
        SELECT id FROM audit_logs
        WHERE created_at < NOW() - ($1 * INTERVAL '1 second')
        ORDER BY created_at
        LIMIT $2
      )`;
    const res = await this.pool.query(q, [retainForMs / 1000, limit]);
    return res.rowCount ?? 0;
  }

  async deleteOldEvents(retainForMs, limit) {
    const q = `
      DELETE FROM events_raw
      WHERE id IN (
        SELECT id FROM events_raw
        WHERE created_at < NOW() - ($1 * INTERVAL '1 second')
        ORDER BY created_at
        LIMIT $2
      )`;
    const res = await this.pool.query(q, [retainForMs / 1000, limit]);
    return res.rowCount ?? 0;
  }

  // ============================================================
  // events_raw table (event enrichment worker)
  // ============================================================

  async getRawEventStatus(eventId, workspaceId) {
    const q = 'SELECT status FROM events_raw WHERE id = $1 AND workspace_id = $2';
    const res = await this.pool.query(q, [eventId, workspaceId]);
    if (res.rows.length === 0) return '';
    return res.rows[0].status ?? '';
  }

  async markRawEventProcessing(eventId, workspaceId) {
    const q = `UPDATE events_raw
      SET status = 'processing', updated_at = NOW()
      WHERE id = $1 AND workspace_id = $2 AND status IN ('queued', 'processing')`;
    await this.pool.query(q, [eventId, workspaceId]);
  }

  async markRawEventProcessed(eventId, workspaceId) {
    const q = `UPDATE events_raw
      SET status = 'processed', processed_at = NOW(), updated_at = NOW()
      WHERE id = $1 AND workspace_id = $2`;
    await this.pool.query(q, [eventId, workspaceId]);
  }

  async markRawEventFailed(eventId, workspaceId, reason) {
    const q = `UPDATE events_raw
      SET status = 'failed', failure_reason = $3, updated_at = NOW()
      WHERE id = $1 AND workspace_id = $2`;
    await this.pool.query(q, [eventId, workspaceId, reason]);
  }

  async incrementRawEventAttempts(eventId, workspaceId) {
    const q = `UPDATE events_raw
      SET attempts = COALESCE(attempts, 0) + 1, updated_at = NOW()
      WHERE id = $1 AND workspace_id = $2
      RETURNING attempts`;
    const res = await this.pool.query(q, [eventId, workspaceId]);
    return Number(res.rows[0].attempts);
  }

  // ============================================================
  // contacts / identity resolution
  // ============================================================

  async findContactByUserId(workspaceId, userId) {
    const q = `SELECT id, workspace_id, user_id, COALESCE(email,'') AS email, COALESCE(first_name,'') AS name, COALESCE(traits,'{}') AS traits
      FROM contacts
      WHERE workspace_id = $1 AND user_id = $2
      LIMIT 1`;
    const res = await this.pool.query(q, [workspaceId, userId]);
    if (res.rows.length === 0) return null;
    const r = res.rows[0];
    return {
      id: r.id,
      workspaceId: r.workspace_id,
      userId: r.user_id,
      email: r.email,
      name: r.name,
      traits: r.traits,
    };
  }

  async findContactByAnonymousId(workspaceId, anonymousId) {
    const q = `SELECT id, workspace_id, COALESCE(user_id,'') AS user_id, COALESCE(email,'') AS email, COALESCE(first_name,'') AS name, COALESCE(traits,'{}') AS traits
      FROM contacts
      WHERE workspace_id = $1 AND anonymous_id = $2
      LIMIT 1`;
    const res = await this.pool.query(q, [workspaceId, anonymousId]);
    if (res.rows.length === 0) return null;
    const r = res.rows[0];
    return {
      id: r.id,
      workspaceId: r.workspace_id,
      userId: r.user_id,
      email: r.email,
      name: r.name,
      traits: r.traits,
    };
  }

  async upsertContact(workspaceId, userId, anonymousId, traits) {
    const q = `INSERT INTO contacts (id, workspace_id, user_id, anonymous_id, traits, status, created_at, updated_at)
      VALUES (gen_random_uuid(), $1, $2, NULLIF($3,''), $4::jsonb, 'active', NOW(), NOW())
      ON CONFLICT (workspace_id, user_id) DO UPDATE
      SET traits = contacts.traits || EXCLUDED.traits,
          anonymous_id = COALESCE(EXCLUDED.anonymous_id, contacts.anonymous_id),
          updated_at = NOW()
      RETURNING id`;
    const traitsJson = typeof traits === 'string' ? traits : JSON.stringify(traits ?? {});
    const res = await this.pool.query(q, [workspaceId, userId, anonymousId ?? '', traitsJson]);
    return res.rows[0].id;
  }

  async upsertAnonymousContact(workspaceId, anonymousId, traits) {
    const q = `INSERT INTO contacts (id, workspace_id, anonymous_id, traits, status, created_at, updated_at)
      VALUES (gen_random_uuid(), $1, $2, $3::jsonb, 'active', NOW(), NOW())
      ON CONFLICT (workspace_id, anonymous_id) DO UPDATE
      SET traits = contacts.traits || EXCLUDED.traits,
          updated_at = NOW()
      RETURNING id`;
    const traitsJson = typeof traits === 'string' ? traits : JSON.stringify(traits ?? {});
    const res = await this.pool.query(q, [workspaceId, anonymousId, traitsJson]);
    return res.rows[0].id;
  }

  async mergeAnonymousIntoContact(workspaceId, contactId, anonymousId) {
    const q = `UPDATE contacts
      SET anonymous_id = $3, updated_at = NOW()
      WHERE id = $1 AND workspace_id = $2`;
    await this.pool.query(q, [contactId, workspaceId, anonymousId]);
  }

  // ============================================================
  // events_enriched table
  // ============================================================

  async insertEnrichedEvent(row) {
    const q = `INSERT INTO events_enriched
      (id, workspace_id, raw_event_id, contact_id, user_id, anonymous_id,
       event_type, event_name, properties, traits, context, enriched_data, processed_at, created_at)
      VALUES (gen_random_uuid(), $1, $2, NULLIF($3,''), NULLIF($4,''), NULLIF($5,''),
              $6, $7, $8::jsonb, $9::jsonb, $10::jsonb, $11::jsonb, NOW(), NOW())
      ON CONFLICT (raw_event_id) DO NOTHING`;
    const toJson = (v) => (typeof v === 'string' ? v : JSON.stringify(v ?? {}));
    await this.pool.query(q, [
      row.workspaceId,
      row.rawEventId,
      row.contactId ?? '',
      row.userId ?? '',
      row.anonymousId ?? '',
      row.eventType,
      row.eventName ?? '',
      toJson(row.properties),
      toJson(row.traits),
      toJson(row.context),
      toJson(row.enrichedData),
    ]);
  }

  // ============================================================
  // workflow_triggers table
  // ============================================================

  async findMatchingWorkflowTriggers(workspaceId, eventType, eventName) {
    const q = `SELECT workflow_id, COALESCE(event_name,'') AS event_name, COALESCE(event_type,'') AS event_type
      FROM workflow_triggers
      WHERE workspace_id = $1
        AND (event_type = $2 OR event_type IS NULL OR event_type = '')
        AND (event_name = $3 OR event_name IS NULL OR event_name = '')
        AND active = true`;
    const res = await this.pool.query(q, [workspaceId, eventType, eventName ?? '']);
    return res.rows.map((r) => ({
      workflowId: r.workflow_id,
      eventName: r.event_name,
      eventType: r.event_type,
    }));
  }

  // ============================================================
  // segments & segment_memberships tables
  // ============================================================

  async getSegment(segmentId, workspaceId) {
    const q = `SELECT id, workspace_id, name, COALESCE(filter_tree,'{}') AS filter_tree, COALESCE(status,'queued') AS status
      FROM segments
      WHERE id = $1 AND workspace_id = $2`;
    const res = await this.pool.query(q, [segmentId, workspaceId]);
    if (res.rows.length === 0) return null;
    const r = res.rows[0];
    return {
      id: r.id,
      workspaceId: r.workspace_id,
      name: r.name,
      filterTree: r.filter_tree,
      status: r.status,
    };
  }

  async updateSegmentStatus(segmentId, workspaceId, status) {
    const q = `UPDATE segments
      SET status = $3, last_computed = NOW(), updated_at = NOW()
      WHERE id = $1 AND workspace_id = $2`;
    await this.pool.query(q, [segmentId, workspaceId, status]);
  }

  async updateSegmentReady(segmentId, workspaceId, count) {
    const q = `UPDATE segments
      SET status = 'ready', contact_count = $3, last_computed = NOW(), updated_at = NOW()
      WHERE id = $1 AND workspace_id = $2`;
    await this.pool.query(q, [segmentId, workspaceId, count]);
  }

  async getCurrentMemberIds(segmentId, workspaceId) {
    const q = `SELECT contact_id FROM segment_memberships
      WHERE segment_id = $1 AND workspace_id = $2`;
    const res = await this.pool.query(q, [segmentId, workspaceId]);
    return new Set(res.rows.map((r) => r.contact_id));
  }

  async insertSegmentMembers(segmentId, workspaceId, contactIds) {
    if (!contactIds || contactIds.length === 0) return;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const q = `INSERT INTO segment_memberships (segment_id, workspace_id, contact_id, created_at)
        VALUES ($1, $2, $3, NOW())
        ON CONFLICT (segment_id, contact_id) DO NOTHING`;
      for (const id of contactIds) {
        await client.query(q, [segmentId, workspaceId, id]);
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async deleteSegmentMembers(segmentId, workspaceId, contactIds) {
    if (!contactIds || contactIds.length === 0) return;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const q = `DELETE FROM segment_memberships
        WHERE segment_id = $1 AND workspace_id = $2 AND contact_id = $3`;
      for (const id of contactIds) {
        await client.query(q, [segmentId, workspaceId, id]);
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  // ============================================================
  // contacts — segment filter evaluation
  // ============================================================

  async streamContactsForEval(workspaceId, pageSize, fn) {
    let afterId = '';
    while (true) {
      const q = `SELECT id, workspace_id, COALESCE(email,'') AS email,
        COALESCE(first_name,'') AS first_name, COALESCE(last_name,'') AS last_name, COALESCE(phone,'') AS phone,
        COALESCE(lifecycle_stage,'lead') AS lifecycle_stage, COALESCE(lead_score,0) AS lead_score,
        COALESCE(properties,'{}') AS properties, created_at
        FROM contacts
        WHERE workspace_id = $1
          AND deleted_at IS NULL
          AND ($2::text = '' OR id > $2::uuid)
        ORDER BY id
        LIMIT $3`;
      const res = await this.pool.query(q, [workspaceId, afterId, pageSize]);
      if (res.rows.length === 0) {
        break;
      }
      const page = res.rows.map((r) => ({
        id: r.id,
        workspaceId: r.workspace_id,
        email: r.email,
        firstName: r.first_name,
        lastName: r.last_name,
        phone: r.phone,
        lifecycleStage: r.lifecycle_stage,
        leadScore: Number(r.lead_score),
        properties: r.properties,
        createdAt: r.created_at,
      }));
      await fn(page);
      afterId = page[page.length - 1].id;
      if (page.length < pageSize) {
        break;
      }
    }
  }

  async contactHasPerformedEvent(workspaceId, contactId, eventName) {
    const q = `SELECT EXISTS(
      SELECT 1 FROM events_enriched
      WHERE workspace_id = $1 AND contact_id = $2 AND event_name = $3
      LIMIT 1
    ) AS exists`;
    const res = await this.pool.query(q, [workspaceId, contactId, eventName]);
    return Boolean(res.rows[0]?.exists);
  }

  // ============================================================
  // workflows & workflow_executions tables
  // ============================================================

  async getWorkflow(workflowId, workspaceId) {
    const q = `SELECT id, workspace_id, COALESCE(status,'draft') AS status, COALESCE(nodes,'[]') AS nodes
      FROM workflows
      WHERE id = $1 AND workspace_id = $2`;
    const res = await this.pool.query(q, [workflowId, workspaceId]);
    if (res.rows.length === 0) return null;
    const r = res.rows[0];
    return {
      id: r.id,
      workspaceId: r.workspace_id,
      status: r.status,
      nodes: r.nodes,
    };
  }

  async createExecution(workflowId, workspaceId, contactId, triggerEventId) {
    const q = `INSERT INTO workflow_executions
      (id, workflow_id, workspace_id, contact_id, trigger_event_id, status, created_at, updated_at)
      VALUES (gen_random_uuid(), $1, $2, $3, $4, 'running', NOW(), NOW())
      ON CONFLICT (workflow_id, contact_id, trigger_event_id) DO NOTHING
      RETURNING id`;
    const res = await this.pool.query(q, [workflowId, workspaceId, contactId, triggerEventId]);
    if (res.rows.length === 0) {
      return { id: '', created: false };
    }
    return { id: res.rows[0].id, created: true };
  }

  async getExecution(executionId) {
    const q = `SELECT id, workspace_id, workflow_id, contact_id,
      COALESCE(status,'running') AS status, COALESCE(current_node_id,'') AS current_node_id,
      next_run_at, COALESCE(retry_count,0) AS retry_count, COALESCE(failure_reason,'') AS failure_reason
      FROM workflow_executions WHERE id = $1`;
    const res = await this.pool.query(q, [executionId]);
    if (res.rows.length === 0) return null;
    const r = res.rows[0];
    return {
      id: r.id,
      workspaceId: r.workspace_id,
      workflowId: r.workflow_id,
      contactId: r.contact_id,
      status: r.status,
      currentNodeId: r.current_node_id,
      nextRunAt: r.next_run_at,
      retryCount: Number(r.retry_count),
      failureReason: r.failure_reason,
    };
  }

  async advanceExecution(executionId, nodeId, status) {
    const q = `UPDATE workflow_executions
      SET current_node_id = $2, status = $3, updated_at = NOW()
      WHERE id = $1`;
    await this.pool.query(q, [executionId, nodeId, status]);
  }

  async scheduleDelay(executionId, nodeId, nextRunAt) {
    const q = `UPDATE workflow_executions
      SET status = 'waiting', current_node_id = $2, next_run_at = $3, updated_at = NOW()
      WHERE id = $1`;
    await this.pool.query(q, [executionId, nodeId, nextRunAt]);
  }

  async completeExecution(executionId) {
    const q = `UPDATE workflow_executions
      SET status = 'completed', completed_at = NOW(), updated_at = NOW()
      WHERE id = $1`;
    await this.pool.query(q, [executionId]);
  }

  async failExecution(executionId, reason) {
    const q = `UPDATE workflow_executions
      SET status = 'failed', failure_reason = $2, updated_at = NOW()
      WHERE id = $1`;
    await this.pool.query(q, [executionId, reason]);
  }

  async incrementExecutionRetry(executionId) {
    const q = `UPDATE workflow_executions
      SET retry_count = COALESCE(retry_count, 0) + 1, updated_at = NOW()
      WHERE id = $1
      RETURNING retry_count`;
    const res = await this.pool.query(q, [executionId]);
    return Number(res.rows[0].retry_count);
  }

  async fetchDueExecutions(limit) {
    const q = `SELECT id, workspace_id, workflow_id, contact_id,
      COALESCE(status,'waiting') AS status, COALESCE(current_node_id,'') AS current_node_id,
      next_run_at, COALESCE(retry_count,0) AS retry_count, COALESCE(failure_reason,'') AS failure_reason
      FROM workflow_executions
      WHERE status = 'waiting' AND next_run_at <= NOW()
      ORDER BY next_run_at
      LIMIT $1`;
    const res = await this.pool.query(q, [limit]);
    return res.rows.map((r) => ({
      id: r.id,
      workspaceId: r.workspace_id,
      workflowId: r.workflow_id,
      contactId: r.contact_id,
      status: r.status,
      currentNodeId: r.current_node_id,
      nextRunAt: r.next_run_at,
      retryCount: Number(r.retry_count),
      failureReason: r.failure_reason,
    }));
  }

  async getContactForWorkflow(contactId, workspaceId) {
    return this.findContactByUserId(workspaceId, contactId);
  }

  // ============================================================
  // campaign scheduler
  // ============================================================

  async getDueCampaigns(limit) {
    const q = `
      UPDATE campaigns
      SET    status     = 'sending',
             started_at = COALESCE(started_at, NOW()),
             updated_at = NOW()
      WHERE  id IN (
          SELECT id FROM campaigns
          WHERE  status       = 'scheduled'
            AND  scheduled_at <= NOW()
            AND  deleted_at   IS NULL
          ORDER  BY scheduled_at
          LIMIT  $1
          FOR UPDATE SKIP LOCKED
      )
      RETURNING id, workspace_id,
                COALESCE(segment_id::text, '')   AS segment_id,
                COALESCE(sender_email, '')        AS sender_email,
                COALESCE(sender_name,  '')        AS sender_name,
                COALESCE(reply_to,     '')        AS reply_to,
                COALESCE(subject,      '')        AS subject,
                COALESCE(html_body,    '')        AS html_body,
                COALESCE(text_body,    '')        AS text_body`;
    const res = await this.pool.query(q, [limit]);
    return res.rows.map((r) => ({
      id: r.id,
      workspaceId: r.workspace_id,
      segmentId: r.segment_id,
      senderEmail: r.sender_email,
      senderName: r.sender_name,
      replyTo: r.reply_to,
      subject: r.subject,
      htmlBody: r.html_body,
      textBody: r.text_body,
    }));
  }
}
