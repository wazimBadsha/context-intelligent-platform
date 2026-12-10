# AGENTS.md — Engineering Operating Manual

This file defines the repository layout, architectural boundaries, privacy/cost guardrails, and verification standards for `context-intelligence-platform`.

## 1. Repository Structure (Two-Layer Modular Monolith + ML Worker)

Create and maintain this exact repository structure:

```text
context-intelligence-platform/
├── AGENT_SYSTEM_PROMPT.md
├── AGENTS.md
├── IMPLEMENTATION_PLAN.md
├── TECHNICAL_SPECS_AND_STARTERS.md
├── docker-compose.yml              # PostgreSQL 16 + pgvector 0.8+, Redis, LocalStack/S3
├── .env.example
├── db/
│   ├── migrations/
│   │   ├── 001_initial_schema.sql
│   │   └── 002_rls_policies.sql
│   └── seeds/
│       └── synthetic_ecommerce_seed.py
├── contracts/
│   ├── canonical_event.schema.json
│   ├── recommendation.schema.json
│   ├── action_approval.schema.json
│   └── copilot_run.schema.json
├── apps/
│   ├── api/                        # TypeScript (Fastify/NestJS) Core API (Layer 1 & 2 Gateway)
│   │   ├── src/
│   │   │   ├── modules/
│   │   │   │   ├── ingestion/      # CSV/Excel mapping, validation, S3 archiving, quarantine
│   │   │   │   ├── identity/       # Cross-channel identity resolution with provenance
│   │   │   │   ├── context/        # Unified customer timeline, memory layers & pgvector search
│   │   │   │   ├── recommendations/# Next-best-action feed, Observed/Inferred/Unknown payload
│   │   │   │   ├── copilot/        # 8-state Copilot investigation lifecycle API
│   │   │   │   ├── approvals/      # Human-in-the-loop approval state machine
│   │   │   │   ├── actions/        # Idempotent Action Gateway (mocked MVP) & outcome tracking
│   │   │   │   └── governance/     # DPDP consent/erasure endpoints & append-only audit_logs
│   │   │   ├── middleware/
│   │   │   │   └── tenantContext.ts# Sets Postgres `app.current_tenant_id` per transaction
│   │   └── tests/
│   │       ├── rls_isolation.test.ts
│   │       └── dpdp_audit.test.ts
│   ├── ml-worker/                  # Python (pandas, scikit-learn, LightGBM) — Layer 1 Core
│   │   ├── src/
│   │   │   ├── memory/             # temporal_memory.py (session/recent/long_term + decay)
│   │   │   ├── features/           # Recency, frequency, interval drift, SLA breach, stock flags
│   │   │   ├── router/             # strategy_router.py (Dynamic Strategy Router)
│   │   │   ├── strategies/         # rules_v1.py, stats_v1.py, item_sim_v1.py, ranker_lgbm.py
│   │   │   └── llm/                # pii_redactor.py, Observed/Inferred/Unknown explainer & drafter
│   │   └── tests/
│   └── web/                        # Next.js, React, TypeScript — Layer 2 Copilot Workspace
│       └── src/
│           ├── styles/
│           │   └── tokens.css      # Calm navy & light precision `--ci-*` CSS design tokens
│           └── app/
│               ├── overview/       # Screen 1: Executive snapshot & pending approvals
│               ├── intelligence/   # Screen 2: Prioritized evidence-backed insight cards
│               ├── customers/      # Screen 3: Unified directory & cross-channel timelines
│               ├── context-explorer/# Screen 4: Linked events, provenance & temporal memory
│               ├── copilot/        # Screen 5: 8-state traceable investigation & draft workspace
│               └── connections/    # Screen 6: CSV/Excel onboarding + future connector cards
└── data/
    └── synthetic/                  # Multi-channel synthetic CSVs & JSON event fixtures
```

## 2. Hard Architectural Guardrails

### Multi-Tenant Isolation (Zero Tolerance)
- Every table containing business data MUST include `tenant_id UUID NOT NULL`.
- Database connections from the API and ML worker MUST use the non-superuser role (`app_user`) so PostgreSQL RLS cannot be bypassed.
- Every request transaction MUST execute `SET LOCAL app.current_tenant_id = '<tenant_uuid>';` before running queries.
- Vector similarity queries (`pgvector`) MUST filter by `tenant_id` and execute `SET LOCAL hnsw.iterative_scan = strict_order;` (pgvector 0.8+) verified by integration tests so high-selectivity tenant filters never return empty or leaked results.
- Background workers and LLM prompt builders MUST validate `tenant_id` ownership on every hydrated record before calling any model.

### Identity Resolution Integrity
- Never blindly merge two customers on fuzzy name matching alone.
- Deterministic keys (`normalized_email`, `normalized_phone_e164`, `external_customer_id`) may auto-link with `confidence = 1.0`.
- Probabilistic matches (e.g., same name + partial address) must be stored as `status = 'PROPOSED'` for human review—never silently merged.
- Preserve full provenance (`source_system`, `source_identifier`, `identifier_type`, `match_rule`, `confidence`) on every identity link so it can be inspected in the **Context Explorer** screen.

