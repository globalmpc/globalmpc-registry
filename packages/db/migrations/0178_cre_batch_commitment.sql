-- The CRE lookup returns only the immutable commitment reserved for an exact receiver.
-- It intentionally crosses project boundaries for the deployment's batch-worker queue.
ALTER TABLE chain.transactions
  ADD COLUMN cre_lookup_hash text CHECK (cre_lookup_hash ~ '^[0-9a-f]{64}$'),
  ADD COLUMN cre_lookup_until timestamptz,
  ADD COLUMN cre_next_attempt_at timestamptz,
  ADD COLUMN cre_retry_requested boolean NOT NULL DEFAULT false;

CREATE FUNCTION chain.cre_batch_commitment(p_batch_id text, p_chain_id integer, p_receiver text, p_lookup_hash text)
RETURNS TABLE ("batchId" text, root text, "manifestHash" text, "recordCount" integer, "schemaVersion" text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET row_security = off
AS $$
  SELECT b.batch_id, b.merkle_root, b.manifest_hash, b.record_count, b.schema_version::text
  FROM chain.anchor_batches b
  WHERE b.batch_id = p_batch_id
    AND EXISTS (
      SELECT 1 FROM chain.transactions t
      WHERE t.batch_id = b.id AND t.chain_id = p_chain_id
        AND t.contract_address = p_receiver AND t.state = 'created'
        AND t.attempts > 0 AND t.cre_lookup_until > now() AND t.cre_lookup_hash = p_lookup_hash
    )
$$;

REVOKE ALL ON FUNCTION chain.cre_batch_commitment(text, integer, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION chain.cre_batch_commitment(text, integer, text, text) TO mpc_app;
