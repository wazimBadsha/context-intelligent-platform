import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { buildApp } from "../src/app";
import { withTenantTransaction } from "../src/middleware/tenantContext";
import { createTestContext, createTestTenantToken } from "./helpers";

const contextPromise = createTestContext();
after(async () => (await contextPromise).cleanup());

test("consent lifecycle is audited; erasure scrubs linked and unlinked PII; app_user cannot mutate audit_logs", async () => {
  const context = await contextPromise;
  const tenantId = await context.createTenant("DPDP Tenant");
  const customerId = randomUUID();
  const recommendationId = randomUUID();
  const recommendationIdUnlinked = randomUUID();
  const eventId = randomUUID();
  const eventIdUnlinked = randomUUID();

  await withTenantTransaction(context.appPool, tenantId, async (client) => {
    await client.query(
      "INSERT INTO customers " +
      "(id, tenant_id, display_name, primary_email, primary_phone_e164, consent_status) " +
      "VALUES ($1, $2, 'Alice Example', 'alice@example.com', '+919876543210', 'GRANTED')",
      [customerId, tenantId]
    );
    await client.query(
      "INSERT INTO identity_links " +
      "(tenant_id, customer_id, source_system, source_identifier, identifier_type, match_rule, confidence, status) " +
      "VALUES ($1, $2, 'shopify', 'alice@example.com', 'email', 'exact_email', 1.0, 'CONFIRMED'), " +
      "($1, $2, 'whatsapp', '+919876543210', 'phone_e164', 'exact_phone', 1.0, 'CONFIRMED')",
      [tenantId, customerId]
    );
    await client.query(
      "INSERT INTO events " +
      "(id, tenant_id, customer_id, source_system, source_event_id, event_type, occurred_at, payload, summary_text) " +
      "VALUES ($1, $2, $3, 'shopify', 'dpdp-event-1', 'order_placed', NOW(), " +
      "'{\"email\":\"alice@example.com\",\"phone\":\"+919876543210\",\"customer_name\":\"Alice Example\",\"note\":\"Alice Example ordered\"}'::jsonb, " +
      "'Alice Example alice@example.com +919876543210')",
      [eventId, tenantId, customerId]
    );
    await client.query(
      "INSERT INTO events " +
      "(id, tenant_id, customer_id, source_system, source_event_id, event_type, occurred_at, payload, summary_text) " +
      "VALUES ($1, $2, NULL, 'whatsapp', 'dpdp-event-unlinked', 'message_received', NOW(), " +
      "'{\"email\":\"alice@example.com\",\"message\":\"Alice Example called +919876543210\"}'::jsonb, " +
      "'unlinked: alice@example.com')",
      [eventIdUnlinked, tenantId]
    );
    await client.query(
      "INSERT INTO recommendations " +
      "(id, tenant_id, customer_id, action_type, strategy_used, priority_score, confidence, title, explanation, " +
      "observed_facts, inferred_signals, evidence_refs, suggested_action) " +
      "VALUES ($1, $2, $3, 'winback_followup', 'rules_and_stats_v1', 0.8, 0.9, 'Follow up', 'Recent order', " +
      "'[]'::jsonb, '[]'::jsonb, '[]'::jsonb, " +
      "'{\"recipient\":\"alice@example.com\",\"phone\":\"+919876543210\",\"draft_message\":\"Hi Alice Example\"}'::jsonb)",
      [recommendationId, tenantId, customerId]
    );
    await client.query(
      "INSERT INTO recommendations " +
      "(id, tenant_id, customer_id, action_type, strategy_used, priority_score, confidence, title, explanation, " +
      "observed_facts, inferred_signals, evidence_refs, suggested_action) " +
      "VALUES ($1, $2, NULL, 'winback_followup', 'rules_and_stats_v1', 0.8, 0.9, 'Unlinked', 'Imported context', " +
      "'[]'::jsonb, '[]'::jsonb, '[]'::jsonb, " +
      "'{\"recipient\":\"alice@example.com\",\"draft_message\":\"Hi Alice Example\"}'::jsonb)",
      [recommendationIdUnlinked, tenantId]
    );
    await client.query(
      "INSERT INTO action_outcomes (tenant_id, recommendation_id, idempotency_key, dispatched_payload) " +
      "VALUES ($1, $2, 'dpdp-idempotency', " +
      "'{\"email\":\"alice@example.com\",\"message\":\"Alice Example\"}'::jsonb)",
      [tenantId, recommendationId]
    );
    await client.query(
      "INSERT INTO action_outcomes (tenant_id, recommendation_id, idempotency_key, dispatched_payload) " +
      "VALUES ($1, $2, 'dpdp-unlinked-idempotency', " +
      "'{\"email\":\"alice@example.com\",\"message\":\"Alice Example\"}'::jsonb)",
      [tenantId, recommendationIdUnlinked]
    );
  });

  const app = await buildApp({ pool: context.appPool, storage: context.storage });
  try {
    const granted = await app.inject({
      method: "POST",
      url: "/customers/" + customerId + "/consent",
      headers: { authorization: "Bearer " + createTestTenantToken(tenantId, "privacy-reviewer") },
      payload: { status: "GRANTED" }
    });
    assert.equal(granted.statusCode, 200, granted.body);

    const revoked = await app.inject({
      method: "POST",
      url: "/customers/" + customerId + "/consent",
      headers: { authorization: "Bearer " + createTestTenantToken(tenantId, "privacy-reviewer") },
      payload: { status: "REVOKED" }
    });
    assert.equal(revoked.statusCode, 200, revoked.body);

    await withTenantTransaction(context.appPool, tenantId, async (client) => {
      const customer = await client.query<{ consent_status: string }>(
        "SELECT consent_status FROM customers WHERE id = $1", [customerId]
      );
      assert.equal(customer.rows[0]?.consent_status, "REVOKED");
      const audit = await client.query<{ action: string }>(
        "SELECT action FROM audit_logs WHERE target_id = $1", [customerId]
      );
      assert.ok(audit.rows.filter((row) => row.action === "CUSTOMER_CONSENT_STATUS_CHANGED").length >= 2);
    });

    const erasureRequested = await app.inject({
      method: "POST",
      url: "/customers/" + customerId + "/consent",
      headers: { authorization: "Bearer " + createTestTenantToken(tenantId, "privacy-reviewer") },
      payload: { status: "ERASURE_REQUESTED" }
    });
    assert.equal(erasureRequested.statusCode, 200, erasureRequested.body);

    const erased = await app.inject({
      method: "POST",
      url: "/customers/" + customerId + "/consent",
      headers: { authorization: "Bearer " + createTestTenantToken(tenantId, "privacy-reviewer") },
      payload: { status: "ERASED" }
    });
    assert.equal(erased.statusCode, 200, erased.body);

    await withTenantTransaction(context.appPool, tenantId, async (client) => {
      const customer = await client.query<{
        display_name: string | null;
        primary_email: string | null;
        primary_phone_e164: string | null;
        consent_status: string;
        erased_at: Date | null;
      }>(
        "SELECT display_name, primary_email, primary_phone_e164, consent_status, erased_at " +
        "FROM customers WHERE id = $1",
        [customerId]
      );
      assert.equal(customer.rows[0]?.display_name, null);
      assert.equal(customer.rows[0]?.primary_email, null);
      assert.equal(customer.rows[0]?.primary_phone_e164, null);
      assert.equal(customer.rows[0]?.consent_status, "ERASED");
      assert.ok(customer.rows[0]?.erased_at);

      const identities = await client.query<{ source_identifier: string }>(
        "SELECT source_identifier FROM identity_links WHERE customer_id = $1", [customerId]
      );
      assert.ok(identities.rows.length > 0);
      assert.ok(identities.rows.every((row) => row.source_identifier.startsWith("sha256:")));
      assert.ok(!identities.rows.some((row) => row.source_identifier.includes("alice")));

      const events = await client.query<{ payload: unknown; summary_text: string | null }>(
        "SELECT payload, summary_text FROM events WHERE id = ANY($1::uuid[])",
        [[eventId, eventIdUnlinked]]
      );
      const eventText = JSON.stringify(events.rows);
      assert.ok(!eventText.includes("alice@example.com"));
      assert.ok(!eventText.includes("+919876543210"));
      assert.ok(!eventText.includes("Alice Example"));

      const recommendations = await client.query<{ suggested_action: unknown }>(
        "SELECT suggested_action FROM recommendations WHERE id = ANY($1::uuid[])",
        [[recommendationId, recommendationIdUnlinked]]
      );
      const recommendationText = JSON.stringify(recommendations.rows);
      assert.ok(!recommendationText.includes("alice@example.com"));
      assert.ok(!recommendationText.includes("+919876543210"));
      assert.ok(!recommendationText.includes("Alice Example"));

      const outcomes = await client.query<{ dispatched_payload: unknown }>(
        "SELECT dispatched_payload FROM action_outcomes WHERE recommendation_id = ANY($1::uuid[])",
        [[recommendationId, recommendationIdUnlinked]]
      );
      const outcomeText = JSON.stringify(outcomes.rows);
      assert.ok(!outcomeText.includes("alice@example.com"));
      assert.ok(!outcomeText.includes("Alice Example"));

      const audit = await client.query<{ action: string }>(
        "SELECT action FROM audit_logs WHERE target_id = $1", [customerId]
      );
      assert.ok(audit.rows.some((row) => row.action === "CUSTOMER_CONSENT_STATUS_CHANGED"));
      assert.ok(audit.rows.some((row) => row.action === "CUSTOMER_PII_ERASURE_EXECUTED"));
    });

    await assert.rejects(
      withTenantTransaction(context.appPool, tenantId, async (client) => {
        await client.query("UPDATE audit_logs SET action = 'MUTATED' WHERE target_id = $1", [customerId]);
      }),
      (error: unknown) => (error as { code?: string }).code === "42501"
    );
    await assert.rejects(
      withTenantTransaction(context.appPool, tenantId, async (client) => {
        await client.query("DELETE FROM audit_logs WHERE target_id = $1", [customerId]);
      }),
      (error: unknown) => (error as { code?: string }).code === "42501"
    );
  } finally {
    await app.close();
  }
});
