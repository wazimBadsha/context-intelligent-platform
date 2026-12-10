import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

declare module "fastify" {
  interface FastifyRequest {
    tenantId?: string;
    actorId?: string;
  }
}

export function isTenantUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

export async function tenantContextMiddleware(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const tenantHeader = request.headers["x-tenant-id"];
  if (typeof tenantHeader !== "string" || !isTenantUuid(tenantHeader)) {
    reply.code(400).send({ error: "INVALID_TENANT_CONTEXT", message: "A valid x-tenant-id UUID is required." });
    return;
  }

  request.tenantId = tenantHeader;
  const actorHeader = request.headers["x-actor-id"];
  request.actorId = typeof actorHeader === "string" && actorHeader.trim()
    ? actorHeader.trim().slice(0, 128)
    : "api";
}

export function registerTenantContext(app: FastifyInstance): void {
  app.addHook("preHandler", async (request, reply) => {
    if (request.url.split("?")[0] === "/healthz") {
      return;
    }
    await tenantContextMiddleware(request, reply);
  });
}

/**
 * Every application operation against tenant-owned tables must run through this helper.
 * SET LOCAL is transaction-scoped and resets automatically on COMMIT or ROLLBACK.
 */
export async function withTenantTransaction<T>(
  pool: Pool,
  tenantId: string,
  work: (client: PoolClient) => Promise<T>
): Promise<T> {
  if (!isTenantUuid(tenantId)) {
    throw new Error("Invalid tenant UUID.");
  }

  const client = await pool.connect();
  let transactionStarted = false;

  try {
    await client.query("BEGIN");
    transactionStarted = true;
    await client.query("SET LOCAL app.current_tenant_id = '" + tenantId + "'");
    const result = await work(client);
    await client.query("COMMIT");
    transactionStarted = false;
    return result;
  } catch (error) {
    if (transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Preserve the original database or application error.
      }
    }
    throw error;
  } finally {
    client.release();
  }
}
