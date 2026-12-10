# Context Intelligence Platform & Business Intelligence Copilot — Implementation Plan

## 1. Product Outcome, Principles & Two-Layer Architecture

We are building a standalone, time-aware **Context Intelligence Platform & Business Intelligence Copilot** that connects scattered customer and operational data, detects meaningful shifts across channels, and recommends evidence-backed next-best actions with mandatory human-in-the-loop control.

### Five Locked-In Design Principles
1. **Context before conversation:** Ground every insight and Copilot run in structured, cross-channel timelines rather than ad-hoc prompting.
2. **Evidence before inference:** Strictly separate **Observed** facts, **Inferred** signals, and **Unknown** gaps so business owners always see what is proven versus what is estimated.
3. **Decisions before dashboards:** Surface prioritized, actionable next steps with clear reasoning rather than passive charts.
4. **Human control before autonomy:** Require explicit human approval before executing external communications or operational actions.
5. **Reusable intelligence core:** Keep Layer 1 domain-independent so the same engine serves e-commerce first, then retail, agencies, SaaS, enterprise, and isolated personal mode.

### Two-Layer Architecture
- **Layer 1 — Context Intelligence Engine (Domain-Independent Core):** Multi-source event normalization, cross-source identity resolution with provenance, three-tier temporal memory (`session`, `recent`, `long_term` with exponential decay), feature generation, dynamic strategy router, and policy/evidence governance.
- **Layer 2 — Business Intelligence Copilot (First Commercial Product):** Standalone 6-screen web application tailored initially for SMB & mid-market e-commerce / D2C teams (Founders/Owners, CS/Sales Managers, Operations Managers) without a dedicated data science or CDP team.

### MVP Target Experience (First Wedge: SMB / Mid-Market E-Commerce & D2C)
> *"These 12 repeat customers have missed their usual purchase window or experienced late-delivery complaints on WhatsApp; here are the Observed events, Inferred risks, and Unknown data gaps, along with a drafted follow-up ready for your approval."*

### The 6-Stage Adaptive Decision Loop
```mermaid
flowchart TD
    A["Shopify / POS / CSV & Excel Upload"] --> E["Ingestion & Validation Layer"]
    B["WhatsApp / Instagram Exports"] --> E
    C["Gmail / Support Logs"] --> E

    E --> F["Event Normalization & Quarantine"]
    F --> G[("PostgreSQL + pgvector (RLS & Audit Logs)")]
    G --> H["Identity Resolution & 3-Tier Temporal Memory"]
    H --> I["Feature Generation"]
    I --> J["Dynamic Strategy Router"]
    J --> K["Policy, DPDP Consent & Evidence Engine"]
    K --> L["PII-Redacted LLM Synthesis (Observed/Inferred/Unknown)"]
    L --> M["6-Screen Business Intelligence Copilot UI"]
    M --> N["Human Approval State Machine"]
    N --> O["Idempotent Action Gateway (Mocked MVP)"]
    O --> P["Holdout-Aware Outcome Measurement"]
    P --> G
```

---

## 2. Stress-Test Validation Gates (4-Week Build Sequence)

Implementation is structured around **four mandatory validation gates** to ensure commercial viability, security, and trust before expanding scope.

### Phase 0: Environment & Repo Bootstrap (Days 1–2)
- Initialize monorepo structure per `AGENTS.md`.
- Configure `docker-compose.yml` using `pgvector/pgvector:pg16` (pgvector 0.8+ for HNSW iterative scans), Redis (local dev job queue/cache), and LocalStack or local volume storage for raw CSV uploads (S3-compatible interface).
- Provision the non-superuser `app_user` role and apply `001_initial_schema.sql` and `002_rls_policies.sql` (including `customer_memory_items`, `copilot_runs`, and append-only `audit_logs`).
- Wire lightweight OpenTelemetry structured logging/tracing middleware in `apps/api` and set up GitHub Actions CI for linting, strict type-checking, and automated tests.

### Phase 1: Data Integrity, Identity Resolution, DPDP Hooks & Tenant Isolation (Week 1)
**Goal:** Prove messy multi-channel inputs can be safely ingested, linked with provenance, governed for privacy, and strictly isolated.
1. **Strict Event Contracts & Messy CSV/Excel Ingestion:**
   - Implement JSON Schema validation (`canonical_event.schema.json`).
   - Build a CSV/Excel ingestion endpoint with column-mapping config, raw file archiving (S3-compatible storage), idempotency keys (`tenant_id + source_system + source_event_id`), and `ingestion_quarantine` logging for invalid rows.
2. **Cross-Channel Identity Resolution:**
   - Implement phone normalization (E.164) and email normalization.
   - Link storefront orders, WhatsApp chats, and emails to a single `canonical_customer_id` with full provenance and confidence (`1.0` for exact deterministic keys; `PROPOSED` for fuzzy/ambiguous conflicts—never silent dirty merges).
