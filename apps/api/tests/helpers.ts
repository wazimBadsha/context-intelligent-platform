import { createHmac } from "node:crypto";
import type { Pool } from "pg";
import { createAppPool, assertAppUserRole } from "../src/db/pool";
import { LocalS3CompatibleStorage } from "../src/modules/ingestion/storage";
import { withTenantTransaction } from "../src/middleware/tenantContext";

const TENANTS: Record<string, string> = {
  "RLS Tenant A": "10000000-0000-4000-8000-000000000001",
  "RLS Tenant B": "10000000-0000-4000-8000-000000000002",
  "Ingestion Tenant": "10000000-0000-4000-8000-000000000010",
  "Identity Tenant": "10000000-0000-4000-8000-000000000011",
  "DPDP Tenant": "10000000-0000-4000-8000-000000000012",
  "Phase3 Approval Tenant": "30000000-0000-4000-8000-000000000001",
  "Phase3 Action Tenant": "30000000-0000-4000-8000-000000000002",
  "Phase3 Attribution Tenant": "30000000-0000-4000-8000-000000000003",
  "Phase3 Isolation Tenant A": "30000000-0000-4000-8000-000000000004",
  "Phase3 Isolation Tenant B": "30000000-0000-4000-8000-000000000005",
  "Phase3 Erasure Tenant": "30000000-0000-4000-8000-000000000006"
};

export interface TestContext {
  appPool: Pool;
  storage: LocalS3CompatibleStorage;
  createTenant(name: string): Promise<string>;
  cleanup(): Promise<void>;
}

export async function createTestContext(): Promise<TestContext> {
  const appPool = createAppPool();
  const storage = new LocalS3CompatibleStorage({
    endpoint: process.env.S3_ENDPOINT ?? "http://localhost:4566"
  });
  await assertAppUserRole(appPool);

  return {
    appPool,
    storage,
    async createTenant(name: string): Promise<string> {
      const id = TENANTS[name];
      if (!id) throw new Error("No CI-preseeded tenant fixture configured for " + name);
      await withTenantTransaction(appPool, id, async (client) => {
        const result = await client.query("SELECT id FROM tenants WHERE id = $1", [id]);
        if (result.rowCount !== 1) {
          throw new Error("Tenant fixture " + name + " was not provisioned by the database bootstrap.");
        }
      });
      return id;
    },
    async cleanup(): Promise<void> {
      storage.close();
      await appPool.end();
    }
  };
}

export function createTestTenantToken(tenantId: string, actorId = "integration-test-actor"): string {
  const secret = process.env.JWT_SECRET;
  if (!secret || Buffer.byteLength(secret, "utf8") < 32) {
    throw new Error("JWT_SECRET must be configured for integration tests.");
  }

  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    tenant_id: tenantId,
    sub: actorId,
    iat: now,
    exp: now + 600
  })).toString("base64url");
  const unsigned = header + "." + payload;
  const signature = createHmac("sha256", secret).update(unsigned).digest("base64url");
  return unsigned + "." + signature;
}

export function buildMultipartBody(
  boundary: string,
  fields: Record<string, string>,
  file: { fieldName: string; filename: string; contentType: string; content: Buffer }
): Buffer {
  const parts: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(Buffer.from(
      "--" + boundary + "\r\n" +
      'Content-Disposition: form-data; name="' + name + '"\r\n\r\n' +
      value + "\r\n",
      "utf8"
    ));
  }

  parts.push(Buffer.from(
    "--" + boundary + "\r\n" +
    'Content-Disposition: form-data; name="' + file.fieldName + '"; filename="' + file.filename + '"\r\n' +
    "Content-Type: " + file.contentType + "\r\n\r\n",
    "utf8"
  ));
  parts.push(file.content);
  parts.push(Buffer.from("\r\n--" + boundary + "--\r\n", "utf8"));
  return Buffer.concat(parts);
}
