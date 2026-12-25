import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { loadSchema } from "./schema-loader.js";
import { buildTriggerFunction, buildTrigger, describeMode } from "./trigger-builder.js";
import { assertSchemaName, qualifyAuditSchema, renderAuditSql } from "./sql-template.js";
import { resolveUserIdType, updateUserIdColumns } from "./user-id.js";
import {
  assertIdentifier,
  auditFunctionName,
  auditTriggerName,
  legacyAuditTriggerName,
  quoteIdentifier,
  quoteQualifiedName,
} from "./identifiers.js";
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

function readExclusionList(value: unknown, label: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`'${label}' must be an array of strings`);
  }
  return value;
}

function readGlobalExclusions(exclude: AuditConfig["exclude"], defaultSchema: string) {
  if (exclude !== undefined && (!exclude || typeof exclude !== "object")) {
    throw new Error("'exclude' must be an object or an array of field names");
  }

  const fields = readExclusionList(
    Array.isArray(exclude) ? exclude : exclude?.fields,
    "exclude.fields"
  );
  fields.forEach((field) => assertIdentifier(field, "exclude.fields"));

  const tables = new Map<string, QualifiedName>();
  for (const name of readExclusionList(
    Array.isArray(exclude) ? undefined : exclude?.tables,
    "exclude.tables"
  )) {
    const table = parseQualifiedName(name, defaultSchema);
    tables.set(table.full, table);
  }

  return { fields, tables };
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

interface ConfiguredTable {
  name: QualifiedName;
  rule: TableRule;
  excluded: boolean;
  children: ConfiguredTable[];
}

function readTableRules(
  tables: Record<string, TableRule>,
  defaultSchema: string,
  excludedTables: ReadonlyMap<string, QualifiedName>
): ConfiguredTable[] {
  const result: ConfiguredTable[] = [];
  for (const [tableName, rule] of Object.entries(tables)) {
    const name = parseQualifiedName(tableName, defaultSchema);
    const excluded = excludedTables.has(name.full);
    const children = readTableRules(normalizeTables(rule.tables), name.schema, excludedTables);
    if (!excluded || children.length > 0) {
      result.push({ name, rule, excluded, children });
    }
  }
  return result;
}

function readClusters(
  config: AuditConfig,
  sourceSchema: string,
  globalExclude: ReturnType<typeof readGlobalExclusions>
) {
  const clusters = [];
  for (const [name, value] of Object.entries(config)) {
    if (name === "exclude" || name === "user_id_type" || name === "user_id_ref") continue;
    assertIdentifier(name, "cluster name");
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`Cluster "${name}" must be an object`);
    }

    const { exclude, ...tableRules } = value as Record<string, TableRule> & {
      exclude?: string[];
    };
    const clusterExclude = readExclusionList(exclude, "exclude (cluster)");
    clusterExclude.forEach((field) => assertIdentifier(field, "exclude (cluster)"));
    clusters.push({
      name,
      exclude: [...new Set([...globalExclude.fields, ...clusterExclude])],
      tables: readTableRules(tableRules, sourceSchema, globalExclude.tables),
    });
  }
  return clusters;
}

function collectTableNames(
  clusters: ReturnType<typeof readClusters>,
  includeExcludedParents: boolean
): QualifiedName[] {
  const names = new Map<string, QualifiedName>();

  const walk = (table: ConfiguredTable): void => {
    if (includeExcludedParents || !table.excluded) {
      names.set(table.name.full, table.name);
    }
    table.children.forEach(walk);
  };

  for (const { tables } of clusters) {
    tables.forEach(walk);
  }

  return [...names.values()];
}

function collectTables(
  { name: qn, rule, excluded, children }: ConfiguredTable,
  clusterName: string,
  parentChain: ChainLink[],
  inheritedExclude: string[],
  schema: DbSchema
): ResolvedTable[] {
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
    const foreignKeys = schema.fks.get(qn.full)?.get(parent.table.full);
    if (!foreignKeys || foreignKeys.length === 0) {
      throw new Error(
        `Table "${qn.full}": no FK to the parent "${parent.table.full}" in the DB. ` +
          `Check the hierarchy in audit-config.json - the parent must be the ` +
          `table that "${qn.full}" actually references via a FOREIGN KEY.`
      );
    }
    let selectedForeignKey;
    if (rule.fk) {
      assertIdentifier(rule.fk, "foreign key");
      selectedForeignKey = foreignKeys.find(
        (foreignKey) => foreignKey.name === rule.fk
      );
      if (!selectedForeignKey) {
        throw new Error(
          `Table "${qn.full}": foreign key "${rule.fk}" to ` +
            `parent "${parent.table.full}" was not found in the DB.`
        );
      }
    } else if (foreignKeys.length === 1) {
      selectedForeignKey = foreignKeys[0];
    } else {
      throw new Error(
        `Ambiguous relation in configured hierarchy: table "${qn.full}" has ` +
          `more than one FK to parent "${parent.table.full}". Set ` +
          `'fk' to the constraint name to select the intended one.`
      );
    }
    fkKeys = selectedForeignKey.columns;
  } else {
    if (rule.fk) {
      throw new Error(
        `Table "${qn.full}": 'fk' can only be set on a child table.`
      );
    }
    fkKeys = [];
  }
  fkKeys.forEach((k) => assertIdentifier(k, "FK column"));

  const ownExclude = rule.exclude ?? [];
  ownExclude.forEach((k) => assertIdentifier(k, "exclude"));

  const mergedExclude = [...new Set([...inheritedExclude, ...ownExclude])];

  let mergedFields: string[] | undefined;
  if (!excluded && rule.fields && rule.fields.length > 0) {
    rule.fields.forEach((k) => assertIdentifier(k, "fields"));
    mergedFields = rule.fields.filter((f) => !mergedExclude.includes(f));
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

  const result: ResolvedTable[] = excluded ? [] : [resolved];
  for (const child of children) {
    result.push(
      ...collectTables(child, clusterName, currentChain, mergedExclude, schema)
    );
  }

  return result;
}

