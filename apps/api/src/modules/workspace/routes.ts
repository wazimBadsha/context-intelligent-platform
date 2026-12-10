import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import {
  decideIdentityLink, getCustomerTimeline, getWorkspaceOverview, listIdentityLinks,
  listIngestionQuarantine, listTemporalMemory, listWorkspaceCopilotRuns,
  listWorkspaceCustomers, listWorkspaceEvents, type IdentityDecision
} from "./service";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function limitFromQuery(value: unknown, fallback: number, maximum: number): number | null {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= maximum ? parsed : null;
}

export function registerWorkspaceRoutes(app: FastifyInstance, pool: Pool): void {
  app.get("/overview/summary", async (request, reply) => {
    if (!request.tenantId || !request.actorId) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });
    try { return reply.code(200).send(await getWorkspaceOverview(pool, request.tenantId)); }
    catch (error) { request.log.error({ err: error }, "Workspace overview failed"); return reply.code(500).send({ error: "OVERVIEW_FAILED" }); }
  });

  app.get("/customers", async (request, reply) => {
    if (!request.tenantId || !request.actorId) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });
    const query = request.query as { search?: string; limit?: string };
    const limit = limitFromQuery(query.limit, 100, 200);
    if (limit === null) return reply.code(400).send({ error: "INVALID_LIMIT", maximum: 200 });
    try {
      return reply.code(200).send(await listWorkspaceCustomers(pool, request.tenantId, {
        search: typeof query.search === "string" ? query.search.slice(0, 120) : "", limit
      }));
    } catch (error) { request.log.error({ err: error }, "Customer directory failed"); return reply.code(500).send({ error: "CUSTOMER_DIRECTORY_FAILED" }); }
  });

  app.get("/customers/:customerId/timeline", async (request, reply) => {
    if (!request.tenantId || !request.actorId) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });
    const params = request.params as { customerId?: string };
    if (!params.customerId || !UUID_PATTERN.test(params.customerId)) return reply.code(400).send({ error: "INVALID_CUSTOMER_ID" });
    try {
      const result = await getCustomerTimeline(pool, request.tenantId, params.customerId);
      return result ? reply.code(200).send(result) : reply.code(404).send({ error: "CUSTOMER_NOT_FOUND" });
    } catch (error) { request.log.error({ err: error }, "Customer timeline failed"); return reply.code(500).send({ error: "CUSTOMER_TIMELINE_FAILED" }); }
  });

  app.get("/context/events", async (request, reply) => {
    if (!request.tenantId || !request.actorId) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });
    const query = request.query as { customerId?: string; sourceSystem?: string; limit?: string };
    if (query.customerId && !UUID_PATTERN.test(query.customerId)) return reply.code(400).send({ error: "INVALID_CUSTOMER_ID" });
    const limit = limitFromQuery(query.limit, 100, 300);
    if (limit === null) return reply.code(400).send({ error: "INVALID_LIMIT", maximum: 300 });
    try {
      return reply.code(200).send(await listWorkspaceEvents(pool, request.tenantId, {
        customerId: query.customerId,
        sourceSystem: typeof query.sourceSystem === "string" ? query.sourceSystem.slice(0, 40) : "",
        limit
      }));
    } catch (error) { request.log.error({ err: error }, "Context event search failed"); return reply.code(500).send({ error: "CONTEXT_EVENTS_FAILED" }); }
  });

  app.get("/context/identity-links", async (request, reply) => {
    if (!request.tenantId || !request.actorId) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });
    const query = request.query as { status?: string };
    const status = query.status ?? "PROPOSED";
    if (!["PROPOSED", "CONFIRMED", "REJECTED", "ALL"].includes(status)) return reply.code(400).send({ error: "INVALID_IDENTITY_LINK_STATUS" });
    try {
      return reply.code(200).send(await listIdentityLinks(
        pool, request.tenantId, status as "PROPOSED" | "CONFIRMED" | "REJECTED" | "ALL"
      ));
    } catch (error) { request.log.error({ err: error }, "Identity provenance listing failed"); return reply.code(500).send({ error: "IDENTITY_LINKS_FAILED" }); }
  });

  app.post("/context/identity-links/:identityLinkId/decision", async (request, reply) => {
    if (!request.tenantId || !request.actorId) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });
    const params = request.params as { identityLinkId?: string };
    const body = request.body as { decision?: unknown } | undefined;
    if (!params.identityLinkId || !UUID_PATTERN.test(params.identityLinkId)) return reply.code(400).send({ error: "INVALID_IDENTITY_LINK_ID" });
    if (body?.decision !== "CONFIRMED" && body?.decision !== "REJECTED") return reply.code(400).send({ error: "INVALID_IDENTITY_DECISION" });
    try {
      const result = await decideIdentityLink(pool, request.tenantId, request.actorId, params.identityLinkId, body.decision as IdentityDecision);
      if (!result) return reply.code(404).send({ error: "IDENTITY_LINK_NOT_FOUND" });
      if ("conflict" in result && result.conflict) return reply.code(409).send({ error: "IDENTITY_LINK_ALREADY_REVIEWED", current_status: result.current_status });
      return reply.code(200).send(result);
    } catch (error) { request.log.error({ err: error }, "Identity link decision failed"); return reply.code(500).send({ error: "IDENTITY_LINK_DECISION_FAILED" }); }
  });

  app.get("/context/memory", async (request, reply) => {
    if (!request.tenantId || !request.actorId) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });
    const query = request.query as { customerId?: string };
    if (query.customerId && !UUID_PATTERN.test(query.customerId)) return reply.code(400).send({ error: "INVALID_CUSTOMER_ID" });
    try { return reply.code(200).send(await listTemporalMemory(pool, request.tenantId, query.customerId)); }
    catch (error) { request.log.error({ err: error }, "Temporal memory listing failed"); return reply.code(500).send({ error: "TEMPORAL_MEMORY_FAILED" }); }
  });

  app.get("/ingestion/quarantine", async (request, reply) => {
    if (!request.tenantId || !request.actorId) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });
    const query = request.query as { limit?: string };
    const limit = limitFromQuery(query.limit, 100, 200);
    if (limit === null) return reply.code(400).send({ error: "INVALID_LIMIT", maximum: 200 });
    try { return reply.code(200).send(await listIngestionQuarantine(pool, request.tenantId, limit)); }
    catch (error) { request.log.error({ err: error }, "Ingestion quarantine listing failed"); return reply.code(500).send({ error: "INGESTION_QUARANTINE_FAILED" }); }
  });

  app.get("/copilot/runs", async (request, reply) => {
    if (!request.tenantId || !request.actorId) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });
    const query = request.query as { limit?: string };
    const limit = limitFromQuery(query.limit, 50, 100);
    if (limit === null) return reply.code(400).send({ error: "INVALID_LIMIT", maximum: 100 });
    try { return reply.code(200).send(await listWorkspaceCopilotRuns(pool, request.tenantId, limit)); }
    catch (error) { request.log.error({ err: error }, "Copilot run listing failed"); return reply.code(500).send({ error: "COPILOT_RUN_LIST_FAILED" }); }
  });
}
