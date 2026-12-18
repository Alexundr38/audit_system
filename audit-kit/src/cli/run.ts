#!/usr/bin/env node
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import { startAudit, stopAudit } from "../core/start-audit.js";

const program = new Command();

program
  .name("audit-run")
  .description("Install audit triggers and run the log aggregator")
  .requiredOption("-c, --config <path>", "Path to audit config JSON file")
  .option("-d, --database-url <url>", "PostgreSQL connection string", process.env.DATABASE_URL)
  .option("-s, --source-schema <schema>", "Source schema name", "public")
  .option("-a, --audit-schema <schema>", "Audit schema name", "audit")
  .option("-i, --interval <ms>", "Aggregation interval in milliseconds", "60000")
  .parse();

const opts = program.opts();

if (!opts.databaseUrl) {
  console.error("Error: --database-url is required (or set DATABASE_URL env var)");
  process.exit(1);
}

const configPath = path.resolve(opts.config);
if (!fs.existsSync(configPath)) {
  console.error(`Error: Config file not found: ${configPath}`);
  process.exit(1);
}

let config;
try {
  config = JSON.parse(fs.readFileSync(configPath, "utf8"));
} catch (error) {
  console.error("Error: Failed to parse config file:", error);
  process.exit(1);
}

const controller = new AbortController();
const stop = () => controller.abort();
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
const stopped = new Promise<void>((resolve) => {
  if (controller.signal.aborted) resolve();
  else controller.signal.addEventListener("abort", () => resolve(), { once: true });
});

let session;
try {
  session = await startAudit({
    databaseUrl: opts.databaseUrl,
    config,
    sourceSchema: opts.sourceSchema,
    auditSchema: opts.auditSchema,
    intervalMs: Number(opts.interval),
  });
  await stopped;
  await stopAudit(session);
} catch (error) {
  console.error("Fatal:", error);
  process.exitCode = 1;
} finally {
  process.removeListener("SIGINT", stop);
  process.removeListener("SIGTERM", stop);
}
