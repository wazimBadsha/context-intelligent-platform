# Engineering Execution Tracker

**Project:** Context Intelligence Platform & Business Intelligence Copilot  
**Canonical repository:** https://github.com/wazimBadsha/context-intelligent-platform  
**Default branch:** `main`  
**Updated:** 2026-12-10

## Repository boundary

This repository is the only authorized home for Context Intelligence Platform engineering. Do not place project files, workflows, branches, or future implementation work in `airtag-network-architecture-lab`. That repository is the separate Beacon Lab application.

## Source-of-truth documents

The four authoritative handoff documents are committed at the repository root:

- `AGENT_SYSTEM_PROMPT.md`
- `AGENTS.md`
- `IMPLEMENTATION_PLAN.md`
- `TECHNICAL_SPECS_AND_STARTERS.md`

Read `AGENTS.md`, `IMPLEMENTATION_PLAN.md`, and `TECHNICAL_SPECS_AND_STARTERS.md` completely before writing implementation code. Keep changes aligned with the handoff; do not substitute summaries or silently change its requirements.

## Locked engineering principles

1. Context before conversation.
2. Evidence before inference: keep `observed_facts`, `inferred_signals`, and `unknown_gaps` separate and cite exact event IDs.
3. Decisions before dashboards.
4. Human control before autonomy: no external dispatch without an explicit approval record.
5. Reusable, domain-independent Context Intelligence Engine.

Additional mandatory controls: forced PostgreSQL RLS using non-superuser `app_user`; application-layer tenant authorization; row-level ingestion quarantine; consent lifecycle including `GRANTED`, `REVOKED`, `ERASURE_REQUESTED`, `ERASED`; PII redaction before external LLM requests; append-only audit; strict holdout suppression (`HOLDOUT_SUPPRESSED`, no approval queue, no LLM drafting); no psychological/personality profiling.

## Phase gates

| Phase | Scope | Status | Required exit evidence |
|---|---|---|---|
| 0 | Repo scaffold, PostgreSQL 16 + pgvector 0.8+, Redis, LocalStack S3/SQS, CI, base migrations | **IN PROGRESS** | Docker Compose runtime, migration success, actual `app_user` forced-RLS verification, CI green |
| 1 | Contracts, messy CSV ingestion/quarantine, identity resolution, DPDP consent/erasure, tenant isolation | BLOCKED | Contract tests, row-level quarantine, identity provenance, cross-tenant API/worker/vector tests, DPDP/audit tests |
| 2 | Three-tier temporal memory, feature generation, strategy routing, evidence/policy engine, PII-safe LLM, 8-state Copilot | NOT STARTED | Decay/router/evidence/privacy tests and all Copilot lifecycle-state tests |
| 3 | Approval state machine, idempotent Action Gateway, holdout-aware outcome measurement | NOT STARTED | Unauthorized/expired/revoked/holdout dispatch rejection, approved idempotent dispatch, attribution tests |
| 4 | Six-screen Next.js workspace and synthetic multi-channel e-commerce demo | NOT STARTED | E2E coverage for Overview, Intelligence, Customers, Context Explorer, Copilot, Connections |

## Phase 0 migrated files

| File | Purpose | Current verification |
|---|---|---|
| `docker-compose.yml` | PostgreSQL + pgvector, Redis, LocalStack S3/SQS | Static Compose configuration validated; container runtime still pending |
| `.env.example` | Local configuration placeholders | Present |
| `.gitignore` | Local build/runtime exclusions | Present |
| `db/init/00-create-app-user.sh` | Create non-superuser app role | Present; runtime role verification pending |
| `db/migrations/001_initial_schema.sql` | Base tenant, customer, event, memory, recommendation and audit schema | Static presence verified; apply/runtime pending |
| `db/migrations/002_rls_policies.sql` | Forced RLS policies and app role grants | Static `FORCE ROW LEVEL SECURITY` check passed; runtime isolation pending |
| `.github/workflows/context-intelligence-ci.yml` | Root-layout Phase 0 static bootstrap CI | CI passed on PR and post-merge main |

## Mandatory acceptance scenarios

1. **Tenant isolation:** Tenant A cannot read Tenant B across every tenant-owned table, endpoint, worker, pgvector search and LLM prompt context. Unset tenant context fails closed. Tests run as `app_user`, not a superuser or table owner.
2. **Messy CSV:** 10 valid rows ingest, 2 duplicates remain idempotent, 3 malformed rows enter `ingestion_quarantine` with actionable row-level errors.
3. **Identity resolution:** normalized exact email/phone identifiers link deterministically; ambiguous name-only matches remain `PROPOSED`.
4. **Strategy and temporal decay:** cold-start and mature tenants route per plan; high-risk work remains deterministic; temporal weight halves at the configured half-life.
5. **Approvals and holdouts:** pending, holdout, expired and revoked-consent dispatches fail; approved dispatch is idempotent; holdout outcomes remain separate and never enter drafting/approval.
6. **Evidence, privacy and Copilot:** exact event IDs are present in evidence; observed/inferred/unknown remain separate; PII redaction and anti-profiling tests pass; all eight Copilot states and transitions are tested.
7. **DPDP and audit:** revoked consent blocks outreach; erasure scrubs dependent PII and appends audit; application role cannot UPDATE or DELETE audit rows.

## Migration and CI evidence

- 2026-12-10: Migration PR [#1](https://github.com/wazimBadsha/context-intelligent-platform/pull/1) merged into `main`.
- Merge commit: `4fd8040f30af3eb97c26695e3f73adbef9fe512c`.
- PR validation run [48464756074](https://github.com/wazimBadsha/context-intelligent-platform/actions/runs/48464756074): **SUCCESS**.
- Post-merge main run [48465242525](https://github.com/wazimBadsha/context-intelligent-platform/actions/runs/48465242525): **SUCCESS**.
- Handoff docs committed to root on `main`; individual document commits:
  - `AGENT_SYSTEM_PROMPT.md`: `2541ebe941cb390fe07a301b3c723ba0df9a2964`
  - `AGENTS.md`: `fbc0d3eef9371801d09871e73d05b21403c2cb39`
  - `IMPLEMENTATION_PLAN.md`: `92182ce1750019159ccb2f31e7a96eb30783cef6`
  - `TECHNICAL_SPECS_AND_STARTERS.md`: `c5a0f1ffc2e7c27de657307ac244a0e75c593194`

## Separate Beacon Lab repository cleanup

The misplaced project files and temporary workflow were removed from `airtag-network-architecture-lab/main`; the original Beacon Lab CI workflow was restored. Draft PR #4 had already been merged/closed, so it cannot be reopened for closure. The temporary branch `feat/context-intelligence-platform-mvp` was still listed at the last verification and requires deletion. The available GitHub integration in this session exposes no branch-delete operation; do not attempt force updates or rewrite the branch to simulate deletion.

## Next action

Complete Phase 0 runtime validation in this repository only. Before each phase, record exact files to create/modify, implement tests, run the tests and document the evidence before advancing.
