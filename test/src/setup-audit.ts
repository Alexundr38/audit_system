import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";

const { Pool } = pg;

const DATABASE_URL =
  process.env.DATABASE_URL ??
  `postgres://${process.env.POSTGRES_USER}:${process.env.POSTGRES_PASSWORD}@${process.env.DB_HOST}:${process.env.DB_PORT}/${process.env.POSTGRES_DB}`;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_DIR = path.resolve(__dirname, "..", "db");

const IDENTIFIER_RE = /^[a-z_][a-z0-9_]*$/;

const DEFAULT_SOURCE_SCHEMA = process.env.AUDIT_SOURCE_SCHEMA ?? "public";

// ---------- Config types ----------

interface TableRule {
  fields?: string[];
  exclude?: string[];
  tables?: unknown;
}

interface AuditConfig {
  exclude?: string[];
  [clusterOrKey: string]: unknown;
}


interface QualifiedName {
  schema: string;
  table: string;
  full: string;
}

interface ChainLink {
  table: QualifiedName;
  pkKeys: string[];
  fkKeys: string[];
}

interface ResolvedTable {
  table: QualifiedName;
  clusterName: string;
  pkKeys: string[];
  fields?: string[];
  exclude?: string[];
  chain: ChainLink[];
}

interface DbSchema {
  pks: Map<string, string[]>;
  fks: Map<string, Map<string, string[]>>;
}

// ---------- Helpers ----------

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
    `Invalid qualified table name "${raw}" (expected "table" or "schema.table")`,
  );
}

