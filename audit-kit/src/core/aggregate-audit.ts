import { setTimeout as delay } from "node:timers/promises";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import type { AggregatorOptions, AggregationResult } from "./types.js";
import { assertSchemaName, qualifyAuditSchema, renderAuditSql } from "./sql-template.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SQL_DIR = path.resolve(__dirname, "../sql");
const MAX_TIMER_MS = 2_147_483_647;

async function ensureSchema(pool: Pick<pg.Pool, "query">, auditSchema: string): Promise<void> {
  assertSchemaName(auditSchema);
  const sqlPath = path.join(SQL_DIR, "aggregated-log.sql");
  const sql = renderAuditSql(fs.readFileSync(sqlPath, "utf8"), auditSchema);
  await pool.query(sql);
}

export async function aggregateOnce(
  pool: pg.Pool,
  auditSchema = "audit"
): Promise<AggregationResult> {
  const schema = qualifyAuditSchema(auditSchema);
  const { rows } = await pool.query<{ aggregated: string; deleted: string }>(
    `SELECT * FROM ${schema}.aggregate_audit_log()`
  );
  const result = rows[0];
  if (!result) throw new Error("aggregate_audit_log() returned no result row");
  return {
    aggregated: Number(result.aggregated),
    deleted: Number(result.deleted),
  };
}

export async function startAggregator(options: AggregatorOptions): Promise<void> {
  const {
    databaseUrl,
    intervalMs = 60_000,
    auditSchema = "audit",
    once = false,
    signal,
    onError,
  } = options;

  assertSchemaName(auditSchema);
  if (!once && (!Number.isSafeInteger(intervalMs) || intervalMs < 1 || intervalMs > MAX_TIMER_MS)) {
    throw new Error(`intervalMs must be an integer between 1 and ${MAX_TIMER_MS}`);
  }

  const pool = new pg.Pool({ connectionString: databaseUrl });
  const reportError = (error: unknown) => {
    if (onError) onError(error);
    else console.error(`[${new Date().toISOString()}] Aggregation error:`, error);
  };
  pool.on("error", reportError);

  try {
    if (signal?.aborted) return;
    await ensureSchema(pool, auditSchema);
    console.log(`Aggregator started, interval ${once ? "once" : `${intervalMs} ms`}.`);

    if (once) {
      const result = await aggregateOnce(pool, auditSchema);
      if (result.aggregated > 0 || result.deleted > 0) {
        console.log(
          `[${new Date().toISOString()}] aggregated=${result.aggregated} deleted=${result.deleted}`
        );
      }
      return;
    }

    while (!signal?.aborted) {
      const started = Date.now();
      try {
        const result = await aggregateOnce(pool, auditSchema);
        if (result.aggregated > 0 || result.deleted > 0) {
          console.log(
            `[${new Date().toISOString()}] aggregated=${result.aggregated} deleted=${result.deleted}`
          );
        }
      } catch (error) {
        if (signal?.aborted) break;
        reportError(error);
      }

      const remaining = Math.max(0, intervalMs - (Date.now() - started));
      if (signal && remaining > 0) {
        try {
          await delay(remaining, undefined, { signal });
        } catch (error) {
          if (!(error instanceof Error && error.name === "AbortError")) throw error;
        }
      } else if (remaining > 0) {
        await delay(remaining);
      }
    }
  } finally {
    await pool.end();
  }
}

/** Starts a continuous worker and returns immediately with a graceful stop handle. */
export async function startAggregatorInBackground(
  options: Omit<AggregatorOptions, "once" | "signal">
): Promise<() => Promise<void>> {
  const { databaseUrl, intervalMs = 60_000, auditSchema = "audit", onError } = options;

  assertSchemaName(auditSchema);
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1 || intervalMs > MAX_TIMER_MS) {
    throw new Error(`intervalMs must be an integer between 1 and ${MAX_TIMER_MS}`);
  }

  const pool = new pg.Pool({ connectionString: databaseUrl });
  const controller = new AbortController();
  const reportError = (error: unknown) => {
    if (onError) onError(error);
    else console.error(`[${new Date().toISOString()}] Aggregation error:`, error);
  };
  pool.on("error", reportError);

  try {
    await ensureSchema(pool, auditSchema);
  } catch (error) {
    await pool.end();
    throw error;
  }

  console.log(`Aggregator started, interval ${intervalMs} ms.`);
  const worker = (async () => {
    while (!controller.signal.aborted) {
      const started = Date.now();
      try {
        const result = await aggregateOnce(pool, auditSchema);
        if (result.aggregated > 0 || result.deleted > 0) {
          console.log(
            `[${new Date().toISOString()}] aggregated=${result.aggregated} deleted=${result.deleted}`
          );
        }
      } catch (error) {
        if (controller.signal.aborted) break;
        reportError(error);
      }

      const remaining = Math.max(0, intervalMs - (Date.now() - started));
      if (remaining > 0) {
        try {
          await delay(remaining, undefined, { signal: controller.signal });
        } catch (error) {
          if (!(error instanceof Error && error.name === "AbortError")) throw error;
        }
      }
    }
  })();

  let stopPromise: Promise<void> | undefined;
  return () => {
    if (!stopPromise) {
      controller.abort();
      stopPromise = (async () => {
        try {
          await worker;
          const result = await aggregateOnce(pool, auditSchema);
          if (result.aggregated > 0 || result.deleted > 0) {
            console.log(
              `[${new Date().toISOString()}] aggregated=${result.aggregated} deleted=${result.deleted}`
            );
          }
        } finally {
          await pool.end();
        }
      })();
    }
    return stopPromise;
  };
}
