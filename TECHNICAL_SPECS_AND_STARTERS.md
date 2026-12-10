# Technical Specifications & Starter Artifacts

The coding agent should materialize these specifications directly into the repository files defined in `AGENTS.md`.

---

## 1. PostgreSQL + pgvector Starter Schema & RLS (`db/migrations/001_initial_schema.sql` & `002_rls_policies.sql`)

```sql
-- ==========================================
-- FILE: db/migrations/001_initial_schema.sql
-- ==========================================

-- Enable required extensions (use pgvector/pgvector:pg16 image for pgvector 0.8+)
CREATE EXTENSION IF NOT EXISTS "pgcrypto";
CREATE EXTENSION IF NOT EXISTS "vector";

-- Create non-superuser runtime role for RLS enforcement (override password via env/init script)
DO $$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_user') THEN
        CREATE ROLE app_user LOGIN PASSWORD 'change_me_in_local_env' NOSUPERUSER NOCREATEDB NOCREATEROLE;
    END IF;
END $$;

-- 1. Tenants (Root registry; managed by control plane / migrations, read-only lookup for app_user)
CREATE TABLE tenants (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    vertical TEXT NOT NULL DEFAULT 'ecommerce',
    settings JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Canonical Customers (Unified Profiles + DPDP Consent/Erasure Lifecycle)
CREATE TABLE customers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    display_name TEXT,
    primary_email TEXT,
    primary_phone_e164 TEXT,
    lifecycle_stage TEXT NOT NULL DEFAULT 'active',
    consent_status TEXT NOT NULL DEFAULT 'GRANTED'
        CHECK (consent_status IN ('GRANTED', 'REVOKED', 'ERASURE_REQUESTED', 'ERASED')),
    erased_at TIMESTAMPTZ,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_customers_tenant_email ON customers (tenant_id, primary_email);
CREATE INDEX idx_customers_tenant_phone ON customers (tenant_id, primary_phone_e164);

-- 3. Identity Links (Provenance & Confidence — inspected in Context Explorer)
CREATE TABLE identity_links (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    customer_id UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    source_system TEXT NOT NULL,          -- 'shopify', 'woocommerce', 'pos', 'whatsapp', 'instagram', 'gmail', 'csv'
    source_identifier TEXT NOT NULL,      -- external ID, normalized phone, email (or anonymized hash after DPDP erasure)
    identifier_type TEXT NOT NULL,        -- 'email', 'phone_e164', 'external_id'
    match_rule TEXT NOT NULL,             -- 'exact_email', 'exact_phone', 'manual_merge', 'fuzzy_proposed'
    confidence NUMERIC(3,2) NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
    status TEXT NOT NULL DEFAULT 'CONFIRMED' CHECK (status IN ('CONFIRMED', 'PROPOSED', 'REJECTED')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, source_system, identifier_type, source_identifier)
);

-- 4. Normalized Canonical Events
CREATE TABLE events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    customer_id UUID REFERENCES customers(id) ON DELETE SET NULL,
    source_system TEXT NOT NULL,
    source_event_id TEXT NOT NULL,
    event_type TEXT NOT NULL,             -- 'order_placed', 'order_delivered', 'message_received', 'message_sent', 'complaint_opened', 'quote_sent', 'quote_accepted', 'inventory_updated'
    occurred_at TIMESTAMPTZ NOT NULL,
    payload JSONB NOT NULL,
    summary_text TEXT,
    embedding VECTOR(1536),               -- Optional semantic context for unstructured notes/messages
    ingested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, source_system, source_event_id)
);
CREATE INDEX idx_events_tenant_customer_time ON events (tenant_id, customer_id, occurred_at DESC);
-- Semantic search index (queries MUST set `SET LOCAL hnsw.iterative_scan = strict_order;` under RLS)
CREATE INDEX idx_events_embedding_hnsw ON events USING hnsw (embedding vector_cosine_ops)
    WHERE embedding IS NOT NULL;

-- 5. Three-Tier Temporal Memory (Layer 1 Core: Session, Recent, Long-Term with Exponential Decay)
CREATE TABLE customer_memory_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    customer_id UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    memory_tier TEXT NOT NULL CHECK (memory_tier IN ('session', 'recent', 'long_term')),
    memory_key TEXT NOT NULL,             -- e.g., 'purchase_cadence_days', 'late_delivery_flag', 'open_quote_sku'
    memory_value JSONB NOT NULL,
    source_event_ids UUID[] NOT NULL DEFAULT '{}',
    base_weight NUMERIC(4,3) NOT NULL DEFAULT 1.000 CHECK (base_weight >= 0 AND base_weight <= 1),
    decay_half_life_days NUMERIC(6,2) NOT NULL DEFAULT 30.00 CHECK (decay_half_life_days > 0),
    observed_at TIMESTAMPTZ NOT NULL,
    expires_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, customer_id, memory_tier, memory_key)
);
CREATE INDEX idx_memory_tenant_customer_tier ON customer_memory_items (tenant_id, customer_id, memory_tier);

-- 6. Ingestion Quarantine (Messy Data Safety Net)
CREATE TABLE ingestion_quarantine (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    batch_id UUID NOT NULL,
    source_system TEXT NOT NULL,
    row_number INT,
    raw_payload JSONB NOT NULL,
    error_reasons JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 7. Recommendations (Next-Best-Action with Observed / Inferred / Unknown Separation)
CREATE TABLE recommendations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    customer_id UUID REFERENCES customers(id) ON DELETE CASCADE, -- NULL allowed for non-customer operational actions like 'stock_check'
    action_type TEXT NOT NULL
        CHECK (action_type IN ('winback_followup', 'resolve_complaint', 'quote_followup', 'cross_sell', 'stock_check')),
    strategy_used TEXT NOT NULL,          -- 'rules_and_stats_v1', 'classical_item_sim_v1', 'lgbm_ranker_v1'
    priority_score NUMERIC(5,4) NOT NULL CHECK (priority_score >= 0 AND priority_score <= 1),
    confidence NUMERIC(3,2) NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
    title TEXT NOT NULL,
    explanation TEXT NOT NULL,
    observed_facts JSONB NOT NULL,        -- Array of { event_id, fact, occurred_at? }
    inferred_signals JSONB NOT NULL,      -- Array of { hypothesis, metric_name?, metric_value?, confidence }
    unknown_gaps JSONB NOT NULL DEFAULT '[]'::jsonb, -- Array of explicit missing-data strings
    uncertainty_notes TEXT,
    evidence_refs JSONB NOT NULL,         -- Array of { event_id, reason, metric_name?, metric_value? }
    suggested_action JSONB NOT NULL,      -- { channel, recipient, subject?, draft_message }
    is_holdout BOOLEAN NOT NULL DEFAULT FALSE, -- TRUE = control cohort (MUST use status = 'HOLDOUT_SUPPRESSED')
    status TEXT NOT NULL DEFAULT 'PENDING_REVIEW'
        CHECK (status IN ('PENDING_REVIEW', 'APPROVED', 'EDITED_AND_APPROVED', 'REJECTED', 'EXECUTED', 'EXPIRED', 'HOLDOUT_SUPPRESSED')),
    expires_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK ((is_holdout = FALSE) OR (status = 'HOLDOUT_SUPPRESSED'))
);
CREATE INDEX idx_recommendations_tenant_status ON recommendations (tenant_id, status, priority_score DESC);
CREATE INDEX idx_recommendations_cooldown ON recommendations (tenant_id, customer_id, status, created_at DESC);

-- 8. Copilot Investigation Runs (8 Explicit Lifecycle States)
CREATE TABLE copilot_runs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    customer_id UUID REFERENCES customers(id) ON DELETE SET NULL,
    initiated_by TEXT NOT NULL,
    query_text TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'IDLE'
        CHECK (state IN (
            'IDLE',
            'INVESTIGATING',
            'CLARIFICATION_REQUIRED',
            'EVIDENCE_READY',
            'LOW_CONFIDENCE',
            'ACTION_PREPARED',
            'APPROVED',
            'FAILED'
        )),
    clarification_prompt TEXT,
    observed_facts JSONB NOT NULL DEFAULT '[]'::jsonb,
    inferred_signals JSONB NOT NULL DEFAULT '[]'::jsonb,
    unknown_gaps JSONB NOT NULL DEFAULT '[]'::jsonb,
    confidence NUMERIC(3,2) CHECK (confidence >= 0 AND confidence <= 1),
    recommendation_id UUID REFERENCES recommendations(id) ON DELETE SET NULL,
    error_detail TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_copilot_runs_tenant_state ON copilot_runs (tenant_id, state, created_at DESC);

-- 9. Human Approvals & Feedback
CREATE TABLE action_approvals (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    recommendation_id UUID NOT NULL REFERENCES recommendations(id) ON DELETE CASCADE,
    reviewer_id TEXT NOT NULL,
    decision TEXT NOT NULL CHECK (decision IN ('APPROVED', 'EDITED_AND_APPROVED', 'REJECTED')),
    edited_action JSONB,
    rejection_reason TEXT,
    decided_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (tenant_id, recommendation_id)
);

-- 10. Action Executions & Holdout-Aware Outcome Measurement
CREATE TABLE action_outcomes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    recommendation_id UUID NOT NULL REFERENCES recommendations(id) ON DELETE CASCADE,
    idempotency_key TEXT NOT NULL,
    attribution_type TEXT NOT NULL DEFAULT 'INTERVENTION'
        CHECK (attribution_type IN ('INTERVENTION', 'HOLDOUT_CONTROL')),
    executed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    channel TEXT NOT NULL,
    dispatched_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    delivery_status TEXT NOT NULL CHECK (delivery_status IN ('MOCK_SENT', 'SENT', 'FAILED', 'HOLDOUT_SKIPPED')),
    outcome_status TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (outcome_status IN ('PENDING', 'CONVERTED', 'REPLIED', 'NO_RESPONSE', 'NEGATIVE')),
    attributed_revenue NUMERIC(12,2) DEFAULT 0,
    measured_at TIMESTAMPTZ,
    UNIQUE (tenant_id, recommendation_id),
    UNIQUE (tenant_id, idempotency_key)
);

-- 11. Append-Only Governance & DPDP Audit Logs
CREATE TABLE audit_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    actor_id TEXT NOT NULL,
    action TEXT NOT NULL,                 -- 'APPROVAL_DECIDED', 'ACTION_DISPATCHED', 'CONSENT_UPDATED', 'CUSTOMER_ERASED', 'COPILOT_RUN_CREATED'
    target_type TEXT NOT NULL,            -- 'recommendation', 'customer', 'copilot_run', 'action_outcome'
    target_id UUID NOT NULL,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_audit_logs_tenant_time ON audit_logs (tenant_id, created_at DESC);

-- ==========================================
-- FILE: db/migrations/002_rls_policies.sql
-- ==========================================
-- Application MUST connect as `app_user` and run:
-- `SET LOCAL app.current_tenant_id = '<uuid>';` inside every transaction.

GRANT USAGE ON SCHEMA public TO app_user;
GRANT SELECT ON tenants TO app_user;
GRANT SELECT, INSERT ON audit_logs TO app_user; -- Append-only: NO UPDATE or DELETE
GRANT SELECT, INSERT, UPDATE, DELETE ON
    customers, identity_links, events, customer_memory_items,
    ingestion_quarantine, recommendations, copilot_runs,
    action_approvals, action_outcomes
TO app_user;

-- Restrict tenants table to current tenant when queried by app_user
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_tenants ON tenants
    USING (id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

DO $$
DECLARE
    tbl TEXT;
BEGIN
    FOREACH tbl IN ARRAY ARRAY[
        'customers', 'identity_links', 'events', 'customer_memory_items',
        'ingestion_quarantine', 'recommendations', 'copilot_runs',
        'action_approvals', 'action_outcomes', 'audit_logs'
    ]
    LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY;', tbl);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY;', tbl);
        EXECUTE format(
            'CREATE POLICY tenant_isolation_%I ON %I
             USING (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid)
             WITH CHECK (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid);',
            tbl, tbl
        );
    END LOOP;
END $$;
```

