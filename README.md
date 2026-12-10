# Context Intelligence Platform

A two-layer, evidence-led Context Intelligence Platform and Business Intelligence Copilot for SMB and mid-market ecommerce / D2C operations.

The platform turns scattered customer and operational events into a tenant-scoped view of what changed, why it matters, what is supported by evidence, what is only a signal, and what remains unknown. People stay in control: external actions require an explicit approval record and the MVP action gateway records a mocked dispatch only.

> **Synthetic demo:** the included workspace is populated with generated ecommerce, order, WhatsApp, email and service events. It is not connected to a live merchant account. All displayed customers, activity, action outcomes and attributed values are synthetic examples and must not be represented as real business results.

## Product vision

The first product wedge is a six-screen business workspace for customer retention and service operations:

- **Overview** — operational shifts, pending reviews and holdout-aware outcome measurement.
- **Intelligence** — evidence-backed suggestions with Observed Facts, Inferred Signals and Unknown Gaps, confidence and human approval.
- **Customers** — a unified profile, source timeline and DPDP consent controls.
- **Context Explorer** — event provenance, identity-review queue and time-decayed memory.
- **Copilot** — a traceable investigation lifecycle with eight explicit states.
- **Connections** — CSV/XLSX ingestion, row-level quarantine and future connector status.

## Two-layer architecture

| Layer | Responsibility | Main components |
|---|---|---|
| **Layer 1 — Context Intelligence Engine** | Normalize multi-source events; resolve identity with provenance; maintain session/recent/long-term temporal memory; calculate operational features; route deterministic and statistical strategies; enforce privacy, consent, evidence and holdout policy. | PostgreSQL 16 + pgvector, TypeScript API, Python worker, contracts, RLS and append-only audit. |
| **Layer 2 — Business Intelligence Copilot** | Give owners and operators a calm, plain-language workspace to inspect context, investigate a question, review a suggestion and explicitly approve a mocked action. | Next.js App Router, React, TypeScript, server-only demo session and API BFF. |

The API is a modular monolith. The Python worker performs deterministic feature generation, temporal memory materialization and recommendation generation. The LLM boundary is limited to PII-redacted extraction, evidence-grounded explanation and draft writing; it does not calculate metrics or override policy.

## 2-minute local quickstart

**Prerequisites:** Docker with Compose, Node.js 22+, npm and Python 3.11+.

```bash
git clone https://github.com/wazimBadSha/context-intelligent-platform.git
cd context-intelligent-platform
npm run demo
```

The bootstrap script creates `.env` with fresh local secrets when needed, starts PostgreSQL + pgvector, Redis and LocalStack, applies migrations 001–006, provisions two synthetic tenants, seeds their multi-channel events, runs the Python intelligence worker, and starts the API and web workspace.

Open:

- Workspace: http://localhost:3001/overview
- API health: http://localhost:3000/healthz

Use the workspace selector to switch between Tenant A and Tenant B. The two tenants are seeded independently; the web session changes the signed tenant claim, and the API re-applies tenant scope inside every database transaction.

To stop the API and web processes, use the PIDs recorded under `.local/`, then stop infrastructure:

```bash
kill "$(cat .local/web.pid)" "$(cat .local/api.pid)"
docker compose down
```

`docker compose down -v` also deletes the local database, Redis and LocalStack volumes.

### Local configuration

The bootstrap generates local secrets in `.env`; never commit that file. To change the demo tenants, set `DEMO_TENANT_A_ID` and `DEMO_TENANT_B_ID` to distinct UUIDs before running the bootstrap. The local demo is explicitly gated by `DEMO_MODE=true`.

## Tenant isolation and authorization

- API routes require a signed HS256 JWT. Tenant identity and actor identity come only from verified claims, not caller-controlled tenant headers or request payloads.
- Each request runs its queries through `withTenantTransaction`, which executes `SET LOCAL app.current_tenant_id` inside the transaction.
- PostgreSQL RLS is forced on tenant-owned tables. API and worker access is through the non-superuser `app_user` database role; the API asserts this role at startup.
- The Next.js BFF reads an HttpOnly demo-session cookie and forwards its JWT server-side. `JWT_SECRET` is never placed in a `NEXT_PUBLIC_*` variable or browser bundle.
- The two demo tenants can be switched only through the server-side demo session route while `DEMO_MODE=true`. A tenant switch issues a new tenant-scoped JWT; it does not let the browser select an arbitrary tenant UUID.

## DPDP and action governance

- Consent is visible as `GRANTED`, `REVOKED`, `ERASURE_REQUESTED` or `ERASED`. Outreach is blocked unless consent is `GRANTED`.
- Erasure scrubs direct PII and related copies across customers, identity provenance, event payloads, recommendations and dispatched action records; an immutable audit record remains.
- Fuzzy identity candidates remain `PROPOSED` until reviewed. Confirming provenance does not silently merge customer records.
- Recommendation decisions are contract-validated and bound to the authenticated reviewer.
- Dispatch requires an explicit approval, re-checks consent inside the tenant transaction, hydrates contact details only within the Action Gateway, and requires an idempotency key. The MVP gateway writes `MOCK_SENT`; it does not send WhatsApp or email.
- Holdout controls never enter the approval queue or dispatch path. Intervention and holdout cohorts are measured separately over a 14-day window. Pending records are not counted as measured conversions.

## Development and validation

Root API checks:

```bash
npm install
npm run check
```

Web checks:

```bash
cd apps/web
npm install
npm run typecheck
npm run lint
npm test
npm run build
```

Full-stack browser test (requires the CI/local stack and both servers running):

```bash
cd apps/web
npx playwright install chromium
npm run e2e
```

Python worker checks:

```bash
cd apps/ml-worker
python -m pip install -r requirements.txt
mypy src
pytest -v
```

The GitHub Actions workflow runs the Phase 0–3 regression suite plus the web checks and a live PostgreSQL 16 + pgvector / non-superuser API + web E2E path. Use `AGENTS.md`, `IMPLEMENTATION_PLAN.md` and `TECHNICAL_SPECS_AND_STARTERS.md` as the engineering source of truth.

## Repository layout

- `apps/api` — Fastify API, tenant context and product modules.
- `apps/ml-worker` — Python feature, memory and recommendation pipeline.
- `apps/web` — Next.js App Router workspace.
- `contracts` — JSON Schema Draft 2020-12 contracts.
- `db/migrations` — additive database schema and security policies.
- `db/seeds` — generated ecommerce demo dataset.
- `scripts` — local bootstrap and deterministic Phase 4 E2E fixtures.
