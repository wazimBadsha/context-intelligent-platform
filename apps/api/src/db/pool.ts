import pg from "pg";
import type { Pool } from "pg";

export function createAppPool(
  connectionString: string | undefined = process.env.APP_DATABASE_URL
): Pool {
  if (!connectionString) {
    throw new Error("APP_DATABASE_URL is required; the API must never use an administrative database URL.");
  }

  return new pg.Pool({
    connectionString,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    application_name: "context-intelligence-api"
  });
}

export async function assertAppUserRole(pool: Pool): Promise<void> {
  const result = await pool.query<{ role: string; is_superuser: boolean }>(
    \`SELECT current_user AS role, COALESCE(rolsuper, false) AS is_superuser
       FROM pg_roles
      WHERE rolname = current_user\`
  );
  const current = result.rows[0];

  if (!current || current.role !== "app_user" || current.is_superuser) {
    throw new Error("Unsafe database role. API connections must use non-superuser app_user.");
  }
}
