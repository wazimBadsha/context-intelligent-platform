import assert from "node:assert/strict";
import { after, test } from "node:test";
import { ingestCanonicalEvents } from "../src/modules/ingestion/service";
import { withTenantTransaction } from "../src/middleware/tenantContext";
import { createTestContext } from "./helpers";

const contextPromise = createTestContext();
after(async () => (await contextPromise).cleanup());

test("Shopify email/phone and WhatsApp phone deterministically link; name-only stays PROPOSED and separate", async () => {
  const context = await contextPromise;
  const tenantId = await context.createTenant("Identity Tenant");

  const events: Record<string, unknown>[] = [
    {
      tenant_id: tenantId,
      source_system: "shopify",
      source_event_id: "shopify-order-alice-1",
      event_type: "order_placed",
      occurred_at: "2026-12-01T10:00:00.000Z",
      identifiers: {
        email: " Alice@Example.com ",
        phone: "+919876543210",
        external_customer_id: "alice-shopify-100",
        display_name: "Alice Example"
      },
      payload: { amount: 1250 }
    },
    {
      tenant_id: tenantId,
      source_system: "whatsapp",
      source_event_id: "whatsapp-complaint-alice-1",
      event_type: "complaint_opened",
      occurred_at: "2026-12-02T10:00:00.000Z",
      identifiers: { phone: "+91 98765-43210", display_name: "Alice Example" },
      payload: { message: "Delivery status request" }
    },
    {
      tenant_id: tenantId,
      source_system: "instagram",
      source_event_id: "instagram-name-only-1",
      event_type: "message_received",
      occurred_at: "2026-12-03T10:00:00.000Z",
      identifiers: { display_name: "Alice Example" },
      payload: { message: "Name-only identity candidate" }
    }
  ];

  const summary = await ingestCanonicalEvents(context.appPool, tenantId, events);
  assert.equal(summary.inserted, 3);
  assert.equal(summary.quarantined, 0);

  await withTenantTransaction(context.appPool, tenantId, async (client) => {
    const linkedEvents = await client.query<{ source_system: string; customer_id: string | null }>(
      "SELECT source_system, customer_id FROM events " +
      "WHERE source_event_id IN ('shopify-order-alice-1', 'whatsapp-complaint-alice-1')"
    );
    assert.equal(linkedEvents.rowCount, 2);
    assert.equal(linkedEvents.rows[0]?.customer_id, linkedEvents.rows[1]?.customer_id);
    assert.ok(linkedEvents.rows[0]?.customer_id);

    const confirmedKeys = await client.query<{
      identifier_type: string; source_identifier: string; confidence: string; status: string
    }>(
      "SELECT identifier_type, source_identifier, confidence::text, status " +
      "FROM identity_links " +
      "WHERE source_identifier IN ('alice@example.com', '+919876543210', 'alice-shopify-100')"
    );
    assert.ok(confirmedKeys.rows.some((row) => row.identifier_type === "email" && row.source_identifier === "alice@example.com"));
    assert.ok(confirmedKeys.rows.some((row) => row.identifier_type === "phone_e164" && row.source_identifier === "+919876543210"));
    assert.ok(confirmedKeys.rows.every((row) => Number(row.confidence) === 1 && row.status === "CONFIRMED"));

    const nameOnly = await client.query<{
      customer_id: string; status: string; confidence: string; match_rule: string
    }>(
      "SELECT customer_id, status, confidence::text, match_rule " +
      "FROM identity_links WHERE identifier_type = 'name' AND source_identifier = 'alice example'"
    );
    assert.equal(nameOnly.rowCount, 1);
    assert.equal(nameOnly.rows[0]?.status, "PROPOSED");
    assert.equal(Number(nameOnly.rows[0]?.confidence), 0.5);
    assert.notEqual(nameOnly.rows[0]?.customer_id, linkedEvents.rows[0]?.customer_id);
  });
});
