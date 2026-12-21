-- migrate:no-transaction
-- Bound the per-batch latest-attempt probes in claims, proof reads and retry checks.
DROP INDEX CONCURRENTLY IF EXISTS chain.transactions_batch_order_idx;
CREATE INDEX CONCURRENTLY transactions_batch_order_idx
  ON chain.transactions (batch_id, created_at DESC, id DESC);
