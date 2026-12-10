-- Phase 2: tenant-scoped LLM usage accounting and redacted prompt cache.
-- All access is through the non-superuser app_user role and forced RLS.

CREATE TABLE IF NOT EXISTS tenant_llm_usage (
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  billing_month DATE NOT NULL,
  used_tokens INTEGER NOT NULL DEFAULT 0 CHECK (used_tokens >= 0),
  token_cap INTEGER NOT NULL DEFAULT 50000 CHECK (token_cap > 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, billing_month)
);

CREATE TABLE IF NOT EXISTS llm_prompt_cache (
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  cache_key TEXT NOT NULL CHECK (length(cache_key) = 64),
  response_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, cache_key)
);

GRANT SELECT, INSERT, UPDATE ON tenant_llm_usage TO app_user;
GRANT SELECT, INSERT ON llm_prompt_cache TO app_user;

ALTER TABLE tenant_llm_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_llm_usage FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_tenant_llm_usage ON tenant_llm_usage;
CREATE POLICY tenant_isolation_tenant_llm_usage ON tenant_llm_usage
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

ALTER TABLE llm_prompt_cache ENABLE ROW LEVEL SECURITY;
ALTER TABLE llm_prompt_cache FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_llm_prompt_cache ON llm_prompt_cache;
CREATE POLICY tenant_isolation_llm_prompt_cache ON llm_prompt_cache
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