---

## 2. Canonical Contracts (`contracts/`)

### A. Canonical Event Contract (`contracts/canonical_event.schema.json`)
```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "CanonicalEvent",
  "type": "object",
  "required": ["tenant_id", "source_system", "source_event_id", "event_type", "occurred_at", "identifiers", "payload"],
  "properties": {
    "tenant_id": { "type": "string", "format": "uuid" },
    "source_system": { "type": "string", "enum": ["shopify", "woocommerce", "pos", "whatsapp", "instagram", "gmail", "csv"] },
    "source_event_id": { "type": "string", "minLength": 1 },
    "event_type": {
      "type": "string",
      "enum": [
        "order_placed",
        "order_delivered",
        "message_received",
        "message_sent",
        "complaint_opened",
        "quote_sent",
        "quote_accepted",
        "inventory_updated"
      ]
    },
    "occurred_at": { "type": "string", "format": "date-time" },
    "identifiers": {
      "type": "object",
      "properties": {
        "email": { "type": ["string", "null"] },
        "phone": { "type": ["string", "null"] },
        "external_customer_id": { "type": ["string", "null"] },
        "display_name": { "type": ["string", "null"] }
      }
    },
    "payload": { "type": "object" }
  }
}
```

### B. Recommendation Contract (`contracts/recommendation.schema.json`)
```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "Recommendation",
  "type": "object",
  "required": [
    "tenant_id", "customer_id", "action_type", "strategy_used",
    "priority_score", "confidence", "title", "explanation",
    "observed_facts", "inferred_signals", "unknown_gaps",
    "evidence_refs", "suggested_action"
  ],
  "properties": {
    "tenant_id": { "type": "string", "format": "uuid" },
    "customer_id": { "type": ["string", "null"], "format": "uuid" },
    "action_type": { "type": "string", "enum": ["winback_followup", "resolve_complaint", "quote_followup", "cross_sell", "stock_check"] },
    "strategy_used": { "type": "string", "enum": ["rules_and_stats_v1", "classical_item_sim_v1", "lgbm_ranker_v1"] },
    "priority_score": { "type": "number", "minimum": 0, "maximum": 1 },
    "confidence": { "type": "number", "minimum": 0, "maximum": 1 },
    "title": { "type": "string", "maxLength": 140 },
    "explanation": { "type": "string" },
    "observed_facts": {
      "type": "array",
      "minItems": 1,
      "items": {
        "type": "object",
        "required": ["event_id", "fact"],
        "properties": {
          "event_id": { "type": "string", "format": "uuid" },
          "fact": { "type": "string", "minLength": 1 },
          "occurred_at": { "type": "string", "format": "date-time" }
        }
      }
    },
    "inferred_signals": {
      "type": "array",
      "minItems": 1,
      "items": {
        "type": "object",
        "required": ["hypothesis", "confidence"],
        "properties": {
          "hypothesis": { "type": "string", "minLength": 1 },
          "metric_name": { "type": "string" },
          "metric_value": {},
          "confidence": { "type": "number", "minimum": 0, "maximum": 1 }
        }
      }
    },
    "unknown_gaps": {
      "type": "array",
      "items": { "type": "string", "minLength": 1 }
    },
    "uncertainty_notes": { "type": ["string", "null"] },
    "is_holdout": { "type": "boolean", "default": false },
    "evidence_refs": {
      "type": "array",
      "minItems": 1,
      "items": {
        "type": "object",
        "required": ["event_id", "reason"],
        "properties": {
          "event_id": { "type": "string", "format": "uuid" },
          "reason": { "type": "string" },
          "metric_name": { "type": "string" },
          "metric_value": {}
        }
      }
    },
    "suggested_action": {
      "type": "object",
      "required": ["channel", "recipient", "draft_message"],
      "properties": {
        "channel": { "type": "string", "enum": ["whatsapp", "email", "internal_task"] },
        "recipient": { "type": "string" },
        "subject": { "type": ["string", "null"] },
        "draft_message": { "type": "string" }
      }
    }
  },
  "allOf": [
    {
      "if": { "properties": { "action_type": { "not": { "const": "stock_check" } } } },
      "then": { "properties": { "customer_id": { "type": "string", "format": "uuid" } } }
    }
  ]
}
```

