import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import {
  CustomerNotFoundError,
  InvalidConsentTransitionError,
  updateCustomerConsent,
  type ConsentStatus
} from "./service";

const CONSENT_STATUSES = new Set<ConsentStatus>([
  "GRANTED", "REVOKED", "ERASURE_REQUESTED", "ERASED"
]);

export function registerGovernanceRoutes(app: FastifyInstance, pool: Pool): void {
  app.post("/customers/:customerId/consent", async (request, reply) => {
    const tenantId = request.tenantId;
    const actorId = request.actorId ?? "api";
    const params = request.params as { customerId?: string };
    const body = request.body as { status?: unknown } | undefined;

    if (!tenantId || !params.customerId || !/^[0-9a-f-]{36}$/i.test(params.customerId)) {
      return reply.code(400).send({ error: "INVALID_CUSTOMER_ID" });
    }
    if (typeof body?.status !== "string" || !CONSENT_STATUSES.has(body.status as ConsentStatus)) {
      return reply.code(400).send({
        error: "INVALID_CONSENT_STATUS",
        allowed: Array.from(CONSENT_STATUSES)
      });
    }

    try {
      const result = await updateCustomerConsent(
        pool, tenantId, params.customerId, body.status as ConsentStatus, actorId
      );
      return reply.code(200).send(result);
    } catch (error) {
      if (error instanceof CustomerNotFoundError) {
        return reply.code(404).send({ error: "CUSTOMER_NOT_FOUND" });
      }
      if (error instanceof InvalidConsentTransitionError) {
        return reply.code(409).send({ error: "INVALID_CONSENT_TRANSITION", message: error.message });
      }
      request.log.error({ err: error }, "Consent update failed");
      return reply.code(500).send({ error: "CONSENT_UPDATE_FAILED" });
    }
  });
}