3. **RLS Tenant Isolation & DPDP Governance Audit:**
   - Implement `tenantContext` middleware (`SET LOCAL app.current_tenant_id`).
   - Implement customer consent lifecycle (`GRANTED` / `REVOKED` / `ERASURE_REQUESTED` / `ERASED`) and cross-table PII erasure workflow writing to append-only `audit_logs`.
   - Write automated tests verifying zero cross-tenant leakage across all tables, joins, and `pgvector` HNSW semantic searches (with `SET LOCAL hnsw.iterative_scan = strict_order`).

**Phase 1 Exit Criteria:**
- Re-uploading the same CSV twice creates zero duplicate events.
- Malformed rows are quarantined with row-level reasons while valid rows succeed.
- Cross-tenant integration test suite passes 100% (including fail-closed check when tenant context is unset).
- `app_user` can insert/read `audit_logs` but database rejects any `UPDATE`/`DELETE` on `audit_logs`.

### Phase 2: Temporal Memory, Strategy Router, Evidence Engine & 8-State Copilot (Week 2)
**Goal:** Prove Layer 1 computes accurate operational context, routes cost-effectively, and generates grounded, non-hallucinated recommendations.
1. **Synthetic Multi-Channel Dataset Generator:**
   - Generate realistic data for 2 tenants (~100 customers each) covering 6 scenarios (strictly synthetic—no unverified revenue claims):
     1. Lapsed high-value repeat buyer (missed usual interval).
     2. Unresolved delivery complaint on WhatsApp after late delivery / SLA breach.
     3. Unanswered service/bulk quote via email (>72h).
     4. Complementary product / cross-sell opportunity.
     5. Stock threshold / reorder alert (`inventory_updated` event -> `stock_check` action with `customer_id: null`).
     6. Normal active customer (control group — must NOT trigger spammy recommendations) + 1 customer with `consent_status = 'REVOKED'` (must be suppressed).
2. **Three-Tier Temporal Memory (`apps/ml-worker/src/memory/`):**
   - Materialize `customer_memory_items` across three tiers:
     - `session` (active interaction/investigation window, rapid decay).
     - `recent` (rolling 30-day operational context: recent orders, late deliveries, open chats).
     - `long_term` (durable customer baseline: historical purchase cadence, lifetime value, preferred categories).
   - Compute exponential temporal decay weights (`weight = base_weight * exp(-ln(2) * age_days / decay_half_life_days)`) so stale signals fade automatically.
3. **Feature Generation & Dynamic Strategy Router:**
   - Compute RFM, expected inter-purchase interval, interval drift ratio, delivery SLA breach flags, open complaint flags, unanswered quote age, and SKU stock thresholds.
   - Route based on data maturity, decision type, and operational risk (preserving SMB Starter unit economics by keeping heavy lifting in SQL/rules):
     - `rules_and_stats_v1`: Cold-start SMEs and deterministic/high-risk triggers (overdue quotes, delivery complaints, SLA breaches, stock thresholds, purchase interval drift > 1.5x).
     - `classical_item_sim_v1`: Item co-occurrence / cross-sell when order history >= 200.
     - `lgbm_ranker_v1`: Churn/win-back priority scoring when labeled outcomes >= 500 and orders >= 2000 (tracked in local MLflow).
4. **Policy, Epistemic Grounding & PII-Redacted LLM Layer:**
   - Enforce 7-day contact cooldown (`idx_recommendations_cooldown`), DPDP consent suppression (`consent_status = 'GRANTED'` required), and deterministic ~10% holdout assignment (`is_holdout = true`, `status = 'HOLDOUT_SUPPRESSED'`) on non-urgent follow-ups so holdout controls never hit the approval queue or incur LLM costs.
   - Construct structured `observed_facts`, `inferred_signals`, `unknown_gaps`, and `evidence_refs`.
   - Pass only PII-redacted context via `pii_redactor.py` to the LLM (with deterministic template fallback when no API key is configured) and enforce output guardrails banning speculative personality profiling.
5. **8-State Copilot Investigation Engine (`apps/api/src/modules/copilot/`):**
   - Persist investigations in `copilot_runs` with strict state transitions and contract invariants (`contracts/copilot_run.schema.json`):
     `IDLE` → `INVESTIGATING` → (`CLARIFICATION_REQUIRED` | `EVIDENCE_READY` | `LOW_CONFIDENCE` | `FAILED`) → `ACTION_PREPARED` → `APPROVED`.

