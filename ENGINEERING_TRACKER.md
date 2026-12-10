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
| 0 | Repo scaffold, PostgreSQL 16 + pgvector 0.8+, Redis, LocalStack S3/SQS, CI, base migrations | **COMPLETE — RUNTIME VALIDATED** | Live PostgreSQL 16.16 + pgvector 1.0.0; migrations 001–003; non-superuser `app_user`; S3 upload archive; Compose configuration; CI run #14 green |
| 1 | Contracts, messy CSV ingestion/quarantine, identity resolution, DPDP consent/erasure, tenant isolation | **COMPLETE — VALIDATION GATE PASSED** | Six live integration tests passed: forced RLS, HNSW vector isolation, fail-closed context, CSV/XLSX idempotency/quarantine, identity provenance, DPDP audit/erasure, and JWT tenant-claim enforcement |
| 2 | Three-tier temporal memory, feature generation, strategy routing, evidence/policy engine, PII-safe LLM, 8-state Copilot | **COMPLETE — CI VERIFIED** | CI #56 green: 36/36 Python tests, 7/7 TypeScript integration tests, MyPy clean (18 files), strict TypeScript pass, and all three Draft 2020-12 contract schemas valid against live PostgreSQL 16.16 + pgvector 1.0.0 as `app_user` |
| 3 | Approval state machine, idempotent Action Gateway, holdout-aware outcome measurement | NOT STARTED | Unauthorized/expired/revoked/holdout dispatch rejection, approved idempotent dispatch, attribution tests |
| 4 | Six-screen Next.js workspace and synthetic multi-channel e-commerce demo | NOT STARTED | E2E coverage for Overview, Intelligence, Customers, Context Explorer, Copilot, Connections |

## Phase 0 + Phase 1 implementation files

