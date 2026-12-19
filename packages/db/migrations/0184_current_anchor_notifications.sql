CREATE OR REPLACE FUNCTION core.outbox_on_anchor_transaction_state()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'core', 'chain', 'pg_temp'
AS $function$
DECLARE
  v_event TEXT;
BEGIN
  IF NEW.state = 'confirmed' THEN
    v_event := 'anchor.confirmed';
  ELSIF NEW.state IN ('failed', 'reverted', 'dropped')
    OR OLD.state = 'confirmed'
    OR (NEW.state = 'reconciliation_required' AND starts_with(NEW.last_error, 'cre_gateway_rejected:')) THEN
    v_event := 'anchor.failed';
  ELSE
    RETURN NULL;
  END IF;

  -- Receipt watches outlive replacement. Only the current attempt speaks for the batch.
  IF EXISTS (
    SELECT 1 FROM chain.transactions newer
    WHERE newer.batch_id = NEW.batch_id AND (newer.created_at, newer.id) > (NEW.created_at, NEW.id)
  ) THEN
    RETURN NULL;
  END IF;

  PERFORM core.outbox_emit(v_event, COALESCE(NEW.batch_id, NEW.id), NEW.version, NULL,
    jsonb_build_object(
      'transactionId', NEW.id,
      'batchRowId', NEW.batch_id,
      'chainId', NEW.chain_id,
      'txHash', NEW.tx_hash,
      'blockNumber', NEW.block_number,
      'fromState', OLD.state,
      'toState', NEW.state
    )
  );
  RETURN NULL;
END
$function$;
