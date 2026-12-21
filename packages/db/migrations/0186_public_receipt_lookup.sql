-- An adopted or resubmitted transaction can replace the hash on the same row.
-- Keep recorded receipts searchable without exposing gas or changing proof selection.
-- Use the existing gas_spend (chain_id, tx_hash) key. Recovery stays on the original chain.

CREATE OR REPLACE FUNCTION core.public_hash_lookup(p_hash TEXT)
RETURNS TABLE (
  matched_on        TEXT,
  registry_type     TEXT,
  public_key        TEXT,
  entry_version_id  UUID,
  version           INTEGER,
  status            TEXT,
  merkle_root       TEXT,
  transaction_hash  TEXT,
  chain_id          INTEGER,
  contract_address  TEXT
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = core, chain, pg_temp
AS $$
  SELECT CASE
           WHEN l.leaf_hash = p_hash THEN 'leaf_hash'
           WHEN b.merkle_root = p_hash THEN 'merkle_root'
           WHEN b.batch_id = p_hash THEN 'batch_id'
           ELSE 'transaction_hash'
         END,
         e.registry_type::text,
         e.public_key,
         v.id,
         v.version,
         v.status::text,
         b.merkle_root,
         latest_tx.tx_hash,
         CASE WHEN latest_tx.tx_hash IS NOT NULL THEN latest_tx.chain_id END,
         CASE WHEN latest_tx.tx_hash IS NOT NULL THEN latest_tx.contract_address END
  FROM chain.anchor_batch_leaves l
  JOIN chain.anchor_batches b ON b.id = l.batch_id
  JOIN core.registry_entry_versions v ON v.id = l.entry_version_id
  JOIN core.registry_entries e ON e.id = v.entry_id
  -- Displays the most recent submission. Lookups by a replaced earlier tx hash reach the same batch.
  LEFT JOIN LATERAL (
    SELECT t.tx_hash, t.chain_id, t.contract_address FROM chain.transactions t
    WHERE t.batch_id = b.id ORDER BY t.created_at DESC, t.id DESC LIMIT 1
  ) latest_tx ON true
  WHERE (
          l.leaf_hash = p_hash
       OR b.merkle_root = p_hash
       OR b.batch_id = p_hash
       OR EXISTS (
            SELECT 1 FROM chain.transactions t
            WHERE t.batch_id = b.id AND t.tx_hash = p_hash
          )
       OR EXISTS (
            SELECT 1 FROM chain.gas_spend g
            JOIN chain.transactions t ON t.id = g.transaction_id
            WHERE g.chain_id = t.chain_id AND g.tx_hash = p_hash AND t.batch_id = b.id
          )
        )
    AND v.status IN ('published', 'revoked', 'superseded')
    AND v.public_projection IS NOT NULL
  ORDER BY e.public_key, v.version DESC
  LIMIT 50
$$;
