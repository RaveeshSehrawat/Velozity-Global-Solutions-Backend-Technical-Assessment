-- prisma/migrations/audit_immutable_trigger.sql
-- This migration adds a trigger that prevents UPDATE and DELETE on audit_logs
-- This enforces the append-only constraint at the database level

CREATE OR REPLACE FUNCTION prevent_audit_log_modification()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs are append-only: UPDATE and DELETE operations are not permitted. Entry ID: %', OLD.id;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER audit_logs_immutable_update
  BEFORE UPDATE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION prevent_audit_log_modification();

CREATE TRIGGER audit_logs_immutable_delete
  BEFORE DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION prevent_audit_log_modification();
