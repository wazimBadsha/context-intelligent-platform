-- Phase 3: Human approvals, idempotent mocked dispatch and outcome attribution.
-- Additive migration: preserve existing Phase 0-2 data and idempotency constraints.

ALTER TABLE action_outcomes
  ADD COLUMN IF NOT EXISTS measured_event_id UUID,
  ADD COLUMN IF NOT EXISTS reply_observed BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS negative_observed BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS measurement_details JSONB NOT NULL DEFAULT '{}'::jsonb;

-- The Phase 0-2 outcome table did not persist a channel column. Add it
-- before applying the Phase 3 channel constraint, backfilling historical
-- records from the recommendation's approved/suggested channel.
ALTER TABLE action_outcomes
  ADD COLUMN IF NOT EXISTS channel TEXT,
  ADD COLUMN IF NOT EXISTS executed_at TIMESTAMPTZ;

UPDATE action_outcomes ao
   SET channel = COALESCE(r.suggested_action->>'channel', 'internal_task'),
       executed_at = COALESCE(ao.executed_at, r.created_at, NOW())
  FROM recommendations r
 WHERE r.tenant_id = ao.tenant_id
   AND r.id = ao.recommendation_id
   AND (ao.channel IS NULL OR ao.executed_at IS NULL);

UPDATE action_outcomes
   SET channel = 'internal_task'
 WHERE channel IS NULL;

UPDATE action_outcomes
   SET executed_at = NOW()
 WHERE executed_at IS NULL;

ALTER TABLE action_outcomes
  ALTER COLUMN channel SET DEFAULT 'internal_task',
  ALTER COLUMN channel SET NOT NULL,
  ALTER COLUMN executed_at SET DEFAULT NOW(),
  ALTER COLUMN executed_at SET NOT NULL;

ALTER TABLE action_outcomes
  DROP CONSTRAINT IF EXISTS action_outcomes_delivery_status_check;
ALTER TABLE action_outcomes
  ADD CONSTRAINT action_outcomes_delivery_status_check
  CHECK (delivery_status IN ('PENDING', 'MOCK_SENT', 'SENT', 'FAILED', 'HOLDOUT_SKIPPED'));

ALTER TABLE action_outcomes
  DROP CONSTRAINT IF EXISTS action_outcomes_outcome_status_check;
ALTER TABLE action_outcomes
  ADD CONSTRAINT action_outcomes_outcome_status_check
  CHECK (outcome_status IN ('PENDING', 'CONVERTED', 'REPLIED', 'NO_RESPONSE', 'NEGATIVE'));

ALTER TABLE action_outcomes
  DROP CONSTRAINT IF EXISTS action_outcomes_channel_check;
ALTER TABLE action_outcomes
  ADD CONSTRAINT action_outcomes_channel_check
  CHECK (channel IN ('whatsapp', 'email', 'internal_task'));

-- Composite keys ensure outcome and evidence references cannot cross tenant boundaries.
ALTER TABLE recommendations
  DROP CONSTRAINT IF EXISTS recommendations_tenant_id_id_key;
ALTER TABLE recommendations
  ADD CONSTRAINT recommendations_tenant_id_id_key UNIQUE (tenant_id, id);

ALTER TABLE events
  DROP CONSTRAINT IF EXISTS events_tenant_id_id_key;
ALTER TABLE events
  ADD CONSTRAINT events_tenant_id_id_key UNIQUE (tenant_id, id);

ALTER TABLE action_outcomes
  DROP CONSTRAINT IF EXISTS action_outcomes_recommendation_tenant_fk;
ALTER TABLE action_outcomes
  ADD CONSTRAINT action_outcomes_recommendation_tenant_fk
  FOREIGN KEY (tenant_id, recommendation_id)
  REFERENCES recommendations (tenant_id, id) ON DELETE CASCADE;

ALTER TABLE action_outcomes
  DROP CONSTRAINT IF EXISTS action_outcomes_measured_event_tenant_fk;
ALTER TABLE action_outcomes
  ADD CONSTRAINT action_outcomes_measured_event_tenant_fk
  FOREIGN KEY (tenant_id, measured_event_id)
  REFERENCES events (tenant_id, id);

ALTER TABLE action_approvals
  DROP CONSTRAINT IF EXISTS action_approvals_recommendation_tenant_fk;
ALTER TABLE action_approvals
  ADD CONSTRAINT action_approvals_recommendation_tenant_fk
  FOREIGN KEY (tenant_id, recommendation_id)
  REFERENCES recommendations (tenant_id, id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_action_outcomes_attribution
  ON action_outcomes (tenant_id, attribution_type, outcome_status, executed_at DESC);

CREATE INDEX IF NOT EXISTS idx_action_approvals_tenant_decided
  ON action_approvals (tenant_id, decided_at DESC);

GRANT SELECT, INSERT, UPDATE ON action_outcomes TO app_user;
GRANT SELECT, INSERT ON action_approvals TO app_user;
