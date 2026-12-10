-- Phase 4 workspace data: customer lifecycle labels for the unified directory.
-- Additive and repeatable so existing Phase 0-3 databases can be upgraded in place.

ALTER TABLE customers
  ADD COLUMN IF NOT EXISTS lifecycle_stage TEXT NOT NULL DEFAULT 'active';

-- Give the synthetic demo fixture useful, plain operational lifecycle labels.
-- Real customer records retain the conservative default until separately classified.
UPDATE customers
   SET lifecycle_stage = CASE metadata->>'scenario'
     WHEN 'lapsed_high_value_repeat' THEN 'at_risk'
     WHEN 'unresolved_whatsapp_complaint' THEN 'service_attention'
     WHEN 'unanswered_email_quote' THEN 'awaiting_reply'
     ELSE 'active'
   END
 WHERE metadata->>'synthetic' = 'true'
    OR metadata ? 'scenario';

CREATE INDEX IF NOT EXISTS idx_customers_tenant_lifecycle
  ON customers (tenant_id, lifecycle_stage);
