import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { buildApp } from "../src/app";
import { withTenantTransaction } from "../src/middleware/tenantContext";
import { createTestContext, createTestTenantToken } from "./helpers";

const contextPromise = createTestContext();
const ACTOR = "phase3-reviewer";

type SeedOptions = {
  customer?: boolean;
  consent?: "GRANTED" | "REVOKED" | "ERASURE_REQUESTED" | "ERASED";
  status?: string;
  holdout?: boolean;
  expiresAt?: Date | null;
  createdDaysAgo?: number;
  actionType?: string;
  channel?: "whatsapp" | "email" | "internal_task";
  email?: string;
  phone?: string;
  displayName?: string;
};

type Seeded = {
  recommendationId: string;
  customerId: string | null;
  eventId: string;
  email: string | null;
  phone: string | null;
  displayName: string | null;
};

async function seedRecommendation(
  tenantId: string,
  options: SeedOptions = {}
): Promise<Seeded> {
  const context = await contextPromise;
  const customer = options.customer !== false;
  const customerId = customer ? randomUUID() : null;
  const recommendationId = randomUUID();
  const eventId = randomUUID();
  const email = customer ? (options.email ?? ("phase3." + randomUUID() + "@example.invalid")) : null;
  const phone = customer ? (options.phone ?? "+919876543210") : null;
  const displayName = customer ? (options.displayName ?? "Phase Three Customer") : null;
  const actionType = options.actionType ?? "winback_followup";
  const channel = options.channel ?? (customer ? "whatsapp" : "internal_task");
  const isHoldout = options.holdout ?? false;
  const status = options.status ?? (isHoldout ? "HOLDOUT_SUPPRESSED" : "PENDING_REVIEW");
  const occurredAt = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const eventType = customer ? "order_placed" : "inventory_updated";
  const facts = [{
    event_id: eventId,
    fact: customer ? "Synthetic recent order event." : "Synthetic inventory threshold event.",
    occurred_at: occurredAt
  }];
  const suggestedAction = {
    channel,
    recipient: "[CUSTOMER_1]",
    subject: "Follow-up for [CUSTOMER_1]",
    draft_message: "Hello [CUSTOMER_1], this is a synthetic follow-up."
  };
  if (!customer) {
    suggestedAction.recipient = "inventory_manager";
    suggestedAction.subject = "Inventory threshold review";
    suggestedAction.draft_message = "Review the low-stock SKU.";
  }

  await withTenantTransaction(context.appPool, tenantId, async (client) => {
    if (customerId) {
      await client.query(
        "INSERT INTO customers (id, tenant_id, display_name, primary_email, primary_phone_e164, consent_status) " +
        "VALUES ($1, $2, $3, $4, $5, $6)",
        [customerId, tenantId, displayName, email, phone, options.consent ?? "GRANTED"]
      );
    }
    await client.query(
      "INSERT INTO events (id, tenant_id, customer_id, source_system, source_event_id, event_type, occurred_at, payload, summary_text) " +
      "VALUES ($1, $2, $3, 'shopify', $4, $5, $6, $7::jsonb, $8)",
      [
        eventId,
        tenantId,
        customerId,
        "phase3-" + eventId,
        eventType,
        occurredAt,
        JSON.stringify(customer ? { amount: 1000, synthetic: true } : { sku: "synthetic-sku", current_stock: 2 }),
        customer ? "Synthetic purchase event." : "Synthetic stock threshold event."
      ]
    );
    await client.query(
      "INSERT INTO recommendations " +
      "(id, tenant_id, customer_id, action_type, strategy_used, priority_score, confidence, title, explanation, " +
      "observed_facts, inferred_signals, unknown_gaps, evidence_refs, suggested_action, is_holdout, status, expires_at, created_at) " +
      "VALUES ($1, $2, $3, $4, 'rules_and_stats_v1', 0.8, 0.9, 'Phase 3 test recommendation', 'Synthetic operational evidence', " +
      "$5::jsonb, '[{\"hypothesis\":\"A synthetic operational signal exists.\",\"confidence\":0.9}]'::jsonb, " +
      "'[\"External offline events may be missing.\"]'::jsonb, $6::jsonb, $7::jsonb, $8, $9, $10, " +
      "CASE WHEN $11::integer IS NULL THEN NOW() ELSE NOW() - ($11::text || ' days')::interval END)",
      [
        recommendationId,
        tenantId,
        customerId,
        actionType,
        JSON.stringify(facts),
        JSON.stringify(facts.map((fact) => ({ event_id: fact.event_id, reason: "Synthetic event supports this action." }))),
        JSON.stringify(suggestedAction),
        isHoldout,
        status,
        options.expiresAt ?? null,
        options.createdDaysAgo ?? null
      ]
    );
  });

  return { recommendationId, customerId, eventId, email, phone, displayName };
}

