import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import {
  ActionConflictError,
  ActionIdempotencyConflictError,
  ActionRecommendationNotFoundError,
  executeApprovedRecommendation,
  getAttributionSummary,
  measureTenantOutcomes
} from "./service";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function registerActionRoutes(app: FastifyInstance, pool: Pool): void {
  app.post("/recommendations/:recommendationId/execute", async (request, reply) => {
    const tenantId = request.tenantId;
    const actorId = request.actorId;
    const params = request.params as { recommendationId?: string };
    const headerKey = request.headers["idempotency-key"];
    const body = request.body as { idempotency_key?: unknown } | undefined;
    const key = typeof headerKey === "string" ? headerKey : body?.idempotency_key;

    if (!tenantId || !actorId) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });
    if (!params.recommendationId || !UUID_PATTERN.test(params.recommendationId)) {
      return reply.code(400).send({ error: "INVALID_RECOMMENDATION_ID" });
    }
    if (typeof key !== "string" || !key.trim() || key.length > 200) {
      return reply.code(400).send({ error: "IDEMPOTENCY_KEY_REQUIRED" });
    }

    try {
      const result = await executeApprovedRecommendation(
        pool, tenantId, actorId, params.recommendationId, key
      );
      if (result.kind === "blocked") {
        return reply.code(result.statusCode).send({
          error: result.error,
          message: result.message
        });
      }
      return reply.code(result.kind === "replayed" ? 200 : 201).send({
        ...result.outcome,
        idempotent_replay: result.kind === "replayed"
      });
    } catch (error) {
      if (error instanceof ActionRecommendationNotFoundError) {
        return reply.code(404).send({ error: "RECOMMENDATION_NOT_FOUND" });
      }
      if (error instanceof ActionIdempotencyConflictError || error instanceof ActionConflictError) {
        return reply.code(409).send({ error: "ACTION_CONFLICT", message: error.message });
      }
      request.log.error({ err: error }, "Action execution failed");
      return reply.code(500).send({ error: "ACTION_EXECUTION_FAILED" });
    }
  });

  app.post("/actions/outcomes/measure", async (request, reply) => {
    const tenantId = request.tenantId;
    if (!tenantId) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });
    try {
      return reply.code(200).send(await measureTenantOutcomes(pool, tenantId));
    } catch (error) {
      request.log.error({ err: error }, "Outcome measurement failed");
      return reply.code(500).send({ error: "OUTCOME_MEASUREMENT_FAILED" });
    }
  });

  app.get("/attribution/summary", async (request, reply) => {
    const tenantId = request.tenantId;
    if (!tenantId) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });
    try {
      return reply.code(200).send(await getAttributionSummary(pool, tenantId));
    } catch (error) {
      request.log.error({ err: error }, "Attribution summary failed");
      return reply.code(500).send({ error: "ATTRIBUTION_SUMMARY_FAILED" });
    }
  });
}
