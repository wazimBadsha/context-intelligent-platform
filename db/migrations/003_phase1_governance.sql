-- Phase 1 governance extension.
ALTER TABLE action_outcomes
  ADD COLUMN IF NOT EXISTS dispatched_payload JSONB NOT NULL DEFAULT '{}'::jsonb;

-- Keep malformed-row quarantine idempotent across exact file re-uploads.
ALTER TABLE ingestion_quarantine
  ADD COLUMN IF NOT EXISTS row_fingerprint TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_ingestion_quarantine_idempotency
  ON ingestion_quarantine (tenant_id, source_system, row_fingerprint)
  WHERE row_fingerprint IS NOT NULL;

-- Application audit history is append-only at the database boundary.
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE audit_logs FROM app_user;
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE audit_logs FROM PUBLIC;

CREATE OR REPLACE FUNCTION reject_audit_log_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is append-only'
    USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS audit_logs_reject_mutation ON audit_logs;
CREATE TRIGGER audit_logs_reject_mutation
  BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION reject_audit_log_mutation();