**Phase 2 Exit Criteria:**
- Strategy Router selects the expected tier across cold-start vs. mature-data unit tests.
- Policy Engine suppresses cooldown duplicates, `REVOKED`/`ERASED` customers, and routes holdouts to `HOLDOUT_SUPPRESSED`.
- Every recommendation validates against `contracts/recommendation.schema.json` with non-empty `observed_facts`, `inferred_signals`, and `unknown_gaps`.
- Unit tests verify raw PII is stripped before LLM prompt construction, speculative profiling terms are blocked, and `copilot_runs` validates across all 8 states.

### Phase 3: Human Approval Loop, Action Gateway & Holdout-Aware Outcome Tracking (Week 3)
**Goal:** Close the adaptive decision loop with strict governance, idempotency, and honest lift attribution.
1. **Approval State Machine:**
   - Validate all review payloads against `contracts/action_approval.schema.json`.
   - States: `PENDING_REVIEW` → `APPROVED` / `EDITED_AND_APPROVED` / `REJECTED` / `EXPIRED` (plus `HOLDOUT_SUPPRESSED` bypassed from review).
   - Record reviewer ID, edited payload, rejection reason, and append an immutable `audit_logs` record.
2. **Idempotent Action Gateway (Mocked External Dispatch):**
   - Execute only `APPROVED` or `EDITED_AND_APPROVED` recommendations (and re-verify `consent_status = 'GRANTED'` at dispatch time).
   - Re-hydrate recipient contact details inside the tenant boundary, transition status to `EXECUTED`, and record into `action_outcomes` with unique idempotency protection (`tenant_id + recommendation_id` and `tenant_id + idempotency_key`).
3. **Holdout-Aware Outcome Measurement:**
   - Record `HOLDOUT_SUPPRESSED` recommendations into `action_outcomes` with `attribution_type = 'HOLDOUT_CONTROL'` and `delivery_status = 'HOLDOUT_SKIPPED'`.
   - Ingest simulated post-action events (reply, reorder within 14 days, no response, negative feedback) and compute separate conversion lift for `INTERVENTION` vs. `HOLDOUT_CONTROL`.

**Phase 3 Exit Criteria:**
- Attempting to execute an unapproved, expired, holdout-suppressed, or consent-revoked recommendation returns HTTP 403/409.
- Re-submitting execution for an already dispatched recommendation is safely idempotent (zero duplicate sends).
- Rejecting a recommendation records structured feedback, appends to `audit_logs`, and enforces cooldown suppression.
- Outcome attribution calculates separate conversion metrics for `INTERVENTION` vs. `HOLDOUT_CONTROL`.

### Phase 4: 6-Screen Business Intelligence Copilot UI & End-to-End Demo (Week 4)
**Goal:** Deliver a calm navy & light precision web workspace (`Inter`/`Geist` typography, `--ci-*` design tokens) exposing zero ML jargon.

Implement all **Six Core Application Screens**:
1. **Overview (`/overview`):** Executive snapshot of key operational shifts, active retention/SLA risks, pending human approvals count, and holdout-adjusted outcome summary.
2. **Intelligence (`/intelligence`):** Prioritized feed of evidence-backed insight cards displaying plain-language "Why now?", visually separated **Observed / Inferred / Unknown** badges, confidence indicator, editable follow-up draft, and one-click Approve / Edit / Dismiss controls.
3. **Customers (`/customers`):** Unified customer directory with consent badges and individual cross-channel behavioral timelines (orders + WhatsApp + email stitched together).
4. **Context Explorer (`/context-explorer`):** Deep inspection view of linked canonical events, identity resolution provenance (`match_rule`, `confidence`, `PROPOSED` review queue), and three-tier temporal memory (`session`, `recent`, `long_term` with decay weights).
5. **Copilot (`/copilot`):** Interactive investigation and action-preparation workspace visibly rendering all **8 Copilot lifecycle states** (`Idle`, `Investigating`, `Clarification required`, `Evidence ready`, `Low confidence`, `Action prepared`, `Approved`, `Failed`) with clickable event citations.
6. **Connections (`/connections`):** Zero-IT-friction CSV/Excel uploader with column mapping, validation summary, and quarantine inspector, plus "Coming Next" connector status cards for Shopify, WhatsApp Business, and Google Workspace.

---

## 3. Future Roadmap (Post-MVP — Do NOT Build Yet)
- **Step 2 — Generalize & Live Connectors:** Live OAuth connectors (Shopify, WhatsApp Business API, Google Workspace) and vertical templates for retail stores, service agencies, and SaaS teams.
- **Step 3 — Enterprise Hardening:** Kafka/Redpanda event bus, analytical warehouse, Feast feature store, two-tower retrieval, RBAC/SSO, regional data planes, and formal DPDP legal audit.
- **Step 4 — Isolated Personal Mode:** Private workspace connecting individual notes, tasks, and calendar commitments on top of Layer 1.