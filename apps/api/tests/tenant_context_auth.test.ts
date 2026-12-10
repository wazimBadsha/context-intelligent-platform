import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { buildApp } from "../src/app";
import { withTenantTransaction } from "../src/middleware/tenantContext";
import { createTestContext, createTestTenantToken } from "./helpers";

const contextPromise = createTestContext();
after(async () => (await contextPromise).cleanup());

test("tenant scope comes from verified JWT claims, never caller-controlled tenant headers", async () => {
  const context = await contextPromise;
  const tenantA = await context.createTenant("RLS Tenant A");
  const tenantB = await context.createTenant("RLS Tenant B");
  const customerB = randomUUID();

  await withTenantTransaction(context.appPool, tenantB, async (client) => {
    await client.query(
      "INSERT INTO customers (id, tenant_id, display_name, consent_status) " +
      "VALUES ($1, $2, 'Tenant B Protected Customer', 'GRANTED')",
      [customerB, tenantB]
    );
  });

  const app = await buildApp({ pool: context.appPool, storage: context.storage });
  try {
    const path = "/customers/" + customerB + "/consent";

    const unsigned = await app.inject({
      method: "POST",
      url: path,
      headers: { "x-tenant-id": tenantB },
      payload: { status: "REVOKED" }
    });
    assert.equal(unsigned.statusCode, 401, "unsigned caller-controlled tenant headers must be rejected");

    const attemptedTenantSwitch = await app.inject({
      method: "POST",
      url: path,
      headers: {
        authorization: "Bearer " + createTestTenantToken(tenantA, "tenant-a-actor"),
        "x-tenant-id": tenantB
      },
      payload: { status: "REVOKED" }
    });
    assert.equal(attemptedTenantSwitch.statusCode, 404, "Tenant A claims must not access Tenant B customers");

    const validTenantRequest = await app.inject({
      method: "POST",
      url: path,
      headers: {
        authorization: "Bearer " + createTestTenantToken(tenantB, "tenant-b-privacy-reviewer"),
        "x-tenant-id": tenantA
      },
      payload: { status: "REVOKED" }
    });
    assert.equal(validTenantRequest.statusCode, 200, validTenantRequest.body);

    await withTenantTransaction(context.appPool, tenantB, async (client) => {
      const customer = await client.query<{ consent_status: string }>(
        "SELECT consent_status FROM customers WHERE id = $1",
        [customerB]
      );
      assert.equal(customer.rows[0]?.consent_status, "REVOKED");
    });
  } finally {
    await app.close();
  }
});
