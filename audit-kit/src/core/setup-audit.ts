import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { loadSchema } from "./schema-loader.js";
import { buildTriggerFunction, buildTrigger, describeMode } from "./trigger-builder.js";
import type {
  AuditConfig,
  QualifiedName,
  TableRule,
  SetupAuditOptions,
  DbSchema,
  ChainLink,
  ResolvedTable,
} from "./types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SQL_DIR = path.resolve(__dirname, "../sql");

const IDENTIFIER_RE = /^[a-z_][a-z0-9_]*$/;

function assertIdentifier(name: string, label: string): void {
  if (!IDENTIFIER_RE.test(name)) {
    throw new Error(`Invalid ${label} "${name}"`);
  }
}

function parseQualifiedName(raw: string, defaultSchema: string): QualifiedName {
  const parts = raw.split(".");
  if (parts.length === 1) {
    const table = parts[0];
    assertIdentifier(table, "table name");
    assertIdentifier(defaultSchema, "default schema");
    return { schema: defaultSchema, table, full: `${defaultSchema}.${table}` };
  }
  if (parts.length === 2) {
    const [schema, table] = parts;
    assertIdentifier(schema, "schema name");
    assertIdentifier(table, "table name");
    return { schema, table, full: `${schema}.${table}` };
  }
  throw new Error(
    `Invalid qualified table name "${raw}" (expected "table" or "schema.table")`
  );
}

function normalizeTables(tables: unknown): Record<string, TableRule> {
  if (!tables) return {};
  if (Array.isArray(tables)) {
    const out: Record<string, TableRule> = {};
    for (const item of tables) {
      if (item && typeof item === "object") Object.assign(out, item);
    }
    return out;
  }
  if (typeof tables === "object") return tables as Record<string, TableRule>;
  throw new Error("Field 'tables' must be an object or an array of objects");
}

function collectTableNames(
  config: AuditConfig,
  defaultSchema: string
): QualifiedName[] {
  const names = new Map<string, QualifiedName>();

  const walk = (rule: TableRule, currentSchema: string): void => {
    for (const [childName, childRule] of Object.entries(
      normalizeTables(rule.tables)
    )) {
      const qn = parseQualifiedName(childName, currentSchema);
      names.set(qn.full, qn);
      walk(childRule, qn.schema);
    }
  };

  for (const [key, value] of Object.entries(config)) {
    if (key === "exclude") continue;
    const cluster = value as Record<string, unknown>;
    for (const [tableName, tableValue] of Object.entries(cluster)) {
      if (tableName === "exclude") continue;
      const qn = parseQualifiedName(tableName, defaultSchema);
      names.set(qn.full, qn);
      walk(tableValue as TableRule, qn.schema);
    }
  }

  return [...names.values()];
}

function collectTables(
  qn: QualifiedName,
  rule: TableRule,
  clusterName: string,
  parentChain: ChainLink[],
  inheritedExclude: string[],
  schema: DbSchema
): ResolvedTable[] {
  assertIdentifier(qn.schema, "schema name");
  assertIdentifier(qn.table, "table name");

  const pkKeys = schema.pks.get(qn.full);
  if (!pkKeys || pkKeys.length === 0) {
    throw new Error(
      `Table "${qn.full}": no PRIMARY KEY in the DB. ` +
        `The audit requires every table from audit-config.json to have a PK.`
    );
  }
  pkKeys.forEach((k) => assertIdentifier(k, "PK column"));

  const parent = parentChain[parentChain.length - 1];
  let fkKeys: string[];
  if (parent) {
    const fromDb = schema.fks.get(qn.full)?.get(parent.table.full);
    if (!fromDb || fromDb.length === 0) {
      throw new Error(
        `Table "${qn.full}": no FK to the parent "${parent.table.full}" in the DB. ` +
          `Check the hierarchy in audit-config.json - the parent must be the ` +
          `table that "${qn.full}" actually references via a FOREIGN KEY.`
      );
    }
    fkKeys = fromDb;
  } else {
    fkKeys = [];
  }
  fkKeys.forEach((k) => assertIdentifier(k, "FK column"));

  if (fkKeys.length > 0 && parent) {
    if (fkKeys.length !== parent.pkKeys.length) {
      throw new Error(
        `Table "${qn.full}": FK references ${fkKeys.length} columns, but the ` +
          `parent "${parent.table.full}" PK has ${parent.pkKeys.length}. ` +
          `Such a relation is not supported (FK must point to the whole PK).`
      );
    }
  }

  const ownExclude = rule.exclude ?? [];
  ownExclude.forEach((k) => assertIdentifier(k, "exclude"));

  const mergedExclude = [...new Set([...inheritedExclude, ...ownExclude])];

  let mergedFields: string[] | undefined;
  if (rule.fields && rule.fields.length > 0) {
    rule.fields.forEach((k) => assertIdentifier(k, "fields"));
    mergedFields = rule.fields.filter((f) => !mergedExclude.includes(f));
    if (mergedFields.length === 0) {
      throw new Error(
        `Table "${qn.full}": all fields from 'fields' are excluded by 'exclude'`
      );
    }
  }

  const currentChain: ChainLink[] = [
    ...parentChain,
    { table: qn, pkKeys, fkKeys },
  ];

  const resolved: ResolvedTable = {
    table: qn,
    clusterName,
    pkKeys,
    fields: mergedFields,
    exclude: mergedFields ? undefined : mergedExclude,
    chain: currentChain,
  };

  const result: ResolvedTable[] = [resolved];

  for (const [childName, childRule] of Object.entries(
    normalizeTables(rule.tables)
  )) {
    const childQn = parseQualifiedName(childName, qn.schema);
    result.push(
      ...collectTables(
        childQn,
        childRule,
        clusterName,
        currentChain,
        mergedExclude,
        schema
      )
    );
  }

  return result;
}