async function seedPreparedCopilot(tenantId: string, recommendationId: string): Promise<string> {
  const context = await contextPromise;
  const runId = randomUUID();
  await withTenantTransaction(context.appPool, tenantId, async (client) => {
    await client.query(
      "INSERT INTO copilot_runs (id, tenant_id, initiated_by, query_text, state, recommendation_id) " +
      "VALUES ($1, $2, $3, 'Prepare approved follow-up', 'ACTION_PREPARED', $4)",
      [runId, tenantId, ACTOR, recommendationId]
    );
  });
  return runId;
}

function auth(tenantId: string, actor = ACTOR): Record<string, string> {
  return { authorization: "Bearer " + createTestTenantToken(tenantId, actor) };
}

async function approve(
  app: Awaited<ReturnType<typeof buildApp>>,
  tenantId: string,
  recommendationId: string,
  decision: "APPROVED" | "EDITED_AND_APPROVED" | "REJECTED",
  extra: Record<string, unknown> = {},
  actor = ACTOR
) {
  return app.inject({
    method: "POST",
    url: "/recommendations/" + recommendationId + "/approval",
    headers: auth(tenantId, actor),
    payload: {
      recommendation_id: recommendationId,
      reviewer_id: actor,
      decision,
      ...extra
    }
  });
}

async function execute(
  app: Awaited<ReturnType<typeof buildApp>>,
  tenantId: string,
  recommendationId: string,
  idempotencyKey: string,
  actor = ACTOR
) {
  return app.inject({
    method: "POST",
    url: "/recommendations/" + recommendationId + "/execute",
    headers: { ...auth(tenantId, actor), "idempotency-key": idempotencyKey }
  });
}

after(async () => (await contextPromise).cleanup());