async function dropAuditTriggers(
  client: pg.PoolClient,
  qn: QualifiedName,
  auditSchema: string
): Promise<void> {
  const triggerNames = [
    legacyAuditTriggerName(qn.table),
    auditTriggerName(qn.schema, qn.table),
  ];
  const { rows } = await client.query<{ tgname: string }>(
    `SELECT t.tgname
       FROM pg_catalog.pg_trigger t
       JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid
       JOIN pg_catalog.pg_namespace a ON a.oid = p.pronamespace
      WHERE n.nspname = $1 AND c.relname = $2 AND a.nspname = $3
        AND t.tgname = ANY($4::name[]) AND NOT t.tgisinternal`,
    [qn.schema, qn.table, auditSchema, triggerNames]
  );
  const table = quoteQualifiedName(qn.schema, qn.table);
  for (const { tgname } of rows) {
    await client.query(`DROP TRIGGER IF EXISTS ${quoteIdentifier(tgname)} ON ${table}`);
  }

  const functionName = quoteQualifiedName(auditSchema, auditFunctionName(qn.schema, qn.table));
  await client.query(`DROP FUNCTION IF EXISTS ${functionName}()`);
}

export async function setupAudit(options: SetupAuditOptions): Promise<void> {
  const {
    databaseUrl,
    config,
    sourceSchema = "public",
    auditSchema = "audit",
  } = options;

  assertSchemaName(sourceSchema, "source schema");
  assertSchemaName(auditSchema);

  console.log(`Default source schema: ${sourceSchema}`);
  console.log(`Audit schema: ${auditSchema}`);

  const globalExclude = readGlobalExclusions(config.exclude, sourceSchema);
  const clusters = readClusters(config, sourceSchema, globalExclude);
  const tableNames = collectTableNames(clusters, true);
  console.log(`Tables in config: ${tableNames.length}`);

  const pool = new pg.Pool({ connectionString: databaseUrl });

  try {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      console.log("Connected to PostgreSQL.");

      const userIdType = await resolveUserIdType(client, config);
      await client.query(
        `SELECT pg_advisory_xact_lock(hashtext('postgres-audit-kit'), hashtext($1))`,
        [qualifyAuditSchema(auditSchema)]
      );
      const schema = await loadSchema(client, tableNames);
      console.log(
        `Schema loaded: PK for ${schema.pks.size} tables, FK for ${schema.fks.size}`
      );

      const resolved = clusters.flatMap(({ name, exclude, tables }) =>
        tables.flatMap((table) => collectTables(table, name, [], exclude, schema))
      );

      const auditSqlPath = path.join(SQL_DIR, "audit-log.sql");
      const auditSql = renderAuditSql(
        fs.readFileSync(auditSqlPath, "utf8"),
        auditSchema
      );
      const aggregateSqlPath = path.join(SQL_DIR, "aggregated-log.sql");
      const aggregateSql = renderAuditSql(
        fs.readFileSync(aggregateSqlPath, "utf8"),
        auditSchema,
        userIdType.sql
      );
      await client.query(auditSql);
      await client.query(aggregateSql);
      await updateUserIdColumns(client, auditSchema, userIdType);
      console.log(`Audit schema and ${auditSchema}.audit_log table are ready.`);

      const tablesToRemove = new Map(globalExclude.tables);
      const trackedTables = resolved.filter((r) => {
        if (r.fields?.length !== 0) return true;
        tablesToRemove.set(r.table.full, r.table);
        return false;
      });
      for (const table of tablesToRemove.values()) {
        await dropAuditTriggers(client, table, auditSchema);
      }

      for (const r of trackedTables) {
        await client.query(buildTriggerFunction(r, auditSchema));
        await client.query(buildTrigger(r.table, auditSchema));
        console.log(`Trigger installed on ${r.table.full} (${describeMode(r)})`);
      }

      await client.query("COMMIT");
      console.log(`Done. Audit enabled for ${trackedTables.length} tables.`);
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Preserve the original setup error if rollback also fails.
      }
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

/** Removes the row triggers installed for the configured source tables. Audit history is kept. */
export async function removeAuditTriggers(options: SetupAuditOptions): Promise<void> {
  const { databaseUrl, config, sourceSchema = "public", auditSchema = "audit" } = options;
  assertIdentifier(sourceSchema, "source schema");
  assertSchemaName(auditSchema);

  const globalExclude = readGlobalExclusions(config.exclude, sourceSchema);
  const tableNames = collectTableNames(readClusters(config, sourceSchema, globalExclude), false);
  const pool = new pg.Pool({ connectionString: databaseUrl });
  try {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      for (const qn of tableNames) {
        await dropAuditTriggers(client, qn, auditSchema);
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}
