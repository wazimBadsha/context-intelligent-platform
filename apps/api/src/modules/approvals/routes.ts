import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import {
  ApprovalActorMismatchError,
  ApprovalConflictError,
  ApprovalContractError,
  ApprovalNotFoundError,
  reviewRecommendation
} from "./service";
import type { ActionApprovalPayload } from "./contract";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function registerApprovalRoutes(app: FastifyInstance, pool: Pool): void {
  app.post("/recommendations/:recommendationId/approval", async (request, reply) => {
    const tenantId = request.tenantId;
    const actorId = request.actorId;
    const params = request.params as { recommendationId?: string };
    const body = request.body as Record<string, unknown> | undefined;

    if (!tenantId || !actorId) return reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });
    if (!params.recommendationId || !UUID_PATTERN.test(params.recommendationId)) {
      return reply.code(400).send({ error: "INVALID_RECOMMENDATION_ID" });
    }
    if (!body || body.recommendation_id !== params.recommendationId) {
      return reply.code(400).send({ error: "RECOMMENDATION_ID_MISMATCH" });
    }

    try {
      const result = await reviewRecommendation(
        pool,
        tenantId,
        actorId,
        body as unknown as ActionApprovalPayload
      );
      if ("expired" in result && result.expired) {
        return reply.code(409).send({ error: "RECOMMENDATION_EXPIRED", status: "EXPIRED" });
      }
      return reply.code(200).send(result);
    } catch (error) {
      if (error instanceof ApprovalNotFoundError) {
        return reply.code(404).send({ error: "RECOMMENDATION_NOT_FOUND" });
      }
      if (error instanceof ApprovalActorMismatchError) {
        return reply.code(403).send({ error: "REVIEWER_ID_MISMATCH", message: error.message });
      }
      if (error instanceof ApprovalConflictError) {
        return reply.code(409).send({ error: "APPROVAL_CONFLICT", message: error.message });
      }
      if (error instanceof ApprovalContractError) {
        return reply.code(400).send({ error: "ACTION_APPROVAL_CONTRACT_INVALID", details: error.errors });
      }
      request.log.error({ err: error }, "Approval decision failed");
      return reply.code(500).send({ error: "APPROVAL_DECISION_FAILED" });
    }
  });
}