### C. Action Approval Contract (`contracts/action_approval.schema.json`)
```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "ActionApproval",
  "type": "object",
  "required": ["recommendation_id", "reviewer_id", "decision"],
  "properties": {
    "recommendation_id": { "type": "string", "format": "uuid" },
    "reviewer_id": { "type": "string", "minLength": 1 },
    "decision": { "type": "string", "enum": ["APPROVED", "EDITED_AND_APPROVED", "REJECTED"] },
    "edited_action": {
      "type": ["object", "null"],
      "properties": {
        "channel": { "type": "string", "enum": ["whatsapp", "email", "internal_task"] },
        "recipient": { "type": "string" },
        "subject": { "type": ["string", "null"] },
        "draft_message": { "type": "string", "minLength": 1 }
      }
    },
    "rejection_reason": { "type": ["string", "null"], "maxLength": 500 }
  },
  "allOf": [
    {
      "if": { "properties": { "decision": { "const": "EDITED_AND_APPROVED" } } },
      "then": { "required": ["edited_action"], "properties": { "edited_action": { "type": "object" } } }
    },
    {
      "if": { "properties": { "decision": { "const": "REJECTED" } } },
      "then": { "required": ["rejection_reason"], "properties": { "rejection_reason": { "type": "string", "minLength": 3 } } }
    }
  ]
}
```

