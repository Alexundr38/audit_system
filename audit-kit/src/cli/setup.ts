#!/usr/bin/env node
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import { setupAudit } from "../core/setup-audit.js";

const program = new Command();

program
  .name("audit-setup")
  .description("Setup PostgreSQL audit triggers based on configuration")
  .requiredOption("-c, --config <path>", "Path to audit config JSON file")
  .option(
    "-d, --database-url <url>",
    "PostgreSQL connection string",
    process.env.DATABASE_URL
  )
  .option("-s, --source-schema <schema>", "Source schema name", "public")
  .option("-a, --audit-schema <schema>", "Audit schema name", "audit")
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
} catch (err) {
  console.error(`Error: Failed to parse config file:`, err);
  process.exit(1);
}

setupAudit({
  databaseUrl: opts.databaseUrl,
  config,
  sourceSchema: opts.sourceSchema,
  auditSchema: opts.auditSchema,
})
  .then(() => {
    console.log("Setup completed successfully.");
    process.exit(0);
  })
  .catch((err) => {
    console.error("Setup failed:", err);
    process.exit(1);
  });