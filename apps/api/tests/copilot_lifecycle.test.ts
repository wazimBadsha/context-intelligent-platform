import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { buildApp } from "../src/app";
import { withTenantTransaction } from "../src/middleware/tenantContext";
import { createTestContext, createTestTenantToken } from "./helpers";

const contextPromise = createTestContext();
after(async () => (await contextPromise).cleanup());

test("Copilot validates the eight-state lifecycle, allOf invariants, tenant ownership and append-only create audit", async () => {
  const context = await contextPromise;
  const tenantA = await context.createTenant("RLS Tenant A");
  const tenantB = await context.createTenant("RLS Tenant B");
  const app = await buildApp({ pool: context.appPool, storage: context.storage });
  const headersA = { authorization: "Bearer " + createTestTenantToken(tenantA, "copilot-actor") };
  const headersB = { authorization: "Bearer " + createTestTenantToken(tenantB, "other-tenant") };

  try {
    const created = await app.inject({
      method: "POST", url: "/copilot/runs", headers: headersA,
      payload: { query_text: "Investigate the synthetic order context" }
    });
    assert.equal(created.statusCode, 201, created.body);
    const runId = created.json<{ id: string }>().id;
    assert.ok(runId);

    const wrongTenant = await app.inject({ method: "GET", url: "/copilot/runs/" + runId, headers: headersB });
    assert.equal(wrongTenant.statusCode, 404);

    const invalidStart = await app.inject({
      method: "POST", url: "/copilot/runs/" + runId + "/advance", headers: headersA,
      payload: { state: "EVIDENCE_READY", observed_facts: [] }
    });
    assert.equal(invalidStart.statusCode, 409, invalidStart.body);

    const investigating = await app.inject({
      method: "POST", url: "/copilot/runs/" + runId + "/advance", headers: headersA,
      payload: { state: "INVESTIGATING" }
    });
    assert.equal(investigating.statusCode, 200, investigating.body);

    const missingClarification = await app.inject({
      method: "POST", url: "/copilot/runs/" + runId + "/advance", headers: headersA,
      payload: { state: "CLARIFICATION_REQUIRED" }
    });
    assert.equal(missingClarification.statusCode, 400);
    const clarification = await app.inject({
      method: "POST", url: "/copilot/runs/" + runId + "/advance", headers: headersA,
      payload: { state: "CLARIFICATION_REQUIRED", clarification_prompt: "Which order date should be reviewed?" }
    });
    assert.equal(clarification.statusCode, 200, clarification.body);

    const resumed = await app.inject({
      method: "POST", url: "/copilot/runs/" + runId + "/clarify", headers: headersA,
      payload: { query_text: "Review the latest order date and delivery events" }
    });
    assert.equal(resumed.statusCode, 200, resumed.body);

    const tenantAEventId = randomUUID();
    const tenantBEventId = randomUUID();
    const eventOccurredAt = new Date();
    await withTenantTransaction(context.appPool, tenantA, async (client) => {
      await client.query(
        "INSERT INTO events (id, tenant_id, customer_id, source_system, source_event_id, event_type, occurred_at, payload, summary_text) " +
        "VALUES ($1, $2, NULL, 'copilot-test', $3, 'order_placed', $4, '{}'::jsonb, 'Tenant A evidence event')",
        [tenantAEventId, tenantA, tenantAEventId, eventOccurredAt]
      );
    });
    await withTenantTransaction(context.appPool, tenantB, async (client) => {
      await client.query(
        "INSERT INTO events (id, tenant_id, customer_id, source_system, source_event_id, event_type, occurred_at, payload, summary_text) " +
        "VALUES ($1, $2, NULL, 'copilot-test', $3, 'order_placed', $4, '{}'::jsonb, 'Tenant B evidence event')",
        [tenantBEventId, tenantB, tenantBEventId, eventOccurredAt]
      );
    });

    const foreignEvidence = await app.inject({
      method: "POST", url: "/copilot/runs/" + runId + "/advance", headers: headersA,
      payload: {
        state: "EVIDENCE_READY",
        observed_facts: [{ event_id: tenantBEventId, fact: "Foreign tenant event", occurred_at: eventOccurredAt.toISOString() }]
      }
    });
    assert.equal(foreignEvidence.statusCode, 404);

    const missingEvidence = await app.inject({
      method: "POST", url: "/copilot/runs/" + runId + "/advance", headers: headersA,
      payload: { state: "EVIDENCE_READY", observed_facts: [] }
    });
    assert.equal(missingEvidence.statusCode, 400);
    const evidenceReady = await app.inject({
      method: "POST", url: "/copilot/runs/" + runId + "/advance", headers: headersA,
      payload: {
        state: "EVIDENCE_READY",
        observed_facts: [{ event_id: tenantAEventId, fact: "Synthetic order event observed", occurred_at: eventOccurredAt.toISOString() }],
        inferred_signals: [{ hypothesis: "Purchase interval is above baseline", confidence: 0.8 }],
        unknown_gaps: ["Offline store orders are not connected"],
        confidence: 0.8
      }
    });
    assert.equal(evidenceReady.statusCode, 200, evidenceReady.body);

    const investigationRun = await app.inject({
      method: "POST", url: "/copilot/runs", headers: headersA,
      payload: { query_text: "Tenant A evidence" }
    });
    assert.equal(investigationRun.statusCode, 201, investigationRun.body);
    const investigationId = investigationRun.json<{ id: string }>().id;
    const investigationStart = await app.inject({
      method: "POST", url: "/copilot/runs/" + investigationId + "/advance", headers: headersA,
      payload: { state: "INVESTIGATING" }
    });
    assert.equal(investigationStart.statusCode, 200, investigationStart.body);
    const investigationEvidence = await app.inject({
      method: "POST", url: "/copilot/runs/" + investigationId + "/investigate", headers: headersA
    });
    assert.equal(investigationEvidence.statusCode, 200, investigationEvidence.body);
    const investigatedRun = investigationEvidence.json<{
      id: string;
      state: string;
      observed_facts: Array<{ event_id: string }>;
    }>();
    assert.equal(investigatedRun.state, "EVIDENCE_READY");
    assert.ok(investigatedRun.observed_facts.some((fact) => fact.event_id === tenantAEventId));
    const investigatedDetail = await app.inject({
      method: "GET", url: "/copilot/runs/" + investigationId, headers: headersA
    });
    assert.equal(investigatedDetail.statusCode, 200);
    assert.equal(investigatedDetail.json<{ id: string }>().id, investigationId);

    const recommendationId = randomUUID();
    await withTenantTransaction(context.appPool, tenantA, async (client) => {
      await client.query(
        "INSERT INTO recommendations (id, tenant_id, customer_id, action_type, strategy_used, priority_score, confidence, title, explanation, observed_facts, inferred_signals, unknown_gaps, evidence_refs, suggested_action) " +
        "VALUES ($1, $2, NULL, 'stock_check', 'rules_and_stats_v1', 0.8, 0.9, 'Prepared test', 'Evidence', '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{\"channel\":\"internal_task\",\"recipient\":\"inventory_manager\",\"draft_message\":\"Review stock\"}'::jsonb)",
        [recommendationId, tenantA]
      );
    });

    const missingRecommendation = await app.inject({
      method: "POST", url: "/copilot/runs/" + runId + "/advance", headers: headersA,
      payload: { state: "ACTION_PREPARED" }
    });
    assert.equal(missingRecommendation.statusCode, 400);
    const prepared = await app.inject({
      method: "POST", url: "/copilot/runs/" + runId + "/advance", headers: headersA,
      payload: { state: "ACTION_PREPARED", recommendation_id: recommendationId }
    });
    assert.equal(prepared.statusCode, 200, prepared.body);
    const missingApprovalRecommendation = await app.inject({
      method: "POST", url: "/copilot/runs/" + runId + "/advance", headers: headersA,
      payload: { state: "APPROVED", recommendation_id: null }
    });
    assert.equal(missingApprovalRecommendation.statusCode, 400);
    const approved = await app.inject({
      method: "POST", url: "/copilot/runs/" + runId + "/advance", headers: headersA,
      payload: { state: "APPROVED", recommendation_id: recommendationId }
    });
    assert.equal(approved.statusCode, 200, approved.body);
    const afterApproval = await app.inject({ method: "GET", url: "/copilot/runs/" + runId, headers: headersA });
    assert.equal(afterApproval.json<{ state: string }>().state, "APPROVED");
    const terminal = await app.inject({
      method: "POST", url: "/copilot/runs/" + runId + "/advance", headers: headersA,
      payload: { state: "INVESTIGATING" }
    });
    assert.equal(terminal.statusCode, 409);

    const lowConfidenceRun = await app.inject({
      method: "POST", url: "/copilot/runs", headers: headersA,
      payload: { query_text: "Check low confidence scenario" }
    });
    const lowId = lowConfidenceRun.json<{ id: string }>().id;
    await app.inject({ method: "POST", url: "/copilot/runs/" + lowId + "/advance", headers: headersA, payload: { state: "INVESTIGATING" } });
    const low = await app.inject({
      method: "POST", url: "/copilot/runs/" + lowId + "/advance", headers: headersA,
      payload: { state: "LOW_CONFIDENCE", confidence: 0.2, unknown_gaps: ["Insufficient connected events"] }
    });
    assert.equal(low.statusCode, 200, low.body);

    const failedRun = await app.inject({
      method: "POST", url: "/copilot/runs", headers: headersA,
      payload: { query_text: "Check failure branch" }
    });
    const failedId = failedRun.json<{ id: string }>().id;
    await app.inject({ method: "POST", url: "/copilot/runs/" + failedId + "/advance", headers: headersA, payload: { state: "INVESTIGATING" } });
    const missingError = await app.inject({
      method: "POST", url: "/copilot/runs/" + failedId + "/advance", headers: headersA,
      payload: { state: "FAILED" }
    });
    assert.equal(missingError.statusCode, 400);
    const failed = await app.inject({
      method: "POST", url: "/copilot/runs/" + failedId + "/advance", headers: headersA,
      payload: { state: "FAILED", error_detail: "Evidence provider was unavailable" }
    });
    assert.equal(failed.statusCode, 200, failed.body);

    await withTenantTransaction(context.appPool, tenantA, async (client) => {
      const audit = await client.query<{ action: string }>(
        "SELECT action FROM audit_logs WHERE tenant_id = $1 AND target_id IN ($2, $3, $4)",
        [tenantA, runId, lowId, failedId]
      );
      assert.equal(audit.rows.filter((row) => row.action === "COPILOT_RUN_CREATED").length, 3);
    });
  } finally {
    await app.close();
  }
});