### D. 8-State Copilot Run Contract (`contracts/copilot_run.schema.json`)
```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "CopilotRun",
  "type": "object",
  "required": ["tenant_id", "initiated_by", "query_text", "state", "observed_facts", "inferred_signals", "unknown_gaps"],
  "properties": {
    "tenant_id": { "type": "string", "format": "uuid" },
    "customer_id": { "type": ["string", "null"], "format": "uuid" },
    "initiated_by": { "type": "string", "minLength": 1 },
    "query_text": { "type": "string", "minLength": 1 },
    "state": {
      "type": "string",
      "enum": [
        "IDLE",
        "INVESTIGATING",
        "CLARIFICATION_REQUIRED",
        "EVIDENCE_READY",
        "LOW_CONFIDENCE",
        "ACTION_PREPARED",
        "APPROVED",
        "FAILED"
      ]
    },
    "clarification_prompt": { "type": ["string", "null"] },
    "observed_facts": {
      "type": "array",
      "items": {
        "type": "object",
        "required": ["event_id", "fact"],
        "properties": {
          "event_id": { "type": "string", "format": "uuid" },
          "fact": { "type": "string" },
          "occurred_at": { "type": "string", "format": "date-time" }
        }
      }
    },
    "inferred_signals": {
      "type": "array",
      "items": {
        "type": "object",
        "required": ["hypothesis", "confidence"],
        "properties": {
          "hypothesis": { "type": "string" },
          "confidence": { "type": "number", "minimum": 0, "maximum": 1 }
        }
      }
    },
    "unknown_gaps": {
      "type": "array",
      "items": { "type": "string" }
    },
    "confidence": { "type": ["number", "null"], "minimum": 0, "maximum": 1 },
    "recommendation_id": { "type": ["string", "null"], "format": "uuid" },
    "error_detail": { "type": ["string", "null"] }
  },
  "allOf": [
    {
      "if": { "properties": { "state": { "const": "CLARIFICATION_REQUIRED" } } },
      "then": { "required": ["clarification_prompt"], "properties": { "clarification_prompt": { "type": "string", "minLength": 5 } } }
    },
    {
      "if": { "properties": { "state": { "const": "EVIDENCE_READY" } } },
      "then": { "properties": { "observed_facts": { "minItems": 1 } } }
    },
    {
      "if": { "properties": { "state": { "enum": ["ACTION_PREPARED", "APPROVED"] } } },
      "then": { "required": ["recommendation_id"], "properties": { "recommendation_id": { "type": "string", "format": "uuid" } } }
    },
    {
      "if": { "properties": { "state": { "const": "FAILED" } } },
      "then": { "required": ["error_detail"], "properties": { "error_detail": { "type": "string", "minLength": 3 } } }
    }
  ]
}
```

