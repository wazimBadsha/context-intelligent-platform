import { parse as parseCsv } from "csv-parse/sync";
import ExcelJS from "exceljs";

export type TabularRow = Record<string, unknown>;

export async function parseTabularFile(
  buffer: Buffer,
  filename: string
): Promise<TabularRow[]> {
  const extension = filename.toLowerCase().split(".").pop();

  if (extension === "csv") {
    return parseCsv(buffer.toString("utf8"), {
      bom: true,
      columns: true,
      skip_empty_lines: true,
      trim: true,
      relax_column_count: false
    }) as TabularRow[];
  }

  if (extension === "xlsx") {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer);
    const worksheet = workbook.worksheets[0];
    if (!worksheet || worksheet.rowCount < 2) {
      throw new Error("The XLSX workbook must contain a header row and at least one data row.");
    }

    const headers: string[] = [];
    worksheet.getRow(1).eachCell({ includeEmpty: true }, (cell, columnNumber) => {
      headers[columnNumber - 1] = cell.text.trim();
    });

    const rows: TabularRow[] = [];
    worksheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      const record: TabularRow = {};
      headers.forEach((header, index) => {
        if (header) record[header] = row.getCell(index + 1).text;
      });
      if (Object.values(record).some((value) => String(value ?? "").trim() !== "")) {
        rows.push(record);
      }
    });
    return rows;
  }

  throw new Error("Unsupported upload. Only .csv and .xlsx files are accepted.");
}

function firstValue(row: TabularRow, columns: string[]): unknown {
  for (const column of columns) {
    if (Object.prototype.hasOwnProperty.call(row, column)) return row[column];
  }
  return undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined;
  const result = String(value).trim();
  return result ? result : undefined;
}

function amountValue(value: unknown): unknown {
  if (value === null || value === undefined || String(value).trim() === "") return undefined;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : value;
}

export function mapTabularRowToEvent(
  row: TabularRow,
  tenantId: string,
  sourceSystem: string,
  columnMapping: Record<string, string> = {}
): Record<string, unknown> {
  const read = (target: string, aliases: string[]): unknown => {
    const configuredColumn = columnMapping[target];
    return firstValue(row, configuredColumn ? [configuredColumn] : aliases);
  };

  const identifiers: Record<string, string> = {};
  const identifierFields: Array<[string, string[]]> = [
    ["email", ["email", "email_address"]],
    ["phone", ["phone", "phone_number", "mobile"]],
    ["external_customer_id", ["external_customer_id", "customer_id"]],
    ["display_name", ["display_name", "customer_name", "name"]]
  ];
  for (const [target, aliases] of identifierFields) {
    const value = nonEmptyString(read("identifiers." + target, aliases));
    if (value) identifiers[target] = value;
  }

  const payload: Record<string, unknown> = {};
  const configuredPayloadTargets = Object.keys(columnMapping).filter((key) => key.startsWith("payload."));
  const payloadTargets = new Set(configuredPayloadTargets);
  if (Object.prototype.hasOwnProperty.call(row, "amount") || columnMapping["payload.amount"]) {
    payloadTargets.add("payload.amount");
  }
  for (const target of payloadTargets) {
    const payloadField = target.slice("payload.".length);
    const value = read(target, [payloadField]);
    if (value !== undefined && String(value).trim() !== "") {
      payload[payloadField] = payloadField === "amount" ? amountValue(value) : value;
    }
  }

  const event: Record<string, unknown> = {
    tenant_id: tenantId,
    source_system: sourceSystem,
    identifiers,
    payload
  };
  const sourceEventId = nonEmptyString(read("source_event_id", ["source_event_id", "event_id", "id"]));
  const eventType = nonEmptyString(read("event_type", ["event_type", "type"]));
  const occurredAt = nonEmptyString(read("occurred_at", ["occurred_at", "timestamp", "created_at"]));
  if (sourceEventId) event.source_event_id = sourceEventId;
  if (eventType) event.event_type = eventType;
  if (occurredAt) event.occurred_at = occurredAt;
  return event;
}

export function mapTabularRowsToEvents(
  rows: TabularRow[],
  tenantId: string,
  sourceSystem: string,
  columnMapping: Record<string, string> = {}
): Record<string, unknown>[] {
  return rows.map((row) => mapTabularRowToEvent(row, tenantId, sourceSystem, columnMapping));
}
