import { buildApp } from "./app";
import { createAppPool } from "./db/pool";
import { LocalS3CompatibleStorage } from "./modules/ingestion/storage";

async function main(): Promise<void> {
  const pool = createAppPool();
  const storage = new LocalS3CompatibleStorage();
  const app = await buildApp({ pool, storage });

  app.addHook("onClose", async () => {
    storage.close();
    await pool.end();
  });

  const port = Number(process.env.PORT ?? "3000");
  await app.listen({ host: "0.0.0.0", port });
}

main().catch((error: unknown) => {
  process.stderr.write((error instanceof Error ? error.stack : String(error)) + "\n");
  process.exit(1);
});