---

## 3. Layer 1 Python Starters (`apps/ml-worker/`)

### A. Dynamic Strategy Router (`apps/ml-worker/src/router/strategy_router.py`)
```python
from dataclasses import dataclass
from enum import Enum

class DecisionTier(str, Enum):
    RULES_AND_STATS = "rules_and_stats_v1"
    CLASSICAL_RECOMMENDER = "classical_item_sim_v1"
    LEARNED_RANKER = "lgbm_ranker_v1"

@dataclass
class TenantMaturityProfile:
    tenant_id: str
    total_customers: int
    total_orders: int
    labeled_outcomes_count: int
    has_unstructured_messages: bool

@dataclass
class DecisionRequest:
    tenant_id: str
    decision_type: str  # 'customer_followup' | 'cross_sell' | 'complaint_triage' | 'stock_check'
    risk_level: str     # 'low' | 'medium' | 'high'
    maturity: TenantMaturityProfile

class StrategyRouter:
    """
    Selects the best pre-validated strategy based on data maturity,
    decision type, and operational risk. Avoids training bespoke models
    for low-volume SMB tenants and protects Starter tier unit economics.
    """

    def select_tier(self, req: DecisionRequest) -> DecisionTier:
        # High-risk or deterministic operational triggers always use rules & stats
        if req.decision_type in ("complaint_triage", "stock_check") or req.risk_level == "high":
            return DecisionTier.RULES_AND_STATS

        # Learned ranking requires enough historical labeled outcomes to avoid overfitting
        if req.maturity.labeled_outcomes_count >= 500 and req.maturity.total_orders >= 2000:
            return DecisionTier.LEARNED_RANKER

        # Classical collaborative/item-similarity for cross-sell once order history is sufficient
        if req.decision_type == "cross_sell" and req.maturity.total_orders >= 200:
            return DecisionTier.CLASSICAL_RECOMMENDER

        # Default lean starting point for SMEs & cold-start tenants
        return DecisionTier.RULES_AND_STATS
```

