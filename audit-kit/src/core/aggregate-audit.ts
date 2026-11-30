import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import type { AggregatorOptions, AggregationResult } from "./types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SQL_DIR = path.resolve(__dirname, "../sql");

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function ensureSchema(pool: pg.Pool, auditSchema: string): Promise<void> {
  const sqlPath = path.join(SQL_DIR, "aggregated-log.sql");
  let sql = fs.readFileSync(sqlPath, "utf8");

  // Replace hardcoded 'audit' schema with the configured one
  if (auditSchema !== "audit") {
    sql = sql.replace(/CREATE SCHEMA IF NOT EXISTS audit;/g,
                      `CREATE SCHEMA IF NOT EXISTS ${auditSchema};`);
    sql = sql.replace(/\baudit\./g, `${auditSchema}.`);
  }

  await pool.query(sql);
}

export async function aggregateOnce(
  pool: pg.Pool,
  auditSchema: string = "audit"
): Promise<AggregationResult> {
  const { rows } = await pool.query<{ aggregated: string; deleted: string }>(
    `SELECT * FROM ${auditSchema}.aggregate_audit_log()`
  );
  const { aggregated, deleted } = rows[0];
  return {
    aggregated: Number(aggregated),
    deleted: Number(deleted),
  };
}

export async function startAggregator(options: AggregatorOptions): Promise<void> {
  const {
    databaseUrl,
    intervalMs = 60_000,
    auditSchema = "audit",
    once = false,
  } = options;

  const pool = new pg.Pool({ connectionString: databaseUrl });

  console.log(`Aggregator started, interval ${intervalMs} ms.`);
  await ensureSchema(pool, auditSchema);

  const runOnce = async () => {
    const started = Date.now();
    try {
      const result = await aggregateOnce(pool, auditSchema);
      if (result.aggregated > 0 || result.deleted > 0) {
        console.log(
          `[${new Date().toISOString()}] aggregated=${result.aggregated} deleted=${result.deleted}`
        );
      }
    } catch (err) {
      console.error(`[${new Date().toISOString()}] Aggregation error:`, err);
    }
    const elapsed = Date.now() - started;
    return elapsed;
  };

  if (once) {
    await runOnce();
    await pool.end();
    return;
  }

  // Graceful shutdown
  let running = true;
  const shutdown = async () => {
    console.log("Shutting down aggregator...");
    running = false;
    await pool.end();
    process.exit(0);
  };

  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, shutdown);
  }

  while (running) {
    const elapsed = await runOnce();
    if (running) {
      await sleep(Math.max(0, intervalMs - elapsed));
    }
  }
}