test("approval state machine validates contract, expires stale items, advances Copilot and excludes holdouts", async () => {
  const context = await contextPromise;
  const tenantId = await context.createTenant("Phase3 Approval Tenant");
  const app = await buildApp({ pool: context.appPool, storage: context.storage });

  const approved = await seedRecommendation(tenantId);
  const edited = await seedRecommendation(tenantId);
  const rejected = await seedRecommendation(tenantId);
  const expired = await seedRecommendation(tenantId, { expiresAt: new Date(Date.now() - 60_000) });
  const alreadyApproved = await seedRecommendation(tenantId, { status: "APPROVED" });
  const alreadyRejected = await seedRecommendation(tenantId, { status: "REJECTED" });
  const holdout = await seedRecommendation(tenantId, { holdout: true });
  const copilotId = await seedPreparedCopilot(tenantId, approved.recommendationId);

  try {
    const missingEdit = await approve(
      app, tenantId, edited.recommendationId, "EDITED_AND_APPROVED"
    );
    assert.equal(missingEdit.statusCode, 400);

    const shortReason = await approve(
      app, tenantId, rejected.recommendationId, "REJECTED", { rejection_reason: "no" }
    );
    assert.equal(shortReason.statusCode, 400);

    const mismatchedReviewer = await app.inject({
      method: "POST",
      url: "/recommendations/" + approved.recommendationId + "/approval",
      headers: auth(tenantId, "verified-reviewer"),
      payload: {
        recommendation_id: approved.recommendationId,
        reviewer_id: ACTOR,
        decision: "APPROVED"
      }
    });
    assert.equal(mismatchedReviewer.statusCode, 403);

    const approvedResponse = await approve(app, tenantId, approved.recommendationId, "APPROVED");
    assert.equal(approvedResponse.statusCode, 200, approvedResponse.body);
    assert.equal(approvedResponse.json().status, "APPROVED");
    assert.equal(approvedResponse.json().copilot_runs_advanced, 1);

    const editedResponse = await approve(
      app,
      tenantId,
      edited.recommendationId,
      "EDITED_AND_APPROVED",
      {
        edited_action: {
          channel: "email",
          recipient: "ignored-by-gateway@example.invalid",
          subject: "Edited subject",
          draft_message: "Edited message for [CUSTOMER_1]."
        }
      }
    );
    assert.equal(editedResponse.statusCode, 200, editedResponse.body);
    assert.equal(editedResponse.json().status, "EDITED_AND_APPROVED");

    const rejectedResponse = await approve(
      app, tenantId, rejected.recommendationId, "REJECTED",
      { rejection_reason: "Customer requested no further contact." }
    );
    assert.equal(rejectedResponse.statusCode, 200, rejectedResponse.body);
    assert.equal(rejectedResponse.json().status, "REJECTED");

    const expiredResponse = await approve(app, tenantId, expired.recommendationId, "APPROVED");
    assert.equal(expiredResponse.statusCode, 409);
    const alreadyApprovedResponse = await approve(app, tenantId, alreadyApproved.recommendationId, "APPROVED");
    assert.equal(alreadyApprovedResponse.statusCode, 409);
    const alreadyRejectedResponse = await approve(
      app, tenantId, alreadyRejected.recommendationId, "APPROVED"
    );
    assert.equal(alreadyRejectedResponse.statusCode, 409);
    const holdoutResponse = await approve(app, tenantId, holdout.recommendationId, "APPROVED");
    assert.equal(holdoutResponse.statusCode, 409);

    const queue = await app.inject({ method: "GET", url: "/recommendations", headers: auth(tenantId) });
    assert.equal(queue.statusCode, 200, queue.body);
    const queueIds = queue.json<{ items: Array<{ id: string }> }>().items.map((item) => item.id);
    assert.ok(!queueIds.includes(holdout.recommendationId));
    assert.ok(!queueIds.includes(expired.recommendationId));
    assert.ok(!queueIds.includes(approved.recommendationId));
    assert.ok(!queueIds.includes(rejected.recommendationId));

    const inspect = await app.inject({
      method: "GET",
      url: "/recommendations/" + approved.recommendationId,
      headers: auth(tenantId)
    });
    assert.equal(inspect.statusCode, 200);
    assert.ok(Array.isArray(inspect.json().observed_facts));
    assert.ok(Array.isArray(inspect.json().inferred_signals));
    assert.ok(Array.isArray(inspect.json().unknown_gaps));
    assert.ok(Array.isArray(inspect.json().evidence_refs));

    await withTenantTransaction(context.appPool, tenantId, async (client) => {
      const statuses = await client.query<{ id: string; status: string }>(
        "SELECT id, status FROM recommendations WHERE tenant_id = $1 AND id = ANY($2::uuid[])",
        [tenantId, [expired.recommendationId, rejected.recommendationId, approved.recommendationId]]
      );
      const byId = new Map(statuses.rows.map((row) => [row.id, row.status]));
      assert.equal(byId.get(expired.recommendationId), "EXPIRED");
      assert.equal(byId.get(rejected.recommendationId), "REJECTED");
      assert.equal(byId.get(approved.recommendationId), "APPROVED");

      const copilot = await client.query<{ state: string }>(
        "SELECT state FROM copilot_runs WHERE tenant_id = $1 AND id = $2",
        [tenantId, copilotId]
      );
      assert.equal(copilot.rows[0]?.state, "APPROVED");

      const audits = await client.query<{ count: string }>(
        "SELECT COUNT(*)::text AS count FROM audit_logs WHERE tenant_id = $1 " +
        "AND action = 'APPROVAL_DECIDED' AND target_id = ANY($2::uuid[])",
        [tenantId, [approved.recommendationId, edited.recommendationId, rejected.recommendationId]]
      );
      assert.equal(Number(audits.rows[0]?.count), 3);
      const approvalRows = await client.query(
        "SELECT decision, rejection_reason FROM action_approvals WHERE tenant_id = $1 AND recommendation_id = $2",
        [tenantId, rejected.recommendationId]
      );
      assert.equal(approvalRows.rows[0]?.decision, "REJECTED");
      assert.equal(approvalRows.rows[0]?.rejection_reason, "Customer requested no further contact.");
    });
  } finally {
    await app.close();
  }
});

