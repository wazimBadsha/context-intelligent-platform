import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_TOKEN_LIFETIME_SECONDS = 60 * 60;

declare module "fastify" {
  interface FastifyRequest {
    tenantId?: string;
    actorId?: string;
  }
}

interface VerifiedTenantClaims {
  tenantId: string;
  actorId: string;
}

function tenantJwtSecret(): Buffer {
  const secret = process.env.JWT_SECRET;
  if (!secret || Buffer.byteLength(secret, "utf8") < 32) {
    throw new Error("JWT_SECRET must be configured with at least 32 bytes.");
  }
  return Buffer.from(secret, "utf8");
}

export function assertTenantAuthConfiguration(): void {
  tenantJwtSecret();
}

export function isTenantUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

function decodeJwtSegment(segment: string): Record<string, unknown> | null {
  try {
    const decoded: unknown = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) return null;
    return decoded as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Tenant ownership is sourced only from a cryptographically verified JWT claim.
 * x-tenant-id and x-actor-id are deliberately ignored because callers can forge them.
 */
function verifyTenantToken(token: string): VerifiedTenantClaims | null {
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((part) => !part)) return null;

  const header = decodeJwtSegment(parts[0]);
  const claims = decodeJwtSegment(parts[1]);
  if (!header || !claims || header.alg !== "HS256" || header.typ !== "JWT") return null;

  let suppliedSignature: Buffer;
  try {
    suppliedSignature = Buffer.from(parts[2], "base64url");
  } catch {
    return null;
  }

  const expectedSignature = createHmac("sha256", tenantJwtSecret())
    .update(parts[0] + "." + parts[1])
    .digest();

  if (
    suppliedSignature.length !== expectedSignature.length ||
    !timingSafeEqual(suppliedSignature, expectedSignature)
  ) {
    return null;
  }

  const now = Math.floor(Date.now() / 1000);
  const issuedAt = claims.iat;
  const expiresAt = claims.exp;
  const notBefore = claims.nbf;

  if (
    typeof issuedAt !== "number" ||
    !Number.isSafeInteger(issuedAt) ||
    issuedAt > now + 30 ||
    typeof expiresAt !== "number" ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= now ||
    expiresAt <= issuedAt ||
    expiresAt - issuedAt > MAX_TOKEN_LIFETIME_SECONDS
  ) {
    return null;
  }

  if (typeof notBefore === "number" && (!Number.isSafeInteger(notBefore) || notBefore > now)) {
    return null;
  }

  const configuredIssuer = process.env.JWT_ISSUER;
  if (configuredIssuer && claims.iss !== configuredIssuer) return null;

  const configuredAudience = process.env.JWT_AUDIENCE;
  if (configuredAudience) {
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!audiences.includes(configuredAudience)) return null;
  }

  const tenantId = claims.tenant_id;
  const actorId = claims.sub;
  if (
    typeof tenantId !== "string" ||
    !isTenantUuid(tenantId) ||
    typeof actorId !== "string" ||
    !actorId.trim() ||
    actorId.length > 128
  ) {
    return null;
  }

  return { tenantId, actorId: actorId.trim() };
}

export async function tenantContextMiddleware(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const authorization = request.headers.authorization;
  if (typeof authorization !== "string" || !authorization.startsWith("Bearer ")) {
    reply.code(401).send({
      error: "AUTHENTICATION_REQUIRED",
      message: "A signed bearer token with a tenant claim is required."
    });
    return;
  }

  let claims: VerifiedTenantClaims | null;
  try {
    claims = verifyTenantToken(authorization.slice("Bearer ".length));
  } catch {
    claims = null;
  }

  if (!claims) {
    reply.code(401).send({ error: "INVALID_TENANT_TOKEN" });
    return;
  }

  request.tenantId = claims.tenantId;
  request.actorId = claims.actorId;
}

export function registerTenantContext(app: FastifyInstance): void {
  app.addHook("preHandler", async (request, reply) => {
    if (request.url.split("?")[0] === "/healthz") return;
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
  if (!isTenantUuid(tenantId)) throw new Error("Invalid tenant UUID.");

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
