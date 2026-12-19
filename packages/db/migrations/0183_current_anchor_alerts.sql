-- Count actionable attempts, keeping receipt watches and other gauges from 0118/0131.
CREATE OR REPLACE FUNCTION core.operational_gauges()
RETURNS TABLE (metric TEXT, label TEXT, value BIGINT)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = core, chain, pg_temp
SET row_security = off
AS $$
  SELECT 'anchor_transactions'::TEXT, t.state::TEXT, COUNT(*)
  FROM chain.transactions t
  WHERE t.state NOT IN ('created', 'failed', 'reverted', 'dropped', 'reconciliation_required')
     OR NOT EXISTS (
       SELECT 1 FROM chain.transactions newer
       WHERE newer.batch_id = t.batch_id AND (newer.created_at, newer.id) > (t.created_at, t.id)
     )
  GROUP BY t.state

  UNION ALL

  SELECT 'outbox_pending'::TEXT, 'all'::TEXT, COUNT(*)
  FROM core.outbox
  WHERE published_at IS NULL

  UNION ALL

  SELECT 'uploads_quarantined'::TEXT, 'all'::TEXT, COUNT(*)
  FROM core.object_uploads
  WHERE state = 'quarantined'

  UNION ALL

  SELECT 'worker_seconds_since_heartbeat'::TEXT, h.worker_kind,
         GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now() - h.last_seen_at)))::BIGINT)
  FROM core.worker_heartbeats h

  UNION ALL

  SELECT 'notification_deliveries'::TEXT, d.state, COUNT(*)
  FROM core.notification_deliveries d
  GROUP BY d.state

  UNION ALL

  -- No row while no proposal is open: an absent series, not a 0 that reads as "fresh".
  SELECT 'anchor_proposal_oldest_age_seconds'::TEXT, 'proposed'::TEXT,
         GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now() - MIN(p.created_at))))::BIGINT)
  FROM chain.anchor_proposals p
  WHERE p.state = 'proposed'
  HAVING COUNT(*) > 0

  UNION ALL

  SELECT 'email_code_addresses_limited'::TEXT, 'code_start'::TEXT, COUNT(*)
  FROM (
    SELECT e.bucket FROM core.auth_rate_events e
    WHERE e.action = 'code_start' AND e.bucket LIKE 'email:%'
      AND e.occurred_at > now() - interval '15 minutes'
    GROUP BY e.bucket
    HAVING COUNT(*) >= 5
  ) saturated
$$;
