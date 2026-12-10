import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { withTenantTransaction } from "../../middleware/tenantContext";
import { resolveCustomerIdentity } from "../identity/service";
import { validateEventContract } from "./schema";
import type { TabularRow } from "./parser";

export interface IngestionSummary {
  batchId: string;
  inserted: number;
  duplicates: number;
  quarantined: number;
}

function rowFingerprint(rawRow: TabularRow, errors: string[]): string {
  return createHash("sha256")
    .update(JSON.stringify(rawRow))
    .update("\n")
    .update(JSON.stringify(errors))
    .digest("hex");
}

export async function ingestCanonicalEvents(
  pool: Pool,
  tenantId: string,
  events: Record<string, unknown>[],
  rawRows: TabularRow[] = events as TabularRow[],
  batchId = randomUUID()
): Promise<IngestionSummary> {
  return withTenantTransaction(pool, tenantId, async (client) => {
    let inserted = 0;
    let duplicates = 0;
    let quarantined = 0;

    for (let index = 0; index < events.length; index += 1) {
      const event = events[index];
      const errors = validateEventContract(event);
      if (event.tenant_id !== tenantId) {
        errors.push("/tenant_id must match the authenticated tenant context");
      }

      if (errors.length > 0) {
        const rawRow = rawRows[index] ?? event;
        const fingerprint = rowFingerprint(rawRow, errors);
        await client.query(
          "INSERT INTO ingestion_quarantine " +
          "(tenant_id, batch_id, source_system, row_number, raw_payload, error_reasons, row_fingerprint) " +
          "VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7) " +
          "ON CONFLICT (tenant_id, source_system, row_fingerprint) " +
          "WHERE row_fingerprint IS NOT NULL DO NOTHING",
          [
            tenantId,
            batchId,
            typeof event.source_system === "string" ? event.source_system : "csv",
            index + 2,
            JSON.stringify(rawRow),
            JSON.stringify(errors.map((message) => ({ message }))),
            fingerprint
          ]
        );
        quarantined += 1;
        continue;
      }

      const sourceSystem = String(event.source_system);
      const sourceEventId = String(event.source_event_id);

      // Serialize concurrent imports of the same canonical idempotency key.
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        [tenantId + "|" + sourceSystem + "|" + sourceEventId]
      );
      const existing = await client.query(
        "SELECT id FROM events WHERE tenant_id = $1 AND source_system = $2 AND source_event_id = $3",
        [tenantId, sourceSystem, sourceEventId]
      );
      if (existing.rowCount) {
        duplicates += 1;
        continue;
      }

      const identifiers = event.identifiers as {
        email?: string | null;
        phone?: string | null;
        external_customer_id?: string | null;
        display_name?: string | null;
      };
      const identity = await resolveCustomerIdentity(
        client, tenantId, sourceSystem, identifiers
      );

      const payload = event.payload as Record<string, unknown>;
      const summaryText = typeof payload.summary_text === "string"
        ? payload.summary_text
        : typeof payload.summary === "string"
          ? payload.summary
          : null;

      const result = await client.query(
        "INSERT INTO events " +
        "(tenant_id, customer_id, source_system, source_event_id, event_type, occurred_at, payload, summary_text) " +
        "VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8) " +
        "ON CONFLICT (tenant_id, source_system, source_event_id) DO NOTHING RETURNING id",
        [
          tenantId,
          identity.customerId,
          sourceSystem,
          sourceEventId,
          event.event_type,
          event.occurred_at,
          JSON.stringify(payload),
          summaryText
        ]
      );

      if (result.rowCount === 1) inserted += 1;
      else duplicates += 1;
    }

    return { batchId, inserted, duplicates, quarantined };
  });
}
