import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { createTestContext } from "./helpers";
import { withTenantTransaction } from "../src/middleware/tenantContext";

const contextPromise = createTestContext();
after(async () => (await contextPromise).cleanup());

test("app_user RLS isolates tenant tables and pgvector HNSW; unset context fails closed", async () => {
  const context = await contextPromise;
  const { appPool } = context;

  const vectorA = "[" + Array.from({ length: 1536 }, (_, index) => index === 0 ? "1" : "0").join(",") + "]";
  const vectorB = "[" + Array.from({ length: 1536 }, (_, index) => index === 1 ? "1" : "0").join(",") + "]";

  const tenantA = await context.createTenant("RLS Tenant A");
  const tenantB = await context.createTenant("RLS Tenant B");

  const extension = await withTenantTransaction(appPool, tenantA, async (client) => {
    return client.query<{ extversion: string }>(
      "SELECT extversion FROM pg_extension WHERE extname = 'vector'"
    );
  });
  assert.ok(extension.rows[0], "pgvector extension must be installed");
  const versionParts = extension.rows[0].extversion.split(".").map(Number);
  assert.ok(versionParts[0] > 0 || versionParts[1] >= 8, "pgvector 0.8.0 or newer is required");

  async function seedTenant(tenantId: string, label: string, vector: string): Promise<void> {
    await withTenantTransaction(appPool, tenantId, async (client) => {
      const customerId = randomUUID();
      const eventId = randomUUID();
      const recommendationId = randomUUID();
      const email = label.replace(/\s/g, "") + "@example.com";

      await client.query(
        "INSERT INTO customers (id, tenant_id, display_name, primary_email) VALUES ($1, $2, $3, $4)",
        [customerId, tenantId, label, email]
      );
      await client.query(
        `INSERT INTO identity_links
           (tenant_id, customer_id, source_system, source_identifier, identifier_type, match_rule, confidence, status)
         VALUES ($1, $2, 'shopify', $3, 'email', 'exact_email', 1.0, 'CONFIRMED')`,
        [tenantId, customerId, email]
      );
      await client.query(
        `INSERT INTO events
           (id, tenant_id, customer_id, source_system, source_event_id, event_type, occurred_at, payload, embedding)
         VALUES ($1, $2, $3, 'shopify', $4, 'order_placed', NOW(), '{"amount":100}'::jsonb, $5::vector)`,
        [eventId, tenantId, customerId, "event-" + label, vector]
      );
      await client.query(
        `INSERT INTO customer_memory_items
           (tenant_id, customer_id, memory_tier, memory_key, memory_value, observed_at)
         VALUES ($1, $2, 'recent', 'last_order', '{"source":"test"}'::jsonb, NOW())`,
        [tenantId, customerId]
      );
      await client.query(
        `INSERT INTO ingestion_quarantine
           (tenant_id, batch_id, source_system, row_number, raw_payload, error_reasons)
         VALUES ($1, $2, 'csv', 2, '{"bad":"row"}'::jsonb, '[{"message":"invalid"}]'::jsonb)`,
        [tenantId, randomUUID()]
      );
      await client.query(
        `INSERT INTO recommendations
           (id, tenant_id, customer_id, action_type, strategy_used, priority_score, confidence, title, explanation,
            observed_facts, inferred_signals, evidence_refs, suggested_action)
         VALUES ($1, $2, $3, 'winback_followup', 'rules_and_stats_v1', 0.8, 0.9, 'Test', 'Evidence',
            '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb)`,
        [recommendationId, tenantId, customerId]
      );
      await client.query(
        "INSERT INTO copilot_runs (tenant_id, customer_id, initiated_by, query_text, state) VALUES ($1, $2, 'test', 'inspect customer', 'IDLE')",
        [tenantId, customerId]
      );
      await client.query(
        "INSERT INTO action_approvals (tenant_id, recommendation_id, reviewer_id, decision) VALUES ($1, $2, 'reviewer', 'APPROVED')",
        [tenantId, recommendationId]
      );
      await client.query(
        "INSERT INTO action_outcomes (tenant_id, recommendation_id, idempotency_key, dispatched_payload) VALUES ($1, $2, $3, '{}'::jsonb)",
        [tenantId, recommendationId, "idempotency-" + label]
      );
      await client.query(
        "INSERT INTO audit_logs (tenant_id, actor_id, action, target_type, target_id) VALUES ($1, 'test', 'SEEDED', 'customer', $2)",
        [tenantId, customerId]
      );
    });
  }

  await seedTenant(tenantA, "tenant-a", vectorA);
  await seedTenant(tenantB, "tenant-b", vectorB);

  await withTenantTransaction(appPool, tenantA, async (client) => {
    const role = await client.query<{ role: string; is_superuser: boolean }>(
      "SELECT current_user AS role, rolsuper AS is_superuser FROM pg_roles WHERE rolname = current_user"
    );
    assert.equal(role.rows[0]?.role, "app_user");
    assert.equal(role.rows[0]?.is_superuser, false);

    const tenantLeak = await client.query("SELECT id FROM tenants WHERE id = $1", [tenantB]);
    assert.equal(tenantLeak.rowCount, 0);

    const tables = [
      "customers", "identity_links", "events", "customer_memory_items",
      "ingestion_quarantine", "recommendations", "copilot_runs",
      "action_approvals", "action_outcomes", "audit_logs"
    ];
    for (const table of tables) {
      const result = await client.query("SELECT tenant_id FROM " + table + " WHERE tenant_id = $1", [tenantB]);
      assert.equal(result.rowCount, 0, "Tenant B rows leaked through " + table);
    }

    await client.query("SET LOCAL hnsw.iterative_scan = strict_order");
    await client.query("SET LOCAL hnsw.ef_search = 20");
    await client.query("SET LOCAL enable_seqscan = off");
    const vectorRows = await client.query<{ tenant_id: string }>(
      `SELECT tenant_id
         FROM events
        WHERE embedding IS NOT NULL
        ORDER BY embedding <=> $1::vector
        LIMIT 20`,
      [vectorA]
    );
    assert.ok(vectorRows.rowCount && vectorRows.rowCount > 0, "Tenant A vector must be visible");
    assert.ok(vectorRows.rows.every((row) => row.tenant_id === tenantA), "pgvector returned a different tenant");
  });

  const client = await appPool.connect();
  try {
    await client.query("BEGIN");
    await client.query("RESET app.current_tenant_id");
    const setting = await client.query<{ tenant_context: string | null }>(
      "SELECT current_setting('app.current_tenant_id', true) AS tenant_context"
    );
    assert.ok(!setting.rows[0]?.tenant_context, "tenant context must be unset for fail-closed test");

    const protectedTables = [
      "tenants", "customers", "identity_links", "events", "customer_memory_items",
      "ingestion_quarantine", "recommendations", "copilot_runs",
      "action_approvals", "action_outcomes", "audit_logs"
    ];
    for (const table of protectedTables) {
      const result = await client.query("SELECT * FROM " + table);
      assert.equal(result.rowCount, 0, "Unset tenant context must fail closed for " + table);
    }
    await client.query("ROLLBACK");
  } finally {
    client.release();
  }
});
