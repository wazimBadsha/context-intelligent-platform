import "server-only";
import { createHmac } from "node:crypto";

export const DEMO_COOKIE_NAME = "ci_demo_session";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type DemoTenantKey = "A" | "B";

function configuredTenantIds(): Record<DemoTenantKey, string> {
  const values = {
    A: process.env.DEMO_TENANT_A_ID ?? "20000000-0000-4000-8000-000000000001",
    B: process.env.DEMO_TENANT_B_ID ?? "20000000-0000-4000-8000-000000000002"
  };
  if (!UUID_PATTERN.test(values.A) || !UUID_PATTERN.test(values.B) || values.A === values.B) {
    throw new Error("The two demo tenant IDs must be distinct UUIDs.");
  }
  return values;
}

export function resolveDemoTenant(key: unknown): { key: DemoTenantKey; id: string; label: string } {
  if (key !== "A" && key !== "B") throw new Error("Select Tenant A or Tenant B.");
  const ids = configuredTenantIds();
  return { key, id: ids[key], label: key === "A" ? "Synthetic Store A" : "Synthetic Store B" };
}

export function isDemoModeEnabled(): boolean {
  return process.env.DEMO_MODE === "true";
}

export function getDemoActorId(): string {
  const actorId = (process.env.DEMO_ACTOR_ID ?? "demo-owner").trim();
  if (!actorId || actorId.length > 128) throw new Error("DEMO_ACTOR_ID must contain 1-128 characters.");
  return actorId;
}

export function createDemoSessionJwt(tenantId: string): string {
  const secret = process.env.JWT_SECRET;
  if (!secret || Buffer.byteLength(secret, "utf8") < 32) {
    throw new Error("JWT_SECRET must contain at least 32 bytes.");
  }
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    tenant_id: tenantId,
    sub: getDemoActorId(),
    iat: now,
    exp: now + 3600
  })).toString("base64url");
  const unsigned = header + "." + payload;
  const signature = createHmac("sha256", secret).update(unsigned).digest("base64url");
  return unsigned + "." + signature;
}