test("Action Gateway enforces approval, consent, PII hydration, idempotency and stock task dispatch", async () => {
  const context = await contextPromise;
  const tenantId = await context.createTenant("Phase3 Action Tenant");
  const app = await buildApp({ pool: context.appPool, storage: context.storage });

  const pending = await seedRecommendation(tenantId);
  const rejected = await seedRecommendation(tenantId);
  const expired = await seedRecommendation(tenantId, { expiresAt: new Date(Date.now() - 60_000) });
  const holdout = await seedRecommendation(tenantId, { holdout: true });
  const approved = await seedRecommendation(tenantId, {
    displayName: "Mira Example",
    email: "mira.phase3@example.invalid",
    phone: "+919876543210"
  });
  const edited = await seedRecommendation(tenantId, {
    displayName: "Ravi Example",
    email: "ravi.phase3@example.invalid",
    phone: "+919876543211"
  });
  const revoked = await seedRecommendation(tenantId, {
    displayName: "Revoked Example",
    email: "revoked.phase3@example.invalid",
    consent: "GRANTED"
  });
  const stock = await seedRecommendation(tenantId, {
    customer: false,
    actionType: "stock_check",
    channel: "internal_task"
  });

  try {
    const pendingDispatch = await execute(app, tenantId, pending.recommendationId, "pending-key");
    assert.equal(pendingDispatch.statusCode, 409);

    assert.equal((await approve(app, tenantId, rejected.recommendationId, "REJECTED", {
      rejection_reason: "Do not contact this customer."
    })).statusCode, 200);
    assert.equal((await execute(app, tenantId, rejected.recommendationId, "rejected-key")).statusCode, 409);

    assert.equal((await execute(app, tenantId, expired.recommendationId, "expired-key")).statusCode, 409);
    assert.equal((await execute(app, tenantId, holdout.recommendationId, "holdout-key")).statusCode, 409);

    assert.equal((await approve(app, tenantId, approved.recommendationId, "APPROVED")).statusCode, 200);
    const sent = await execute(app, tenantId, approved.recommendationId, "approved-action-key");
    assert.equal(sent.statusCode, 201, sent.body);
    assert.equal(sent.json().delivery_status, "MOCK_SENT");
    assert.equal(sent.json().dispatched_payload.recipient, approved.phone);
    assert.equal(sent.json().dispatched_payload.draft_message, "Hello Mira Example, this is a synthetic follow-up.");

    const replay = await execute(app, tenantId, approved.recommendationId, "a-different-retry-key");
    assert.equal(replay.statusCode, 200);
    assert.equal(replay.json().idempotent_replay, true);
    await withTenantTransaction(context.appPool, tenantId, async (client) => {
      const outcomes = await client.query<{ count: string }>(
        "SELECT COUNT(*)::text AS count FROM action_outcomes WHERE tenant_id = $1 AND recommendation_id = $2",
        [tenantId, approved.recommendationId]
      );
      assert.equal(Number(outcomes.rows[0]?.count), 1);
    });

    assert.equal((await approve(app, tenantId, edited.recommendationId, "EDITED_AND_APPROVED", {
      edited_action: {
        channel: "email",
        recipient: "do-not-use@example.invalid",
        subject: "A note for [CUSTOMER_1]",
        draft_message: "Edited greeting for [CUSTOMER_1]."
      }
    })).statusCode, 200);
    const editedSend = await execute(app, tenantId, edited.recommendationId, "edited-action-key");
    assert.equal(editedSend.statusCode, 201, editedSend.body);
    assert.equal(editedSend.json().dispatched_payload.recipient, edited.email);
    assert.equal(editedSend.json().dispatched_payload.subject, "A note for Ravi Example");
    assert.equal(editedSend.json().dispatched_payload.draft_message, "Edited greeting for Ravi Example.");

    assert.equal((await approve(app, tenantId, revoked.recommendationId, "APPROVED")).statusCode, 200);
    const revoke = await app.inject({
      method: "POST",
      url: "/customers/" + revoked.customerId + "/consent",
      headers: auth(tenantId),
      payload: { status: "REVOKED" }
    });
    assert.equal(revoke.statusCode, 200, revoke.body);
    const blockedByConsent = await execute(app, tenantId, revoked.recommendationId, "revoked-after-approval");
    assert.equal(blockedByConsent.statusCode, 403);
    assert.equal(blockedByConsent.json().error, "CUSTOMER_CONSENT_NOT_GRANTED");

    assert.equal((await approve(app, tenantId, stock.recommendationId, "APPROVED")).statusCode, 200);
    const stockSend = await execute(app, tenantId, stock.recommendationId, "stock-internal-task");
    assert.equal(stockSend.statusCode, 201, stockSend.body);
    assert.equal(stockSend.json().channel, "internal_task");
    assert.equal(stockSend.json().dispatched_payload.recipient, "inventory_manager");

    const collisionRec = await seedRecommendation(tenantId);
    assert.equal((await approve(app, tenantId, collisionRec.recommendationId, "APPROVED")).statusCode, 200);
    const collision = await execute(app, tenantId, collisionRec.recommendationId, "approved-action-key");
    assert.equal(collision.statusCode, 409);

    await withTenantTransaction(context.appPool, tenantId, async (client) => {
      const blockedAudit = await client.query<{ count: string }>(
        "SELECT COUNT(*)::text AS count FROM audit_logs WHERE tenant_id = $1 " +
        "AND action = 'ACTION_DISPATCH_BLOCKED' AND target_id = $2",
        [tenantId, revoked.recommendationId]
      );
      assert.equal(Number(blockedAudit.rows[0]?.count), 1);
      const dispatchAudit = await client.query<{ count: string }>(
        "SELECT COUNT(*)::text AS count FROM audit_logs WHERE tenant_id = $1 " +
        "AND action = 'ACTION_DISPATCHED' AND target_id = $2",
        [tenantId, approved.recommendationId]
      );
      assert.equal(Number(dispatchAudit.rows[0]?.count), 1);
    });
  } finally {
    await app.close();
  }
});