| File | Purpose | Current verification |
|---|---|---|
| `docker-compose.yml` | PostgreSQL + pgvector, Redis 7, LocalStack S3/SQS | Compose configuration validated in CI; live PostgreSQL and LocalStack S3 exercised by the CI job; Redis remains available in the local stack but is not required by Phase 1 tests |
| `.env.example` | Local configuration placeholders, including separate DB credentials and `JWT_SECRET` | Present; JWT secret requirement documented |
| `.gitignore` | Local build/runtime exclusions | Present |
| `db/init/00-create-app-user.sh` | Create non-superuser app role | CI role bootstrap passed; API/test clients assert `current_user = app_user` and `rolsuper = false` |
| `db/migrations/001_initial_schema.sql` | Base tenant, customer, event, memory, recommendation and audit schema | Applied successfully to live PostgreSQL 16.16 in CI |
| `db/migrations/002_rls_policies.sql` | Forced RLS policies and app role grants | Applied successfully; live cross-tenant and unset-context tests passed as `app_user` |
| `db/migrations/003_phase1_governance.sql` | `dispatched_payload`, quarantine row fingerprint/idempotency, append-only audit enforcement | Applied successfully to live PostgreSQL; UPDATE/DELETE rejected for `app_user` |
| `.github/workflows/context-intelligence-ci.yml` | Live PostgreSQL 16 + pgvector and LocalStack S3 CI; migration, typecheck and integration gates | [Run #14](https://github.com/wazimBadsha/context-intelligent-platform/actions/runs/48470444778): SUCCESS |
| `contracts/canonical_event.schema.json` | Canonical event JSON Schema contract | AJV 2020 validation exercised by real ingestion suite |
| `apps/api/src/modules/ingestion/` | CSV/XLSX parsing, configured column mapping, S3-compatible raw archive, idempotent event inserts, row-level quarantine | Real CSV and XLSX tests passed; 10 accepted, 2 duplicates, 3 quarantined; exact file re-upload produced no new events/quarantine rows |
| `apps/api/src/modules/identity/` | Email/phone normalization and deterministic identity linking with provenance | Shopify + WhatsApp exact phone match passed; name-only candidate remains separate and `PROPOSED` |
| `apps/api/src/modules/governance/` | Consent lifecycle, PII erasure and audit logging | `GRANTED`, `REVOKED`, `ERASURE_REQUESTED`, `ERASED`, cross-table redaction and audit immutability test passed |
| `apps/api/src/middleware/tenantContext.ts` | Tenant-scoped transaction context sourced from verified JWT claims | Unsigned access rejected; caller-controlled tenant header switching rejected; `SET LOCAL` RLS tests passed |

## Phase 2 implementation files

| File | Purpose | Current verification |
|---|---|---|
| `db/migrations/004_phase2_intelligence.sql` | Phase 2 temporal-memory, feature and intelligence persistence schema | Applied successfully to live PostgreSQL 16.16 in CI as part of migrations 001–004 |
| `contracts/recommendation.schema.json` and `contracts/copilot_run.schema.json` | Recommendation and Copilot contracts using JSON Schema Draft 2020-12 | JSON parsed and schemas compiled by AJV; all three `contracts/*.schema.json` files also passed Python `Draft202012Validator.check_schema` |
| `apps/ml-worker/src/features/`, `memory/`, `router/`, `strategies/`, `llm/`, and `worker.py` | Feature generation, temporal decay, tenant-aware strategy selection, policy/holdout controls, evidence context, PII redaction and safe LLM fallback | `mypy src` passed for 18 source files; Python integration and unit suite passed 36/36 |
| `apps/api/src/modules/copilot/` | Tenant-owned Copilot run lifecycle, transition invariants and contract validation | Live PostgreSQL API integration suite passed 7/7; lifecycle test exercises all eight states and tenant/evidence invariants |
| `apps/api/tests/copilot_lifecycle.test.ts` | Copilot state-machine integration coverage | Passed in CI against live PostgreSQL 16 + pgvector |
| `apps/ml-worker/tests/` | Phase 2 integration, privacy, strategy-router and temporal-memory coverage | 36 tests passed, 0 failed |

## Mandatory acceptance scenarios

1. **Tenant isolation:** Tenant A cannot read Tenant B across tenant-owned tables and HNSW cosine-similarity results. Unset tenant context fails closed. API tenant scope is sourced from a verified HS256 JWT claim; unsigned requests and attempts to override the claim with `x-tenant-id` are rejected. Tests run as `app_user`, not a superuser or table owner. Worker/LLM prompt-context isolation is verified by the Phase 2 worker integration test `test_worker_temporal_memory_recommendations_and_prompt_context_are_tenant_isolated`.
2. **Messy CSV:** 10 valid rows ingest, 2 duplicates remain idempotent, 3 malformed rows enter `ingestion_quarantine` with actionable row-level errors.
3. **Identity resolution:** normalized exact email/phone identifiers link deterministically; ambiguous name-only matches remain `PROPOSED`.
4. **Strategy and temporal decay:** cold-start and mature tenants route per plan; high-risk and deterministic triggers remain on rules; LightGBM requires both maturity thresholds; temporal weight halves at the configured half-life. These routing and decay cases passed in Phase 2 CI.
5. **Holdouts and dispatch boundary:** Phase 2 verifies deterministic holdout assignment, persistent holdout suppression and no LLM drafting for holdouts. Dispatch rejection/idempotency remains a Phase 3 gate and is not started in this review.
6. **Evidence, privacy and Copilot:** exact event IDs are present in evidence; observed/inferred/unknown remain separate; PII redaction and anti-profiling tests pass; all eight Copilot states and transitions are tested.
7. **DPDP and audit:** revoked consent blocks outreach; erasure scrubs dependent PII and appends audit; application role cannot UPDATE or DELETE audit rows.

## Phase 0 runtime and Phase 1 validation evidence

- CI run [#14](https://github.com/wazimBadsha/context-intelligent-platform/actions/runs/48470444778): **SUCCESS** on commit `6bb7182c3faf5da66955b6889a4bed947405975e`.
- Database service: PostgreSQL **16.16** with pgvector **1.0.0** (satisfies the 0.8+ requirement).
- Migration commands passed against the live service: `psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f db/migrations/001_initial_schema.sql`, then the same command for `002_rls_policies.sql` and `003_phase1_governance.sql`.
- `app_user` was created as a non-superuser. API/test clients use only `APP_DATABASE_URL`; role assertions and the six live tests verify `current_user = app_user` and `rolsuper = false`. Administrative credentials are step-scoped in CI solely for role provisioning, migration application, and static tenant-fixture seeding.
- `npm run typecheck`: **PASS**. `npm test`: **PASS — 6 tests, 6 passed, 0 failed**.
- Covered tests: DPDP consent/erasure + immutable audit; cross-channel identity; messy CSV ingestion + re-upload idempotency + raw S3 archive; XLSX parsing; RLS + pgvector HNSW + unset-context fail-closed; verified JWT tenant context and forged-header rejection.
- Docker Compose configuration validation passed. Redis 7 remains part of the local Compose stack but is not started in CI because none of the Phase 0/1 acceptance tests depend on it.
- Runtime configuration: deployments must provision `JWT_SECRET` (at least 32 random bytes); `JWT_ISSUER` and `JWT_AUDIENCE` can further restrict accepted tokens. The API deliberately ignores `x-tenant-id` and `x-actor-id` as authority sources.

## Phase 2 runtime and integration evidence

- Latest verified green CI run [#56](https://github.com/wazimBadsha/context-intelligent-platform/actions/runs/48490566542): **SUCCESS** on commit `9f1dc14f8b1b557270378f333a3f9a79c44b97d0`.
- Database service: PostgreSQL **16.16** with pgvector **1.0.0**. The job verified `app_user | f` (`rolsuper = false`) and ran Phase 0, Phase 1 and Phase 2 migrations 001–004 against the live service.
- Early AJV gate parsed and compiled all 3 `contracts/*.schema.json` files; the independent Python Draft 2020-12 validator also checked all 3 schemas successfully.
- Strict TypeScript: **PASS**. `npm test`: **7 tests, 7 passed, 0 failed**.
- `mypy src`: **PASS — 18 source files, no issues**.
- `pytest -v`: **36 passed, 0 failed** (3 third-party deprecation warnings; no test failures).
- The Python suite includes 8 live Phase 2 integration tests covering the two-tenant synthetic fixture, feature flags, consent/cooldown/stock policy, revoked customers, deterministic holdouts and suppression, tenant-isolated temporal memory and prompt context, and tenant-isolated LLM fallback/cache budgets.
- The 36 Python tests also include PII redaction and anti-profiling, strategy routing/maturity thresholds, and temporal-decay boundary tests. Additional regression cases cover formatted Indian mobile numbers.
- Synthetic test data was generated for two isolated ecommerce tenants (100 customers per tenant) by the CI seed script while connected as `app_user`.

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

Phase 0 Runtime Validation, Phase 1 Governance, and Phase 2 Intelligence/Copilot are complete for the validated scope. **Do not start Phase 3 in this iteration.** Phase 3 remains NOT STARTED and still requires the approval state machine, idempotent Action Gateway, dispatch safety and holdout-aware outcome measurement. Open the Phase 2 review PR using the verified CI #55 evidence; keep it open for review and do not merge it.