### B. Exponential Temporal Decay Helper (`apps/ml-worker/src/memory/temporal_memory.py`)
```python
import math
from datetime import datetime, timezone

def compute_decayed_weight(
    base_weight: float,
    observed_at: datetime,
    half_life_days: float,
    reference_time: datetime | None = None,
) -> float:
    """
    Computes exponential temporal decay for Layer 1 three-tier memory items:
    weight(t) = base_weight * 0.5 ^ (age_days / half_life_days)
    """
    now = reference_time or datetime.now(timezone.utc)
    age_seconds = max(0.0, (now - observed_at).total_seconds())
    age_days = age_seconds / 86400.0
    return round(base_weight * math.exp(-math.log(2.0) * age_days / half_life_days), 4)
```

### C. PII Redactor & Anti-Profiling Guardrail (`apps/ml-worker/src/llm/pii_redactor.py`)
```python
import re

EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
PHONE_RE = re.compile(r"(?<!\w)(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{3,5}\)?[\s.-]?)?\d{3,5}[\s.-]?\d{4}(?!\w)")

BANNED_PROFILING_TERMS = (
    "anxious",
    "impatient",
    "neurotic",
    "impulsive",
    "emotional",
    "temperament",
    "personality type",
)

def redact_pii_for_llm(text: str, customer_name: str | None = None) -> str:
    """
    Redacts emails, phone numbers, and customer display names before sending
    operational text to external LLM APIs (India DPDP privacy boundary).
    """
    redacted = EMAIL_RE.sub("[EMAIL_REDACTED]", text)
    redacted = PHONE_RE.sub("[PHONE_REDACTED]", redacted)
    if customer_name and customer_name.strip():
        pattern = re.compile(re.escape(customer_name.strip()), re.IGNORECASE)
        redacted = pattern.sub("[CUSTOMER_1]", redacted)
    return redacted

def assert_no_speculative_profiling(text: str) -> None:
    """
    Raises ValueError if generated explanation or draft text contains
    speculative psychological or personality profiling terms.
    """
    lowered = text.lower()
    for term in BANNED_PROFILING_TERMS:
        if re.search(rf"\b{re.escape(term)}\b", lowered):
            raise ValueError(f"Speculative personality profiling term blocked: '{term}'")
```

---

## 4. Calm Navy & Light Precision Design Tokens (`apps/web/src/styles/tokens.css`)

```css
:root {
  /* Typography */
  --ci-font-sans: "Inter", "Geist", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  --ci-font-mono: "Geist Mono", "JetBrains Mono", ui-monospace, SFMono-Regular, monospace;

  /* Calm Navy & Light Precision Palette */
  --ci-bg-canvas: #f8fafc;
  --ci-bg-surface: #ffffff;
  --ci-bg-subtle: #f1f5f9;
  --ci-bg-navy: #0f172a;
  --ci-bg-navy-elevated: #1e293b;

  --ci-text-primary: #0f172a;
  --ci-text-secondary: #475569;
  --ci-text-muted: #64748b;
  --ci-text-on-navy: #f8fafc;

  --ci-border-subtle: #e2e8f0;
  --ci-border-strong: #cbd5e1;

  /* Brand & Semantic Status Tokens */
  --ci-accent-primary: #1d4ed8;
  --ci-accent-hover: #1e40af;

  /* Epistemic Separation Tokens (Observed vs Inferred vs Unknown) */
  --ci-observed-bg: #ecfdf5;
  --ci-observed-text: #065f46;
  --ci-inferred-bg: #eff6ff;
  --ci-inferred-text: #1e40af;
  --ci-unknown-bg: #fffbeb;
  --ci-unknown-text: #92400e;

  /* Risk & Approval States */
  --ci-danger-bg: #fef2f2;
  --ci-danger-text: #991b1b;

  /* Geometry & Elevation */
  --ci-radius-sm: 6px;
  --ci-radius-md: 10px;
  --ci-radius-lg: 14px;
  --ci-shadow-card: 0 1px 2px rgba(15, 23, 42, 0.05), 0 1px 3px rgba(15, 23, 42, 0.08);
}
```