test("14-day attribution separates interventions from holdout controls and calculates incremental lift", async () => {
  const context = await contextPromise;
  const tenantId = await context.createTenant("Phase3 Attribution Tenant");
  const app = await buildApp({ pool: context.appPool, storage: context.storage });

  const converted = await seedRecommendation(tenantId);
  const replied = await seedRecommendation(tenantId);
  const negative = await seedRecommendation(tenantId);
  const holdoutConverted = await seedRecommendation(tenantId, {
    holdout: true,
    createdDaysAgo: 15
  });
  const holdoutNoResponse = await seedRecommendation(tenantId, {
    holdout: true,
    createdDaysAgo: 15
  });

  try {
    for (const item of [converted, replied, negative]) {
      assert.equal((await approve(app, tenantId, item.recommendationId, "APPROVED")).statusCode, 200);
      const response = await execute(app, tenantId, item.recommendationId, "measure-" + item.recommendationId);
      assert.equal(response.statusCode, 201, response.body);
    }

    await withTenantTransaction(context.appPool, tenantId, async (client) => {
      await client.query(
        "UPDATE action_outcomes SET executed_at = NOW() - INTERVAL '15 days' " +
        "WHERE tenant_id = $1 AND recommendation_id = ANY($2::uuid[])",
        [tenantId, [converted.recommendationId, replied.recommendationId, negative.recommendationId]]
      );
      await client.query(
        "UPDATE recommendations SET created_at = NOW() - INTERVAL '15 days' " +
        "WHERE tenant_id = $1 AND id = ANY($2::uuid[])",
        [tenantId, [holdoutConverted.recommendationId, holdoutNoResponse.recommendationId]]
      );

      const eventRows = [
        {
          id: randomUUID(), customerId: converted.customerId, sourceId: "conversion-order",
          type: "order_placed", payload: { attributed_revenue: 1200 }
        },
        {
          id: randomUUID(), customerId: converted.customerId, sourceId: "conversion-reply",
          type: "message_received", payload: { message: "Thank you, order received." }
        },
        {
          id: randomUUID(), customerId: replied.customerId, sourceId: "reply-only",
          type: "message_received", payload: { message: "Please share more details." }
        },
        {
          id: randomUUID(), customerId: negative.customerId, sourceId: "negative-complaint",
          type: "complaint_opened", payload: { complaint: "Synthetic follow-up complaint." }
        },
        {
          id: randomUUID(), customerId: holdoutConverted.customerId, sourceId: "control-order",
          type: "order_placed", payload: { attributed_revenue: 600 }
        }
      ];
      for (const event of eventRows) {
        await client.query(
          "INSERT INTO events (id, tenant_id, customer_id, source_system, source_event_id, event_type, occurred_at, payload) " +
          "VALUES ($1, $2, $3, 'csv', $4, $5, NOW() - INTERVAL '10 days', $6::jsonb)",
          [event.id, tenantId, event.customerId, event.sourceId + "-" + event.id, event.type, JSON.stringify(event.payload)]
        );
      }
    });

    const measure = await app.inject({
      method: "POST",
      url: "/actions/outcomes/measure",
      headers: auth(tenantId)
    });
    assert.equal(measure.statusCode, 200, measure.body);
    assert.equal(measure.json().controls_created, 2);
    assert.equal(measure.json().outcomes_measured, 5);

    const summary = await app.inject({
      method: "GET",
      url: "/attribution/summary",
      headers: auth(tenantId)
    });
    assert.equal(summary.statusCode, 200, summary.body);
    const body = summary.json();
    assert.equal(body.intervention.total_records, 3);
    assert.equal(body.intervention.conversion_count, 1);
    assert.ok(Math.abs(body.intervention.conversion_rate - 1 / 3) < 0.000001);
    assert.equal(body.intervention.reply_count, 2);
    assert.ok(Math.abs(body.intervention.reply_rate - 2 / 3) < 0.000001);
    assert.equal(body.intervention.attributed_revenue, 1200);
    assert.equal(body.holdout_control.total_records, 2);
    assert.equal(body.holdout_control.conversion_count, 1);
    assert.equal(body.holdout_control.conversion_rate, 0.5);
    assert.equal(body.holdout_control.reply_count, 0);
    assert.equal(body.holdout_control.attributed_revenue, 600);
    assert.ok(Math.abs(body.incremental_conversion_lift - (1 / 3 - 1 / 2)) < 0.000001);
    assert.equal(body.attribution_window_days, 14);

    await withTenantTransaction(context.appPool, tenantId, async (client) => {
      const controls = await client.query<{ delivery_status: string; outcome_status: string }>(
        "SELECT delivery_status, outcome_status FROM action_outcomes " +
        "WHERE tenant_id = $1 AND recommendation_id = ANY($2::uuid[])",
        [tenantId, [holdoutConverted.recommendationId, holdoutNoResponse.recommendationId]]
      );
      assert.equal(controls.rowCount, 2);
      assert.ok(controls.rows.every((row) => row.delivery_status === "HOLDOUT_SKIPPED"));
      assert.ok(controls.rows.some((row) => row.outcome_status === "CONVERTED"));
      assert.ok(controls.rows.some((row) => row.outcome_status === "NO_RESPONSE"));
      const forbidden = await client.query(
        "SELECT id FROM action_outcomes WHERE tenant_id = $1 AND attribution_type = 'HOLDOUT_CONTROL' " +
        "AND delivery_status IN ('MOCK_SENT', 'SENT')",
        [tenantId]
      );
      assert.equal(forbidden.rowCount, 0);
    });
  } finally {
    await app.close();
  }
});