function arrayLiteral(fields: string[] | undefined): string {
  if (!fields || fields.length === 0) return "NULL";
  return `ARRAY[${fields.map((f) => `'${f}'`).join(", ")}]`;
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

// ---------- Collect table names from config ----------

function collectTableNames(
  config: AuditConfig,
  defaultSchema: string,
): QualifiedName[] {
  const names = new Map<string, QualifiedName>();

  const walk = (rule: TableRule, currentSchema: string): void => {
    for (const [childName, childRule] of Object.entries(
      normalizeTables(rule.tables),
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

// ---------- Load PK/FK from pg_catalog ----------

async function loadSchema(
  pool: pg.Pool,
  tables: QualifiedName[],
): Promise<DbSchema> {
  if (tables.length === 0) {
    return { pks: new Map(), fks: new Map() };
  }

  const schemas = tables.map((t) => t.schema);
  const tableNames = tables.map((t) => t.table);

  // 1. PRIMARY KEY columns, ordered by indkey
  const pkRes = await pool.query<{
    schema_name: string;
    table_name: string;
    column_name: string;
    position: number;
  }>(
    `
    WITH wanted AS (
      SELECT s AS schema_name, t AS table_name
      FROM unnest($1::text[], $2::text[]) AS u(s, t)
    )
    SELECT
      n.nspname::text AS schema_name,
      t.relname::text AS table_name,
      a.attname::text AS column_name,
      ord.n           AS position
    FROM pg_index i
    JOIN pg_class      t ON t.oid = i.indrelid
    JOIN pg_namespace  n ON n.oid = t.relnamespace
    JOIN wanted        w
      ON w.schema_name = n.nspname::text
     AND w.table_name  = t.relname::text
    JOIN LATERAL unnest(i.indkey::int2[]) WITH ORDINALITY AS ord(attnum, n) ON true
    JOIN pg_attribute  a ON a.attrelid = i.indrelid AND a.attnum = ord.attnum
    WHERE i.indisprimary
    ORDER BY n.nspname, t.relname, ord.n
    `,
    [schemas, tableNames],
  );

  const pks = new Map<string, string[]>();
  for (const r of pkRes.rows) {
    const full = `${r.schema_name}.${r.table_name}`;
    if (!pks.has(full)) pks.set(full, []);
    pks.get(full)!.push(r.column_name);
  }

  // 2. FOREIGN KEYs where the CHILD is one of the configured tables.
  const fkRes = await pool.query<{
    child_schema: string;
    child_table: string;
    parent_schema: string;
    parent_table: string;
    constraint_name: string;
    fk_columns: string[];
    parent_columns: string[];
  }>(
    `
    WITH wanted AS (
      SELECT s AS schema_name, t AS table_name
      FROM unnest($1::text[], $2::text[]) AS u(s, t)
    )
    SELECT
      sn.nspname::text  AS child_schema,
      src.relname::text AS child_table,
      rn.nspname::text  AS parent_schema,
      ref.relname::text AS parent_table,
      con.conname::text AS constraint_name,
      array_agg(sa.attname::text ORDER BY ord.n) AS fk_columns,
      array_agg(pa.attname::text ORDER BY ord.n) AS parent_columns
    FROM pg_constraint con
    JOIN pg_class      src ON src.oid = con.conrelid
    JOIN pg_class      ref ON ref.oid = con.confrelid
    JOIN pg_namespace  sn  ON sn.oid  = src.relnamespace
    JOIN pg_namespace  rn  ON rn.oid  = ref.relnamespace
    JOIN wanted        w
      ON w.schema_name = sn.nspname::text
     AND w.table_name  = src.relname::text
    JOIN LATERAL unnest(con.conkey, con.confkey) WITH ORDINALITY
         AS ord(child_attnum, parent_attnum, n) ON true
    JOIN pg_attribute  sa  ON sa.attrelid = con.conrelid  AND sa.attnum = ord.child_attnum
    JOIN pg_attribute  pa  ON pa.attrelid = con.confrelid AND pa.attnum = ord.parent_attnum
    WHERE con.contype = 'f'
    GROUP BY sn.nspname, src.relname, rn.nspname, ref.relname, con.conname
    `,
    [schemas, tableNames],
  );

  const fks = new Map<string, Map<string, string[]>>();
  for (const r of fkRes.rows) {
    const childFull = `${r.child_schema}.${r.child_table}`;
    const parentFull = `${r.parent_schema}.${r.parent_table}`;

    if (!fks.has(childFull)) fks.set(childFull, new Map());
    const childMap = fks.get(childFull)!;

    if (childMap.has(parentFull)) {
      throw new Error(
        `Ambiguous relation: table "${childFull}" has more than one FK ` +
          `to "${parentFull}". The audit cannot choose which one to use ` +
          `for cluster_row_key resolution. Split the tables into different ` +
          `clusters or remove the redundant FK.`,
      );
    }

    // FK must reference the parent's PRIMARY KEY (same columns, same order).
    const parentPk = pks.get(parentFull);
    if (parentPk) {
      const matches =
        parentPk.length === r.parent_columns.length &&
        parentPk.every((c, i) => c === r.parent_columns[i]);
      if (!matches) {
        throw new Error(
          `FK "${r.constraint_name}" from "${childFull}" to "${parentFull}" ` +
            `references (${r.parent_columns.join(", ")}), which does not match ` +
            `the parent PRIMARY KEY (${parentPk.join(", ")}). The audit supports ` +
            `only FKs that point to the whole PRIMARY KEY in the same order.`,
        );
      }
    }

    childMap.set(parentFull, r.fk_columns);
  }

  return { pks, fks };
}

// ---------- Flatten config into a list of tables ----------

function collectTables(
  qn: QualifiedName,
  rule: TableRule,
  clusterName: string,
  parentChain: ChainLink[],
  inheritedExclude: string[],
  schema: DbSchema,
): ResolvedTable[] {
  assertIdentifier(qn.schema, "schema name");
  assertIdentifier(qn.table, "table name");

  // PK - always from the DB.
  const pkKeys = schema.pks.get(qn.full);
  if (!pkKeys || pkKeys.length === 0) {
    throw new Error(
      `Table "${qn.full}": no PRIMARY KEY in the DB. ` +
        `The audit requires every table from audit-config.json to have a PK.`,
    );
  }
  pkKeys.forEach((k) => assertIdentifier(k, "PK column"));

  // FK - always from the DB, only for level 2 and below.
  const parent = parentChain[parentChain.length - 1];
  let fkKeys: string[];
  if (parent) {
    const fromDb = schema.fks.get(qn.full)?.get(parent.table.full);
    if (!fromDb || fromDb.length === 0) {
      throw new Error(
        `Table "${qn.full}": no FK to the parent "${parent.table.full}" in the DB. ` +
          `Check the hierarchy in audit-config.json - the parent must be the ` +
          `table that "${qn.full}" actually references via a FOREIGN KEY.`,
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
          `Such a relation is not supported (FK must point to the whole PK).`,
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
        `Table "${qn.full}": all fields from 'fields' are excluded by 'exclude'`,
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
    normalizeTables(rule.tables),
  )) {
    const childQn = parseQualifiedName(childName, qn.schema);
    result.push(
      ...collectTables(
        childQn,
        childRule,
        clusterName,
        currentChain,
        mergedExclude,
        schema,
      ),
    );
  }

  return result;
}

function resolveConfig(
  config: AuditConfig,
  schema: DbSchema,
  defaultSchema: string,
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
          schema,
        ),
      );
    }
  }

  return result;
}

// ---------- Trigger SQL generation ----------

function buildRowKeyExpr(
  pkKeys: string[],
  dataRef: "new_data" | "old_data",
): string {
  return `jsonb_build_object(${pkKeys
    .map((k) => `'${k}', ${dataRef} -> '${k}'`)
    .join(", ")})`;
}

// cluster_row_key is the PK of the level-1 table the change belongs to.
//   - level 1: same as row_key
//   - level N >= 2: chain of joins along fk_key -> parent pk_key up to level 1.
//     If any link in the chain has no fk_key, returns NULL::jsonb
//     (the chain cannot be resolved).
function buildClusterRowKeySQL(chain: ChainLink[]): string {
  if (chain.length === 1) return "row_key";

  const isComplete = chain.slice(1).every((link) => link.fkKeys.length > 0);
  if (!isComplete) return "NULL::jsonb";

  const l1 = chain[0];
  const clusterKeyExpr = `jsonb_build_object(${l1.pkKeys
    .map((k) => `'${k}', ${l1.table.full}.${k}`)
    .join(", ")})`;

  const joins: string[] = [];
  for (let i = 1; i < chain.length - 1; i++) {
    const parent = chain[i - 1];
    const child = chain[i];
    const conditions = child.fkKeys
      .map(
        (fk, j) =>
          `${child.table.full}.${fk} = ${parent.table.full}.${parent.pkKeys[j]}`,
      )
      .join(" AND ");
    joins.push(`JOIN ${child.table.full} ON ${conditions}`);
  }

  const lastParent = chain[chain.length - 2];
  const current = chain[chain.length - 1];

  const whereFrom = (dataRef: "new_data" | "old_data") =>
    current.fkKeys
      .map(
        (fk, j) =>
          `${lastParent.table.full}.${lastParent.pkKeys[j]}::text = ${dataRef} ->> '${fk}'`,
      )
      .join(" AND ");

  const fkArr = current.fkKeys.map((k) => `'${k}'`).join(", ");
  const joinsSQL = joins.join("\n             ");

  return `(
    CASE
        WHEN new_data ?& ARRAY[${fkArr}] THEN
            (SELECT ${clusterKeyExpr}
             FROM ${l1.table.full}
             ${joinsSQL}
             WHERE ${whereFrom("new_data")})
        WHEN old_data ?& ARRAY[${fkArr}] THEN
            (SELECT ${clusterKeyExpr}
             FROM ${l1.table.full}
             ${joinsSQL}
             WHERE ${whereFrom("old_data")})
        ELSE NULL
    END
)`;
}

function buildTriggerFunction(resolved: ResolvedTable): string {
  const { table, clusterName, pkKeys, fields, exclude, chain } = resolved;

  const funcName = `audit_trigger_${table.schema}_${table.table}`;

  const includeArr = arrayLiteral(fields);
  const excludeArr = arrayLiteral(exclude);
  const pkArr = pkKeys.map((k) => `'${k}'`).join(", ");
  const clusterSQL = buildClusterRowKeySQL(chain);

  // The trigger function lives in the "audit" schema.
  return `
CREATE OR REPLACE FUNCTION audit.${funcName}()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
    op_id           BIGINT;
    row_key         JSONB;
    cluster_row_key JSONB;
    new_data        JSONB;
    old_data        JSONB;
    j               RECORD;
    filter_include  TEXT[] := ${includeArr};
    filter_exclude  TEXT[] := ${excludeArr};
BEGIN
    IF TG_OP IN ('INSERT', 'UPDATE') THEN new_data := to_jsonb(NEW); END IF;
    IF TG_OP IN ('UPDATE', 'DELETE') THEN old_data := to_jsonb(OLD); END IF;

    op_id := nextval('audit.audit_log_operation_id_seq');

    -- row_key: the row's own PK (composite keys supported)
    IF new_data ?& ARRAY[${pkArr}] THEN
        row_key := ${buildRowKeyExpr(pkKeys, "new_data")};
    ELSIF old_data ?& ARRAY[${pkArr}] THEN
        row_key := ${buildRowKeyExpr(pkKeys, "old_data")};
    END IF;

    -- cluster_row_key: PK of the level-1 table
    cluster_row_key := ${clusterSQL};

    FOR j IN
        SELECT COALESCE(n.k, o.k) AS col_name,
               o.v AS old_val,
               n.v AS new_val
        FROM jsonb_each_text(COALESCE(new_data, '{}'::jsonb)) AS n(k, v)
        FULL JOIN jsonb_each_text(COALESCE(old_data, '{}'::jsonb)) AS o(k, v) USING (k)
        WHERE n.v IS DISTINCT FROM o.v
    LOOP
        IF filter_include IS NOT NULL AND NOT (j.col_name = ANY(filter_include)) THEN
            CONTINUE;
        END IF;
        IF filter_exclude IS NOT NULL AND (j.col_name = ANY(filter_exclude)) THEN
            CONTINUE;
        END IF;

        INSERT INTO audit.audit_log (
            operation_id, transaction_id, row_key, cluster_row_key, cluster_name,
            table_name, operation, "timestamp", column_name, old_value, new_value
        ) VALUES (
            op_id,
            pg_current_xact_id()::text::bigint,
            row_key,
            cluster_row_key,
            '${clusterName}',
            '${table.full}',
            TG_OP::audit.audit_operation,
            now(),
            j.col_name,
            j.old_val,
            j.new_val
        );
    END LOOP;

    RETURN COALESCE(NEW, OLD);
END;
$fn$;
`;
}

function buildTrigger(qn: QualifiedName): string {
  const funcName = `audit_trigger_${qn.schema}_${qn.table}`;
  const trgName = `trg_audit_${qn.schema}_${qn.table}`;
  // Old (pre-schema) trigger name - drop it if it still exists,
  // otherwise both triggers would fire and double-audit.
  const legacyTrgName = `trg_audit_${qn.table}`;
  return `DROP TRIGGER IF EXISTS ${legacyTrgName} ON ${qn.full};
DROP TRIGGER IF EXISTS ${trgName} ON ${qn.full};
CREATE TRIGGER ${trgName}
AFTER INSERT OR UPDATE OR DELETE ON ${qn.full}
FOR EACH ROW EXECUTE FUNCTION audit.${funcName}();`;
}

function describeMode(r: ResolvedTable): string {
  const parts: string[] = [];
  parts.push(`cluster=${r.clusterName}`);
  parts.push(`chain=${r.chain.map((c) => c.table.full).join(" -> ")}`);
  parts.push(`pk=[${r.pkKeys.join(",")}]`);
  if (r.chain.length > 1) {
    parts.push(`fk=[${r.chain[r.chain.length - 1].fkKeys.join(",")}]`);
  }
  if (r.fields?.length) parts.push(`fields=[${r.fields.join(",")}]`);
  else if (r.exclude?.length) parts.push(`exclude=[${r.exclude.join(",")}]`);
  else parts.push("all fields");
  return parts.join("; ");
}

// ---------- main ----------

async function main(): Promise<void> {
  const configPath = path.join(DB_DIR, "audit-config.json");
  const config: AuditConfig = JSON.parse(
    fs.readFileSync(configPath, "utf8"),
  );

  console.log(`Default source schema: ${DEFAULT_SOURCE_SCHEMA}`);

  const tableNames = collectTableNames(config, DEFAULT_SOURCE_SCHEMA);
  console.log(`Tables in config: ${tableNames.length}`);

  const pool = new Pool({ connectionString: DATABASE_URL });
  try {
    console.log("Connected to PostgreSQL.");

    const schema = await loadSchema(pool, tableNames);
    console.log(
      `Schema loaded: PK for ${schema.pks.size} tables, FK for ${schema.fks.size}`,
    );

    const resolved = resolveConfig(config, schema, DEFAULT_SOURCE_SCHEMA);

    const auditSql = fs.readFileSync(
      path.join(DB_DIR, "audit-log.sql"),
      "utf8",
    );
    await pool.query(auditSql);
    console.log("Audit schema and audit.audit_log table are ready.");

    for (const r of resolved) {
      await pool.query(buildTriggerFunction(r));
      await pool.query(buildTrigger(r.table));
      console.log(`Trigger installed on ${r.table.full} (${describeMode(r)})`);
    }

    console.log("Done. Audit enabled.");
  } finally {
    await pool.end();
  }
}

export const setupAudit = main;

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main().catch((err) => {
    console.error("Error:", err);
    process.exit(1);
  });
}