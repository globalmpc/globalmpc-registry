-- Keep the issuance epoch outside the signed report and idempotency response.
-- Manual and pre-migration observations have no independently recorded epoch.
ALTER TABLE core.cre_reports ADD COLUMN workflow_epoch numeric
  CHECK (scale(workflow_epoch) = 0 AND workflow_epoch BETWEEN 1 AND 18446744073709551615);