---

## 5. Mandatory Test Scenarios for the Coding Agent

The coding agent must implement automated tests covering all **7 scenarios** before declaring MVP complete:

1. **Cross-Tenant Leakage Test (`rls_isolation.test.ts`):**
   - Seed Tenant A and Tenant B. Query as Tenant A via `app_user`; assert 0 rows from Tenant B across `tenants`, `customers`, `events`, `customer_memory_items`, `recommendations`, `copilot_runs`, `audit_logs`, and `pgvector` HNSW similarity queries (with `SET LOCAL hnsw.iterative_scan = strict_order`).
   - Attempt to query without setting `app.current_tenant_id`; assert 0 rows returned (fail-closed).
2. **Idempotent & Messy CSV Ingestion Test:**
   - Upload a CSV containing 10 valid rows, 2 duplicate rows, and 3 malformed rows (missing timestamp / invalid amount).
   - Assert 10 events inserted, 0 duplicates created on re-upload, and 3 rows logged in `ingestion_quarantine`.
3. **Cross-Channel Identity Linking Test:**
   - Ingest a Shopify order (`alice@example.com`, `+919876543210`) and a WhatsApp complaint (`+91 98765-43210`, no email).
   - Assert both events resolve to the exact same `customer_id` with `confidence = 1.0`, while an ambiguous name-only match is stored as `status = 'PROPOSED'`.
4. **Strategy Router Cold-Start vs. Mature Tenant & Temporal Decay Test:**
   - Verify cold-start tenant (`orders = 45, outcomes = 0`) routes to `rules_and_stats_v1`.
   - Verify mature tenant (`orders = 3000, outcomes = 650`) routes to `lgbm_ranker_v1`, while `complaint_triage` and `stock_check` still route deterministically to `rules_and_stats_v1`.
   - Verify `compute_decayed_weight` halves weight accurately at `age_days == half_life_days`.
5. **Human-in-the-Loop, Idempotent Dispatch & Holdout Attribution Test:**
   - Attempt to dispatch an action for a `PENDING_REVIEW` or `HOLDOUT_SUPPRESSED` recommendation -> must fail with `403`/`409`.
   - Approve a `PENDING_REVIEW` recommendation (validated against `action_approval.schema.json`) -> dispatch succeeds, logs to `audit_logs`, and creates an `action_outcomes` record.
   - Re-attempt dispatch for the same recommendation -> must be safely idempotent (no duplicate send).
   - Verify `HOLDOUT_CONTROL` records (`delivery_status = 'HOLDOUT_SKIPPED'`) are tracked separately from `INTERVENTION` outcomes.
6. **Epistemic Grounding, PII Redaction & 8-State Copilot Test:**
   - Verify generated recommendations and Copilot runs validate against `recommendation.schema.json` and `copilot_run.schema.json`, separating `observed_facts`, `inferred_signals`, and `unknown_gaps`.
   - Verify `redact_pii_for_llm` strips email/phone/name and `assert_no_speculative_profiling` rejects banned psychological labels.
   - Verify valid state transitions and schema invariants across `IDLE`, `INVESTIGATING`, `CLARIFICATION_REQUIRED`, `LOW_CONFIDENCE`, `EVIDENCE_READY`, `ACTION_PREPARED`, `APPROVED`, and `FAILED`.
7. **DPDP Consent, Cross-Table Erasure & Append-Only Audit Log Test (`dpdp_audit.test.ts`):**
   - Set a customer to `consent_status = 'REVOKED'`; assert recommendation generation and dispatch both refuse outreach.
   - Trigger customer erasure; assert PII fields are scrubbed across `customers`, `identity_links`, `events`, `recommendations`, and `action_outcomes`, `consent_status = 'ERASED'`, and an `audit_logs` record is appended.
   - Attempt `UPDATE` or `DELETE` on `audit_logs` as `app_user`; assert PostgreSQL denies the operation.