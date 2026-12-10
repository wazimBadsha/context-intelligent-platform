import type { Pool } from "pg";
import { withTenantTransaction } from "../../middleware/tenantContext";

export type ConsentStatus = "GRANTED" | "REVOKED" | "ERASURE_REQUESTED" | "ERASED";
export class CustomerNotFoundError extends Error {}
export class InvalidConsentTransitionError extends Error {}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^$()|[\]\\]/g, "\\$&");
}

function scrubString(value: string, pii: string[]): string {
  let result = value;
  for (const item of pii) {
    if (item.length >= 2) result = result.replace(new RegExp(escapeRegExp(item), "gi"), "[REDACTED]");
  }
  return result
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[REDACTED_EMAIL]")
    .replace(/(?:\+?\d[\d\s().-]{7,}\d)/g, "[REDACTED_PHONE]");
}

function scrubJson(value: unknown, pii: string[]): unknown {
  if (typeof value === "string") return scrubString(value, pii);
  if (Array.isArray(value)) return value.map((item) => scrubJson(item, pii));
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      result[key] = /(email|phone|mobile|address|full_name|customer_name|display_name)/i.test(key)
        ? null
        : scrubJson(item, pii);
    }
    return result;
  }
  return value;
}

function containsAnyPiiSql(columnExpression: string): string {
  return [3, 4, 5].map((index) =>
    "($" + index + " <> '' AND position($" + index + " in COALESCE(" +
    columnExpression + ", '')) > 0)"
  ).join(" OR ");
}

export async function updateCustomerConsent(
  pool: Pool,
  tenantId: string,
  customerId: string,
  status: ConsentStatus,
  actorId: string
): Promise<{ customerId: string; consentStatus: ConsentStatus; erasedAt: string | null }> {
  return withTenantTransaction(pool, tenantId, async (client) => {
    const currentResult = await client.query<{
      id: string;
      display_name: string | null;
      primary_email: string | null;
      primary_phone_e164: string | null;
      consent_status: ConsentStatus;
      erased_at: Date | null;
    }>(
      "SELECT id, display_name, primary_email, primary_phone_e164, consent_status, erased_at " +
      "FROM customers WHERE id = $1 FOR UPDATE",
      [customerId]
    );

    const customer = currentResult.rows[0];
    if (!customer) throw new CustomerNotFoundError("Customer not found in this tenant.");
    if (customer.consent_status === "ERASED" && status !== "ERASED") {
      throw new InvalidConsentTransitionError("ERASED is terminal; a scrubbed customer cannot be reactivated.");
    }

    if (status === "ERASED" && customer.consent_status !== "ERASED") {
      const pii = [
        customer.display_name ?? "",
        customer.primary_email ?? "",
        customer.primary_phone_e164 ?? ""
      ].filter(Boolean);
      const displayName = customer.display_name ?? "";
      const email = customer.primary_email ?? "";
      const phone = customer.primary_phone_e164 ?? "";

      await client.query(
        "UPDATE customers SET display_name = NULL, primary_email = NULL, primary_phone_e164 = NULL, " +
        "metadata = '{}'::jsonb, consent_status = 'ERASED', erased_at = NOW(), updated_at = NOW() WHERE id = $1",
        [customerId]
      );

      await client.query(
        "UPDATE identity_links SET source_identifier = 'sha256:' || encode(digest(source_identifier, 'sha256'), 'hex') " +
        "WHERE tenant_id = $1 AND customer_id = $2",
        [tenantId, customerId]
      );

      const eventPredicate = [
        "customer_id = $2",
        containsAnyPiiSql("payload::text"),
        containsAnyPiiSql("summary_text")
      ].join(" OR ");
      const eventRows = await client.query<{
        id: string; payload: unknown; summary_text: string | null;
      }>(
        "SELECT id, payload, summary_text FROM events WHERE tenant_id = $1 AND (" + eventPredicate + ")",
        [tenantId, customerId, displayName, email, phone]
      );
      for (const event of eventRows.rows) {
        await client.query(
          "UPDATE events SET payload = $1::jsonb, summary_text = $2 WHERE id = $3",
          [
            JSON.stringify(scrubJson(event.payload, pii)),
            event.summary_text ? scrubString(event.summary_text, pii) : null,
            event.id
          ]
        );
      }

      const recommendationPredicate = [
        "customer_id = $2",
        containsAnyPiiSql("suggested_action::text")
      ].join(" OR ");
      const recommendationRows = await client.query<{ id: string; suggested_action: unknown }>(
        "SELECT id, suggested_action FROM recommendations WHERE tenant_id = $1 AND (" +
        recommendationPredicate + ")",
        [tenantId, customerId, displayName, email, phone]
      );
      for (const recommendation of recommendationRows.rows) {
        await client.query(
          "UPDATE recommendations SET suggested_action = $1::jsonb WHERE id = $2",
          [JSON.stringify(scrubJson(recommendation.suggested_action, pii)), recommendation.id]
        );
      }

      const outcomePredicate = [
        "r.customer_id = $2",
        containsAnyPiiSql("ao.dispatched_payload::text")
      ].join(" OR ");
      const outcomeRows = await client.query<{ id: string; dispatched_payload: unknown }>(
        "SELECT ao.id, ao.dispatched_payload FROM action_outcomes ao " +
        "JOIN recommendations r ON r.id = ao.recommendation_id AND r.tenant_id = ao.tenant_id " +
        "WHERE ao.tenant_id = $1 AND (" + outcomePredicate + ")",
        [tenantId, customerId, displayName, email, phone]
      );
      for (const outcome of outcomeRows.rows) {
        await client.query(
          "UPDATE action_outcomes SET dispatched_payload = $1::jsonb WHERE id = $2",
          [JSON.stringify(scrubJson(outcome.dispatched_payload, pii)), outcome.id]
        );
      }
    } else {
      await client.query(
        "UPDATE customers SET consent_status = $1, updated_at = NOW() WHERE id = $2",
        [status, customerId]
      );
    }

    await client.query(
      "INSERT INTO audit_logs (tenant_id, actor_id, action, target_type, target_id, metadata) " +
      "VALUES ($1, $2, 'CUSTOMER_CONSENT_STATUS_CHANGED', 'customer', $3, $4::jsonb)",
      [
        tenantId,
        actorId,
        customerId,
        JSON.stringify({ previous_status: customer.consent_status, new_status: status })
      ]
    );

    if (status === "ERASED" && customer.consent_status !== "ERASED") {
      await client.query(
        "INSERT INTO audit_logs (tenant_id, actor_id, action, target_type, target_id, metadata) " +
        "VALUES ($1, $2, 'CUSTOMER_PII_ERASURE_EXECUTED', 'customer', $3, $4::jsonb)",
        [tenantId, actorId, customerId, JSON.stringify({
          tables_scrubbed: ["customers", "identity_links", "events", "recommendations", "action_outcomes"]
        })]
      );
    }

    const result = await client.query<{ erased_at: Date | null }>(
      "SELECT erased_at FROM customers WHERE id = $1",
      [customerId]
    );

    return {
      customerId,
      consentStatus: status,
      erasedAt: result.rows[0]?.erased_at?.toISOString() ?? null
    };
  });
}