test("Phase 3 endpoints, outcomes and attribution are isolated across tenants", async () => {
  const context = await contextPromise;
  const tenantA = await context.createTenant("Phase3 Isolation Tenant A");
  const tenantB = await context.createTenant("Phase3 Isolation Tenant B");
  const app = await buildApp({ pool: context.appPool, storage: context.storage });
  const foreign = await seedRecommendation(tenantB, { holdout: true });

  try {
    const queueA = await app.inject({
      method: "GET", url: "/recommendations", headers: auth(tenantA)
    });
    assert.equal(queueA.statusCode, 200);
    assert.ok(!queueA.json().items.some((item: { id: string }) => item.id === foreign.recommendationId));

    const inspectA = await app.inject({
      method: "GET",
      url: "/recommendations/" + foreign.recommendationId,
      headers: auth(tenantA)
    });
    assert.equal(inspectA.statusCode, 404);

    const approvalA = await approve(app, tenantA, foreign.recommendationId, "APPROVED");
    assert.equal(approvalA.statusCode, 404);

    const executionA = await execute(app, tenantA, foreign.recommendationId, "foreign-execution-key");
    assert.equal(executionA.statusCode, 404);

    const measurementA = await app.inject({
      method: "POST", url: "/actions/outcomes/measure", headers: auth(tenantA)
    });
    assert.equal(measurementA.statusCode, 200);
    assert.equal(measurementA.json().controls_created, 0);

    const attributionA = await app.inject({
      method: "GET", url: "/attribution/summary", headers: auth(tenantA)
    });
    assert.equal(attributionA.statusCode, 200);
    assert.equal(attributionA.json().holdout_control.total_records, 0);

    await withTenantTransaction(context.appPool, tenantB, async (client) => {
      const visible = await client.query(
        "SELECT id FROM recommendations WHERE tenant_id = $1 AND id = $2 AND status = 'HOLDOUT_SUPPRESSED'",
        [tenantB, foreign.recommendationId]
      );
      assert.equal(visible.rowCount, 1);
      const outcomes = await client.query(
        "SELECT id FROM action_outcomes WHERE tenant_id = $1 AND recommendation_id = $2",
        [tenantB, foreign.recommendationId]
      );
      assert.equal(outcomes.rowCount, 0);
    });
  } finally {
    await app.close();
  }
});