function resolveConfig(
  config: AuditConfig,
  schema: DbSchema,
  defaultSchema: string
): ResolvedTable[] {
  const globalExclude = (config.exclude ?? []) as string[];
  globalExclude.forEach((k) => assertIdentifier(k, "exclude (global)"));

  const result: ResolvedTable[] = [];

  for (const [clusterName, clusterValue] of Object.entries(config)) {
    if (clusterName === "exclude") continue;

    assertIdentifier(clusterName, "cluster name");

    if (
      !clusterValue ||
      typeof clusterValue !== "object" ||
      Array.isArray(clusterValue)
    ) {
      throw new Error(`Cluster "${clusterName}" must be an object`);
    }

    const cluster = clusterValue as Record<string, unknown>;
    const clusterExclude = (cluster.exclude ?? []) as string[];
    clusterExclude.forEach((k) => assertIdentifier(k, "exclude (cluster)"));

    const mergedClusterExclude = [
      ...new Set([...globalExclude, ...clusterExclude]),
    ];

    for (const [tableName, tableValue] of Object.entries(cluster)) {
      if (tableName === "exclude") continue;
      const qn = parseQualifiedName(tableName, defaultSchema);
      result.push(
        ...collectTables(
          qn,
          tableValue as TableRule,
          clusterName,
          [],
          mergedClusterExclude,
          schema
        )
      );
    }
  }

  return result;
}

export async function setupAudit(options: SetupAuditOptions): Promise<void> {
  const {
    databaseUrl,
    config,
    sourceSchema = "public",
    auditSchema = "audit",
  } = options;

  console.log(`Default source schema: ${sourceSchema}`);
  console.log(`Audit schema: ${auditSchema}`);

  const tableNames = collectTableNames(config, sourceSchema);
  console.log(`Tables in config: ${tableNames.length}`);

  const pool = new pg.Pool({ connectionString: databaseUrl });

  try {
    console.log("Connected to PostgreSQL.");

    const schema = await loadSchema(pool, tableNames);
    console.log(
      `Schema loaded: PK for ${schema.pks.size} tables, FK for ${schema.fks.size}`
    );

    const resolved = resolveConfig(config, schema, sourceSchema);

    const auditSqlPath = path.join(SQL_DIR, "audit-log.sql");
    const auditSql = fs.readFileSync(auditSqlPath, "utf8");
    await pool.query(auditSql);
    console.log("Audit schema and audit.audit_log table are ready.");

    for (const r of resolved) {
      await pool.query(buildTriggerFunction(r, auditSchema));
      await pool.query(buildTrigger(r.table, auditSchema));
      console.log(`Trigger installed on ${r.table.full} (${describeMode(r)})`);
    }

    console.log(`Done. Audit enabled for ${resolved.length} tables.`);
  } finally {
    await pool.end();
  }
}