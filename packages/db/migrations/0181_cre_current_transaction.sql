-- A reservation cannot authorize a lookup after replacement, even before token expiry.
CREATE OR REPLACE FUNCTION chain.cre_batch_commitment(p_batch_id text, p_chain_id integer, p_receiver text, p_lookup_hash text)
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
        AND NOT EXISTS (
          SELECT 1 FROM chain.transactions newer
          WHERE newer.batch_id = t.batch_id AND (newer.created_at, newer.id) > (t.created_at, t.id)
        )
        AND t.attempts > 0 AND t.cre_lookup_until > now() AND t.cre_lookup_hash = p_lookup_hash
    )
$$;
