#!/usr/bin/env node
import "dotenv/config";
import { Command } from "commander";
import { startAggregator } from "../core/aggregate-audit.js";

const program = new Command();

program
  .name("audit-aggregate")
  .description("Run audit log aggregator")
  .option(
    "-d, --database-url <url>",
    "PostgreSQL connection string",
    process.env.DATABASE_URL
  )
  .option("-i, --interval <ms>", "Aggregation interval in milliseconds", "60000")
  .option("-a, --audit-schema <schema>", "Audit schema name", "audit")
  .option("--once", "Run aggregation once and exit", false)
  .parse();

const opts = program.opts();

if (!opts.databaseUrl) {
  console.error("Error: --database-url is required (or set DATABASE_URL env var)");
  process.exit(1);
}

startAggregator({
  databaseUrl: opts.databaseUrl,
  intervalMs: Number(opts.interval),
  auditSchema: opts.auditSchema,
  once: opts.once,
}).catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});