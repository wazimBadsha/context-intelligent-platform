import Fastify, { type FastifyInstance } from "fastify";
import multipart from "@fastify/multipart";
import type { Pool } from "pg";
import { assertAppUserRole } from "./db/pool";
import { assertTenantAuthConfiguration, registerTenantContext } from "./middleware/tenantContext";
import { registerIngestionRoutes } from "./modules/ingestion/routes";
import type { RawUploadStorage } from "./modules/ingestion/storage";
import { registerGovernanceRoutes } from "./modules/governance/routes";
import { registerCopilotRoutes } from "./modules/copilot/routes";
import { registerRecommendationRoutes } from "./modules/recommendations/routes";
import { registerApprovalRoutes } from "./modules/approvals/routes";
import { registerActionRoutes } from "./modules/actions/routes";
import { registerWorkspaceRoutes } from "./modules/workspace/routes";

export async function buildApp(dependencies: { pool: Pool; storage: RawUploadStorage }): Promise<FastifyInstance> {
  assertTenantAuthConfiguration();
  await assertAppUserRole(dependencies.pool);
  const app = Fastify({ logger: false, bodyLimit: 22 * 1024 * 1024 });
  await app.register(multipart, { limits: { fileSize: 20 * 1024 * 1024, files: 1, fields: 8 } });
  app.get("/healthz", async () => ({ status: "ok" }));
  registerTenantContext(app);
  registerIngestionRoutes(app, dependencies);
  registerGovernanceRoutes(app, dependencies.pool);
  registerCopilotRoutes(app, dependencies.pool);
  registerRecommendationRoutes(app, dependencies.pool);
  registerApprovalRoutes(app, dependencies.pool);
  registerActionRoutes(app, dependencies.pool);
  registerWorkspaceRoutes(app, dependencies.pool);
  return app;
}
