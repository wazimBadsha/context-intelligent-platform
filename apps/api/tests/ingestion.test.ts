import assert from "node:assert/strict";
import { after, test } from "node:test";
import ExcelJS from "exceljs";
import { buildApp } from "../src/app";
import { withTenantTransaction } from "../src/middleware/tenantContext";
import { parseTabularFile } from "../src/modules/ingestion/parser";
import { createTestContext, buildMultipartBody, createTestTenantToken } from "./helpers";

const contextPromise = createTestContext();
after(async () => (await contextPromise).cleanup());

test("CSV upload archives raw input, quarantines malformed rows, and is idempotent on re-upload", async () => {
  const context = await contextPromise;
  const tenantId = await context.createTenant("Ingestion Tenant");
  const app = await buildApp({ pool: context.appPool, storage: context.storage });

  const headers = ["event_id", "type", "timestamp", "email_address", "phone_number", "customer_name", "total"];
  const rows: string[][] = [];
  for (let index = 1; index <= 10; index += 1) {
    rows.push([
      "shop-order-" + index,
      "order_placed",
      "2026-12-01T10:00:00.000Z",
      "buyer" + index + "@example.com",
      "+9198765432" + String(index).padStart(2, "0"),
      "Buyer " + index,
      String(index * 100)
    ]);
  }
  rows.push(rows[0].slice());
  rows.push(rows[1].slice());
  rows.push(["bad-missing-time", "order_placed", "", "missing-time@example.com", "", "Missing Time", "100"]);
  rows.push(["bad-amount-text", "order_placed", "2026-12-01T10:00:00.000Z", "bad-amount@example.com", "", "Bad Amount", "not-a-number"]);
  rows.push(["bad-amount-negative", "order_placed", "2026-12-01T10:00:00.000Z", "negative@example.com", "", "Negative Amount", "-5"]);

  const csv = [headers.join(","), ...rows.map((row) => row.join(","))].join("\n");
  const boundary = "----context-intelligence-phase1";
  const mapping = {
    source_event_id: "event_id",
    event_type: "type",
    occurred_at: "timestamp",
    "identifiers.email": "email_address",
    "identifiers.phone": "phone_number",
    "identifiers.display_name": "customer_name",
    "payload.amount": "total"
  };
  const payload = buildMultipartBody(
    boundary,
    { sourceSystem: "csv", columnMapping: JSON.stringify(mapping) },
    {
      fieldName: "file",
      filename: "messy-orders.csv",
      contentType: "text/csv",
      content: Buffer.from(csv, "utf8")
    }
  );

  try {
    const firstResponse = await app.inject({
      method: "POST",
      url: "/ingestion/upload",
      headers: {
        "authorization": "Bearer " + createTestTenantToken(tenantId, "ingestion-test"),
        "content-type": "multipart/form-data; boundary=" + boundary
      },
      payload
    });
    assert.equal(firstResponse.statusCode, 200, firstResponse.body);
    const first = firstResponse.json<{
      inserted: number; duplicates: number; quarantined: number; archiveKey: string;
    }>();
    assert.equal(first.inserted, 10);
    assert.equal(first.duplicates, 2);
    assert.equal(first.quarantined, 3);
    assert.equal(await context.storage.exists(first.archiveKey), true, "raw CSV must be archived in local S3");

    const secondResponse = await app.inject({
      method: "POST",
      url: "/ingestion/upload",
      headers: {
        "authorization": "Bearer " + createTestTenantToken(tenantId, "ingestion-test"),
        "content-type": "multipart/form-data; boundary=" + boundary
      },
      payload
    });
    assert.equal(secondResponse.statusCode, 200, secondResponse.body);
    const second = secondResponse.json<{ inserted: number; duplicates: number; quarantined: number }>();
    assert.equal(second.inserted, 0, "re-upload must not create new events");
    assert.equal(second.duplicates, 12);
    assert.equal(second.quarantined, 3);

    await withTenantTransaction(context.appPool, tenantId, async (client) => {
      const eventCount = await client.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM events");
      const quarantineCount = await client.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM ingestion_quarantine");
      assert.equal(Number(eventCount.rows[0]?.count), 10);
      assert.equal(Number(quarantineCount.rows[0]?.count), 3, "exact file re-uploads must not duplicate quarantine rows");
      const quarantine = await client.query<{ error_reasons: Array<{ message: string }> }>(
        "SELECT error_reasons FROM ingestion_quarantine"
      );
      assert.ok(quarantine.rows.every((row) => row.error_reasons.length > 0));
    });
  } finally {
    await app.close();
  }
});

test("XLSX workbooks are parsed into tabular rows", async () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Events");
  sheet.addRow(["event_id", "type", "timestamp"]);
  sheet.addRow(["excel-1", "message_received", "2026-12-01T10:00:00.000Z"]);
  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
  const rows = await parseTabularFile(buffer, "events.xlsx");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.event_id, "excel-1");
});