### Evidence Before Inference, LLM Boundaries & Ethical Guardrails
- Every recommendation and Copilot response MUST explicitly separate:
  1. `observed_facts`: Verified events citing exact `event_id`s and timestamps.
  2. `inferred_signals`: Computed patterns or hypotheses (e.g., purchase interval drift, SLA impact) with metrics and confidence scores.
  3. `unknown_gaps`: Explicit missing context or data limitations (e.g., "No WhatsApp opt-in status recorded", "Offline store orders not connected").
- **STRICT BAN on Speculative Personality Profiling:** Never generate psychological labels or emotional attributions (e.g., "anxious buyer", "price-sensitive personality", "frustrated temperament"). Describe only observable operational facts (e.g., "Opened delivery complaint 4 days ago with no reply"). Validate generated text with `assert_no_speculative_profiling()` in `pii_redactor.py`.
- **LLM Scope:** LLMs are ONLY used for:
  1. Unstructured text classification/extraction (e.g., detecting a delivery complaint or unanswered quote in a WhatsApp/email thread).
  2. Synthesizing plain-language explanations grounded strictly in `observed_facts`, `inferred_signals`, and `unknown_gaps`.
  3. Drafting suggested follow-up messages for human approval.
- LLMs must NEVER calculate business metrics, compute RFM/intervals, bypass the Policy Engine, or invent facts.

### SMB Unit Economics & Holdout Discipline
- Target Starter pricing is ₹2,999–₹4,999/month. To protect margins:
  - Deterministic SQL queries, operational rules, and statistical baselines MUST handle all event scanning, candidate generation, and routine scoring.
  - Never invoke an LLM per ingested CSV row or for `HOLDOUT_SUPPRESSED` control-group customers.
  - Apply strict per-tenant token caps, prompt caching/deduplication, and a deterministic template fallback when LLM keys are disabled or budgets are reached.
- Holdout control records (`is_holdout = true`) MUST be saved with `status = 'HOLDOUT_SUPPRESSED'`, excluded from the human approval queue, and logged into `action_outcomes` with `attribution_type = 'HOLDOUT_CONTROL'` and `delivery_status = 'HOLDOUT_SKIPPED'`.

### India DPDP Privacy & Governance Foundations
- **PII Redaction Boundary:** Before calling any external LLM API, strip or replace raw PII (`email`, `phone`, `address`, `full_name`) with opaque placeholders (e.g., `[CUSTOMER_1]`, `[PHONE_REDACTED]`). Re-hydrate contact fields only inside the tenant-isolated Action Gateway upon human approval.
- **Consent & Cross-Table Erasure:** Respect `customers.consent_status` (`GRANTED`, `REVOKED`, `ERASURE_REQUESTED`, `ERASED`). Never generate or dispatch outreach for any status other than `GRANTED`. When executing erasure, scrub PII across `customers` (`display_name`, `primary_email`, `primary_phone_e164`), hash/anonymize `identity_links.source_identifier`, redact PII fields in `events.payload`/`summary_text`, `recommendations.suggested_action`, and `action_outcomes.dispatched_payload`, set `consent_status = 'ERASED'` + `erased_at = NOW()`, and log to `audit_logs`.
- **Immutable Audit Trail:** Log all approval decisions, action dispatches, consent updates, and DPDP erasures into `audit_logs`. The `app_user` role has `SELECT, INSERT` only on `audit_logs` (no `UPDATE` or `DELETE`).

### Frontend Design System (`apps/web`)
- Build a calm navy and light precision UI using `Inter` / `Geist` typography and the CSS custom properties prefixed with `--ci-*` defined in `TECHNICAL_SPECS_AND_STARTERS.md` (`apps/web/src/styles/tokens.css`).
- Implement all 6 screens and explicitly render the 8 Copilot states (`IDLE`, `INVESTIGATING`, `CLARIFICATION_REQUIRED`, `EVIDENCE_READY`, `LOW_CONFIDENCE`, `ACTION_PREPARED`, `APPROVED`, `FAILED`) without hiding uncertainty behind chat prose.

## 3. Definition of Done (Per Feature)
- [ ] Code conforms to strict TypeScript (`strict: true`) or Python type hints (`mypy` / `pydantic`).
- [ ] Unit tests cover happy path and edge cases (nulls, duplicate events, malformed CSVs, revoked consent, holdout suppression).
- [ ] Integration test proves Tenant A cannot read, mutate, or semantically retrieve Tenant B's records across all tables and `pgvector`.
- [ ] All payloads validate against `contracts/*.schema.json` (including `observed_facts`, `inferred_signals`, `unknown_gaps`, and Copilot state invariants).
- [ ] Zero raw PII leaks in LLM prompt unit test fixtures; zero speculative personality labels in generated outputs.