import { Counter, Registry, collectDefaultMetrics } from 'prom-client';

export const register = new Registry();
collectDefaultMetrics({ register });

function counter(name, help) {
  return new Counter({ name, help, registers: [register] });
}

export const metrics = {
  // Cleanup
  auditLogsDeleted: counter(
    'cleanup_audit_logs_deleted_total',
    'Total audit_logs rows deleted by the cleanup scheduler.',
  ),
  eventsRawDeleted: counter(
    'cleanup_events_raw_deleted_total',
    'Total events_raw rows deleted by the cleanup scheduler (cascades to events_enriched).',
  ),

  // Domain verification / SES
  verifySuccess: counter(
    'domain_verification_success_total',
    'Total number of domains successfully verified.',
  ),
  verifyFailure: counter(
    'domain_verification_failure_total',
    'Total number of domains marked as verification failed.',
  ),
  verifyRetries: counter(
    'domain_verification_retries_total',
    'Total number of retry-scheduled (pending) verification checks.',
  ),
  sesAPIFailures: counter(
    'ses_api_failures_total',
    'Total number of SES API call failures.',
  ),

  // Transactional email
  emailsProcessed: counter(
    'email_processed_total',
    'Total number of email send messages consumed.',
  ),
  emailsSent: counter(
    'email_sent_total',
    'Total number of emails successfully sent via SES.',
  ),
  emailsFailed: counter(
    'email_failed_total',
    'Total number of emails marked as permanently failed.',
  ),
  emailRetries: counter(
    'email_retries_total',
    'Total number of transient retries scheduled.',
  ),
  emailSESFailures: counter(
    'email_ses_failures_total',
    'Total number of SES API call failures.',
  ),
  rateLimitWaits: counter(
    'email_rate_limit_waits_total',
    'Total number of rate limit waits encountered.',
  ),
  dlqEvents: counter(
    'email_dlq_total',
    'Total number of messages routed to DLQ after exhausting retries.',
  ),

  // Campaigns
  campaignsProcessed: counter(
    'campaign_processed_total',
    'Total campaign-start jobs consumed.',
  ),
  campaignsCompleted: counter(
    'campaign_completed_total',
    'Total campaigns marked completed.',
  ),
  campaignRecipientsResolved: counter(
    'campaign_recipients_resolved_total',
    'Total contacts resolved from segments.',
  ),
  campaignChunksCreated: counter(
    'campaign_chunks_created_total',
    'Total chunk jobs published.',
  ),
  campaignEmailsSent: counter(
    'campaign_emails_sent_total',
    'Total per-recipient sends that succeeded.',
  ),
  campaignEmailsFailed: counter(
    'campaign_emails_failed_total',
    'Total per-recipient sends that failed permanently.',
  ),
  campaignChunkRetries: counter(
    'campaign_chunk_retries_total',
    'Total chunks naked for retry due to transient errors.',
  ),
  campaignChunkDLQ: counter(
    'campaign_chunk_dlq_total',
    'Total chunks routed to DLQ.',
  ),

  // Events
  eventsProcessed: counter(
    'events_processed_total',
    'Total raw events consumed.',
  ),
  enrichFailures: counter(
    'events_enrich_failures_total',
    'Total enrichment failures.',
  ),
  workflowsTriggered: counter(
    'events_workflows_triggered_total',
    'Total workflow trigger events published.',
  ),
  eventRetries: counter(
    'events_retries_total',
    'Total transient retries.',
  ),
  duplicateDrops: counter(
    'events_duplicate_drops_total',
    'Total duplicate events dropped.',
  ),

  // Segments
  refreshJobs: counter(
    'segment_refresh_jobs_total',
    'Total segment refresh jobs consumed.',
  ),
  contactsMatched: counter(
    'segment_contacts_matched_total',
    'Total contacts matched across all segment refreshes.',
  ),
  membershipInserts: counter(
    'segment_membership_inserts_total',
    'Total new segment memberships inserted.',
  ),
  membershipRemovals: counter(
    'segment_membership_removals_total',
    'Total stale segment memberships removed.',
  ),
  refreshFailures: counter(
    'segment_refresh_failures_total',
    'Total segment refresh failures.',
  ),
  refreshRetries: counter(
    'segment_refresh_retries_total',
    'Total segment refresh retries.',
  ),

  // Workflows
  workflowTriggers: counter(
    'workflow_triggers_total',
    'Total workflow.trigger messages consumed.',
  ),
  workflowExecutionsStarted: counter(
    'workflow_executions_started_total',
    'Total workflow executions created.',
  ),
  workflowEmailsTriggered: counter(
    'workflow_emails_triggered_total',
    'Total transactional emails published by workflow engine.',
  ),
  workflowDelaysScheduled: counter(
    'workflow_delays_scheduled_total',
    'Total delay nodes scheduled.',
  ),
  workflowCompletions: counter(
    'workflow_completions_total',
    'Total workflow executions completed.',
  ),
  workflowFailures: counter(
    'workflow_failures_total',
    'Total workflow executions failed.',
  ),
};