test("DPDP erasure scrubs PII that was re-hydrated into dispatched outcome payloads", async () => {
  const context = await contextPromise;
  const tenantId = await context.createTenant("Phase3 Erasure Tenant");
  const app = await buildApp({ pool: context.appPool, storage: context.storage });
  const seeded = await seedRecommendation(tenantId, {
    displayName: "Erasure Example",
    email: "erase.phase3@example.invalid",
    phone: "+919876543219",
    channel: "email"
  });

  try {
    const approval = await approve(app, tenantId, seeded.recommendationId, "APPROVED");
    assert.equal(approval.statusCode, 200);
    const dispatch = await execute(app, tenantId, seeded.recommendationId, "erasure-dispatch-key");
    assert.equal(dispatch.statusCode, 201, dispatch.body);
    assert.equal(dispatch.json().dispatched_payload.recipient, seeded.email);
    assert.ok(String(dispatch.json().dispatched_payload.draft_message).includes("Erasure Example"));

    const erase = await app.inject({
      method: "POST",
      url: "/customers/" + seeded.customerId + "/consent",
      headers: auth(tenantId),
      payload: { status: "ERASED" }
    });
    assert.equal(erase.statusCode, 200, erase.body);

    await withTenantTransaction(context.appPool, tenantId, async (client) => {
      const payload = await client.query<{ dispatched_payload: unknown }>(
        "SELECT dispatched_payload FROM action_outcomes WHERE tenant_id = $1 AND recommendation_id = $2",
        [tenantId, seeded.recommendationId]
      );
      const serialized = JSON.stringify(payload.rows[0]?.dispatched_payload);
      assert.ok(serialized);
      assert.ok(!serialized.includes(seeded.email ?? "email-missing"));
      assert.ok(!serialized.includes(seeded.phone ?? "phone-missing"));
      assert.ok(!serialized.includes(seeded.displayName ?? "name-missing"));

      const customer = await client.query<{ consent_status: string; primary_email: string | null }>(
        "SELECT consent_status, primary_email FROM customers WHERE tenant_id = $1 AND id = $2",
        [tenantId, seeded.customerId]
      );
      assert.equal(customer.rows[0]?.consent_status, "ERASED");
      assert.equal(customer.rows[0]?.primary_email, null);

      const recommendation = await client.query<{ suggested_action: unknown }>(
        "SELECT suggested_action FROM recommendations WHERE tenant_id = $1 AND id = $2",
        [tenantId, seeded.recommendationId]
      );
      assert.ok(!JSON.stringify(recommendation.rows[0]?.suggested_action).includes(seeded.email ?? "email-missing"));
    });
  } finally {
    await app.close();
  }
});
