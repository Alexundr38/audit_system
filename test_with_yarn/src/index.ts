import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { setupAudit, startAggregator } from "postgres-audit-kit";

const { Pool } = pg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.resolve(__dirname, "..", "audit-config.json");

const DATABASE_URL = process.env.DATABASE_URL!;
const AGGREGATE_INTERVAL_MS = Number(process.env.AGGREGATE_INTERVAL_MS ?? 60_000);

async function main(): Promise<void> {
  const pool = new Pool({ connectionString: DATABASE_URL });

  const auditConfig = JSON.parse(
    fs.readFileSync(CONFIG_PATH, "utf8")
  );

  await setupAudit({
    databaseUrl: DATABASE_URL,
    config: auditConfig,
    sourceSchema: "public",
    auditSchema: "audit",
  });

  startAggregator({
    databaseUrl: DATABASE_URL,
    intervalMs: AGGREGATE_INTERVAL_MS,
    auditSchema: "audit",
  }).catch(console.error);

  // бизнес-логика
  await pool.query("SELECT 1");
  console.log("App started with audit enabled.");
  await new Promise(() => {});
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});