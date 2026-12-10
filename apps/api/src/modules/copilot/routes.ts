import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import {
  advanceCopilotRun, clarifyCopilotRun, investigateCopilotRun, CopilotOwnershipError, CopilotRunNotFoundError,
  createCopilotRun, inspectCopilotRun, InvalidCopilotContractError,
  InvalidCopilotTransitionError, type CopilotAdvanceInput
} from "./service";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const COPILOT_STATES = new Set(["IDLE", "INVESTIGATING", "CLARIFICATION_REQUIRED", "EVIDENCE_READY", "LOW_CONFIDENCE", "ACTION_PREPARED", "APPROVED", "FAILED"]);

function mapError(error: unknown, reply: { code: (status: number) => { send: (value: unknown) => unknown } }): unknown {
  if (error instanceof CopilotRunNotFoundError || error instanceof CopilotOwnershipError) return reply.code(404).send({ error: "COPILOT_RUN_NOT_FOUND" });
  if (error instanceof InvalidCopilotTransitionError) return reply.code(409).send({ error: "INVALID_STATE_TRANSITION", message: error.message });
  if (error instanceof InvalidCopilotContractError) return reply.code(400).send({ error: "COPILOT_CONTRACT_INVALID", details: error.errors });
  return reply.code(500).send({ error: "COPILOT_OPERATION_FAILED" });
}

export function registerCopilotRoutes(app: FastifyInstance, pool: Pool): void {
  app.post("/copilot/runs", async (request, reply) => {
    const tenantId = request.tenantId;
    const actorId = request.actorId;
    const body = request.body as Record<string, unknown> | undefined;
    if (!tenantId || !actorId) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });
    if (!body || typeof body.query_text !== "string" || !body.query_text.trim()) return reply.code(400).send({ error: "INVALID_COPILOT_CREATE_PAYLOAD" });
    const customerId = body.customer_id === undefined || body.customer_id === null ? null : String(body.customer_id);
    if (customerId && !UUID_PATTERN.test(customerId)) return reply.code(400).send({ error: "INVALID_CUSTOMER_ID" });
    if (Object.keys(body).some((key) => !["query_text", "customer_id"].includes(key))) return reply.code(400).send({ error: "UNKNOWN_COPILOT_CREATE_FIELD" });
    try {
      const run = await createCopilotRun(pool, tenantId, actorId, { query_text: body.query_text.trim(), customer_id: customerId });
      return reply.code(201).send(run);
    } catch (error) { request.log.error({ err: error }, "Copilot run creation failed"); return mapError(error, reply); }
  });

  app.get("/copilot/runs/:runId", async (request, reply) => {
    const tenantId = request.tenantId;
    const params = request.params as { runId?: string };
    if (!tenantId || !request.actorId) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });
    if (!params.runId || !UUID_PATTERN.test(params.runId)) return reply.code(400).send({ error: "INVALID_RUN_ID" });
    try { return reply.code(200).send(await inspectCopilotRun(pool, tenantId, params.runId)); }
    catch (error) { return mapError(error, reply); }
  });

  app.post("/copilot/runs/:runId/investigate", async (request, reply) => {
    const tenantId = request.tenantId;
    const actorId = request.actorId;
    const params = request.params as { runId?: string };
    if (!tenantId || !actorId) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });
    if (!params.runId || !UUID_PATTERN.test(params.runId)) return reply.code(400).send({ error: "INVALID_RUN_ID" });
    try {
      return reply.code(200).send(await investigateCopilotRun(pool, tenantId, actorId, params.runId));
    } catch (error) {
      return mapError(error, reply);
    }
  });

  app.post("/copilot/runs/:runId/clarify", async (request, reply) => {
    const tenantId = request.tenantId;
    const actorId = request.actorId;
    const params = request.params as { runId?: string };
    const body = request.body as Record<string, unknown> | undefined;
    if (!tenantId || !actorId) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });
    if (!params.runId || !UUID_PATTERN.test(params.runId) || typeof body?.query_text !== "string") return reply.code(400).send({ error: "INVALID_CLARIFICATION_PAYLOAD" });
    if (Object.keys(body).some((key) => key !== "query_text")) return reply.code(400).send({ error: "UNKNOWN_CLARIFICATION_FIELD" });
    try { return reply.code(200).send(await clarifyCopilotRun(pool, tenantId, actorId, params.runId, body.query_text)); }
    catch (error) { return mapError(error, reply); }
  });

  app.post("/copilot/runs/:runId/advance", async (request, reply) => {
    const tenantId = request.tenantId;
    const actorId = request.actorId;
    const params = request.params as { runId?: string };
    const body = request.body as Record<string, unknown> | undefined;
    if (!tenantId || !actorId) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });
    if (!params.runId || !UUID_PATTERN.test(params.runId) || !body || typeof body.state !== "string" || !COPILOT_STATES.has(body.state)) return reply.code(400).send({ error: "INVALID_COPILOT_ADVANCE_PAYLOAD" });
    const allowed = new Set(["state", "clarification_prompt", "observed_facts", "inferred_signals", "unknown_gaps", "confidence", "recommendation_id", "error_detail"]);
    if (Object.keys(body).some((key) => !allowed.has(key))) return reply.code(400).send({ error: "UNKNOWN_COPILOT_ADVANCE_FIELD" });
    if (body.recommendation_id !== undefined && body.recommendation_id !== null && (typeof body.recommendation_id !== "string" || !UUID_PATTERN.test(body.recommendation_id))) return reply.code(400).send({ error: "INVALID_RECOMMENDATION_ID" });
    try { return reply.code(200).send(await advanceCopilotRun(pool, tenantId, actorId, params.runId, body as unknown as CopilotAdvanceInput)); }
    catch (error) { return mapError(error, reply); }
  });
}
