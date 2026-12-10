import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { mapTabularRowsToEvents, parseTabularFile } from "./parser";
import type { RawUploadStorage } from "./storage";
import { ingestCanonicalEvents } from "./service";

const SOURCE_SYSTEMS = new Set([
  "shopify", "woocommerce", "pos", "whatsapp", "instagram", "gmail", "csv"
]);

function parseColumnMapping(value: unknown): Record<string, string> {
  if (value === undefined || value === null || value === "") return {};
  const parsed = typeof value === "string" ? JSON.parse(value) as unknown : value;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("columnMapping must be a JSON object of event fields to upload column names.");
  }
  const mapping: Record<string, string> = {};
  for (const [target, source] of Object.entries(parsed)) {
    if (typeof source !== "string" || !source.trim()) {
      throw new Error("Every columnMapping value must be a non-empty column name.");
    }
    mapping[target] = source.trim();
  }
  return mapping;
}

export function registerIngestionRoutes(
  app: FastifyInstance,
  dependencies: { pool: Pool; storage: RawUploadStorage }
): void {
  app.post("/ingestion/preview", async (request, reply) => {
    if (!request.tenantId || !request.actorId) {
      return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });
    }

    let fileBuffer: Buffer | undefined;
    let filename = "";
    try {
      for await (const part of request.parts()) {
        if (part.type === "file") {
          filename = part.filename;
          fileBuffer = await part.toBuffer();
          break;
        }
      }
      if (!fileBuffer || !filename) {
        return reply.code(400).send({ error: "FILE_REQUIRED", message: "Choose a CSV or XLSX file to preview its columns." });
      }
      const rows = await parseTabularFile(fileBuffer, filename);
      const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))].sort((left, right) => left.localeCompare(right));
      if (!columns.length) {
        return reply.code(400).send({ error: "NO_COLUMNS_FOUND", message: "The file has no readable header columns or data rows." });
      }
      return reply.code(200).send({
        filename,
        columns,
        sample_row_count: Math.min(rows.length, 3),
        synthetic_demo_notice: true
      });
    } catch (error) {
      request.log.warn({ err: error }, "Ingestion preview failed");
      return reply.code(400).send({
        error: "INGESTION_PREVIEW_FAILED",
        message: error instanceof Error ? error.message : "The file columns could not be read."
      });
    }
  });

  app.post("/ingestion/upload", async (request, reply) => {
    const tenantId = request.tenantId;
    if (!tenantId) return reply.code(400).send({ error: "INVALID_TENANT_CONTEXT" });

    let fileBuffer: Buffer | undefined;
    let filename = "";
    let contentType = "application/octet-stream";
    let sourceSystem = "csv";
    let mappingValue: unknown;

    try {
      for await (const part of request.parts()) {
        if (part.type === "file") {
          filename = part.filename;
          contentType = part.mimetype;
          fileBuffer = await part.toBuffer();
        } else if (part.type === "field") {
          if (part.fieldname === "sourceSystem") sourceSystem = String(part.value);
          if (part.fieldname === "columnMapping") mappingValue = part.value;
        }
      }

      if (!fileBuffer || !filename) {
        return reply.code(400).send({ error: "FILE_REQUIRED", message: "A CSV or XLSX file is required." });
      }
      if (!SOURCE_SYSTEMS.has(sourceSystem)) {
        return reply.code(400).send({ error: "INVALID_SOURCE_SYSTEM" });
      }

      const columnMapping = parseColumnMapping(mappingValue);
      const batchId = randomUUID();
      const safeFilename = filename.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120);
      const archiveKey = "tenant/" + tenantId + "/ingestion/" + batchId + "/" + safeFilename;

      // Preserve the original upload before parsing; malformed input is still auditable.
      await dependencies.storage.archive(archiveKey, fileBuffer, contentType, tenantId);
      const rows = await parseTabularFile(fileBuffer, filename);
      const events = mapTabularRowsToEvents(rows, tenantId, sourceSystem, columnMapping);
      const summary = await ingestCanonicalEvents(
        dependencies.pool, tenantId, events, rows, batchId
      );

      return reply.code(200).send({ ...summary, archiveKey });
    } catch (error) {
      request.log.error({ err: error }, "Ingestion upload failed");
      return reply.code(400).send({
        error: "INGESTION_UPLOAD_FAILED",
        message: error instanceof Error ? error.message : "The upload could not be processed."
      });
    }
  });
}
