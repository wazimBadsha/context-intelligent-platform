import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import {
  inspectRecommendation,
  listActionableRecommendations,
  RecommendationNotFoundError
} from "./service";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function registerRecommendationRoutes(app: FastifyInstance, pool: Pool): void {
  app.get("/recommendations", async (request, reply) => {
    const tenantId = request.tenantId;
    const actorId = request.actorId;
    if (!tenantId || !actorId) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });

    const query = request.query as { limit?: string };
    const parsedLimit = query.limit === undefined ? 100 : Number(query.limit);
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 200) {
      return reply.code(400).send({ error: "INVALID_LIMIT", maximum: 200 });
    }
    try {
      return reply.code(200).send(await listActionableRecommendations(pool, tenantId, actorId, parsedLimit));
    } catch (error) {
      request.log.error({ err: error }, "Recommendation queue read failed");
      return reply.code(500).send({ error: "RECOMMENDATION_QUEUE_FAILED" });
    }
  });

  app.get("/recommendations/:recommendationId", async (request, reply) => {
    const tenantId = request.tenantId;
    const params = request.params as { recommendationId?: string };
    if (!tenantId || !params.recommendationId || !UUID_PATTERN.test(params.recommendationId)) {
      return reply.code(400).send({ error: "INVALID_RECOMMENDATION_ID" });
    }
    try {
      return reply.code(200).send(await inspectRecommendation(pool, tenantId, params.recommendationId));
    } catch (error) {
      if (error instanceof RecommendationNotFoundError) {
        return reply.code(404).send({ error: "RECOMMENDATION_NOT_FOUND" });
      }
      request.log.error({ err: error }, "Recommendation inspection failed");
      return reply.code(500).send({ error: "RECOMMENDATION_INSPECTION_FAILED" });
    }
  });
}
