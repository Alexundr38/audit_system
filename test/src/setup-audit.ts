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

// Only safe SQL identifiers are allowed (prevents SQL injection via config).
const IDENTIFIER_RE = /^[a-z_][a-z0-9_]*$/;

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

interface ChainLink {
  table: string;
  pkKeys: string[];
  fkKeys: string[]; // empty for level 1
}

interface ResolvedTable {
  table: string;
  clusterName: string;
  pkKeys: string[];
  fields?: string[];
  exclude?: string[];
  chain: ChainLink[];
}

// Schema loaded from pg_catalog.
interface DbSchema {
  pks: Map<string, string[]>;
  // child -> parent -> [fk_columns]
  fks: Map<string, Map<string, string[]>>;
}

// ---------- Helpers ----------

function assertIdentifier(name: string, label: string): void {
  if (!IDENTIFIER_RE.test(name)) {
    throw new Error(`Invalid ${label} "${name}"`);
  }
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

function collectTableNames(config: AuditConfig): string[] {
  const names = new Set<string>();

  const walk = (rule: TableRule): void => {
    for (const [childName, childRule] of Object.entries(
      normalizeTables(rule.tables),
    )) {
      names.add(childName);
      walk(childRule);
    }
  };

  for (const [key, value] of Object.entries(config)) {
    if (key === "exclude") continue;
    const cluster = value as Record<string, unknown>;
    for (const [tableName, tableValue] of Object.entries(cluster)) {
      if (tableName === "exclude") continue;
      names.add(tableName);
      walk(tableValue as TableRule);
    }
  }

  return [...names];
}

// ---------- Load PK/FK from pg_catalog ----------

async function loadSchema(pool: pg.Pool, tables: string[]): Promise<DbSchema> {
  if (tables.length === 0) {
    return { pks: new Map(), fks: new Map() };
  }

  // 1. PRIMARY KEY columns, ordered by indkey (important for composite PKs).
  const pkRes = await pool.query<{
    table_name: string;
    column_name: string;
    position: number;
  }>(
    `
    SELECT
      t.relname::text AS table_name,
      a.attname::text AS column_name,
      ord.n           AS position
    FROM pg_index i
    JOIN pg_class      t ON t.oid = i.indrelid
    JOIN pg_namespace  n ON n.oid = t.relnamespace
    JOIN LATERAL unnest(i.indkey::int2[]) WITH ORDINALITY AS ord(attnum, n) ON true
    JOIN pg_attribute  a ON a.attrelid = i.indrelid AND a.attnum = ord.attnum
    WHERE i.indisprimary
      AND n.nspname = 'public'
      AND t.relname = ANY($1::text[])
    ORDER BY t.relname, ord.n
    `,
    [tables],
  );

  const pks = new Map<string, string[]>();
  for (const r of pkRes.rows) {
    if (!pks.has(r.table_name)) pks.set(r.table_name, []);
    pks.get(r.table_name)!.push(r.column_name);
  }

  // 2. FOREIGN KEYs. unnest(conkey, confkey) WITH ORDINALITY gives a
  //    consistent child/parent column order.
  //    Casting to text is required: attname/relname/conname are of type
  //    `name`, and array_agg(...) over them returns name[], which pg-node
  //    does not parse into a JS array (returns the raw string instead).
  const fkRes = await pool.query<{
    child_table: string;
    parent_table: string;
    constraint_name: string;
    fk_columns: string[];
    parent_columns: string[];
  }>(
    `
    SELECT
      src.relname::text AS child_table,
      ref.relname::text AS parent_table,
      con.conname::text AS constraint_name,
      array_agg(sa.attname::text ORDER BY ord.n) AS fk_columns,
      array_agg(pa.attname::text ORDER BY ord.n) AS parent_columns
    FROM pg_constraint con
    JOIN pg_class      src ON src.oid = con.conrelid
    JOIN pg_class      ref ON ref.oid = con.confrelid
    JOIN pg_namespace  sn  ON sn.oid  = src.relnamespace
    JOIN pg_namespace  rn  ON rn.oid  = ref.relnamespace
    JOIN LATERAL unnest(con.conkey, con.confkey) WITH ORDINALITY
         AS ord(child_attnum, parent_attnum, n) ON true
    JOIN pg_attribute  sa  ON sa.attrelid = con.conrelid  AND sa.attnum = ord.child_attnum
    JOIN pg_attribute  pa  ON pa.attrelid = con.confrelid AND pa.attnum = ord.parent_attnum
    WHERE con.contype = 'f'
      AND sn.nspname = 'public'
      AND rn.nspname = 'public'
      AND src.relname = ANY($1::text[])
    GROUP BY src.relname, ref.relname, con.conname
    `,
    [tables],
  );

  const fks = new Map<string, Map<string, string[]>>();
  for (const r of fkRes.rows) {
    if (!fks.has(r.child_table)) fks.set(r.child_table, new Map());
    const childMap = fks.get(r.child_table)!;

    if (childMap.has(r.parent_table)) {
      throw new Error(
        `Ambiguous relation: table "${r.child_table}" has more than one FK ` +
          `to "${r.parent_table}". The audit cannot choose which one to use ` +
          `for cluster_row_key resolution. Split the tables into different ` +
          `clusters or remove the redundant FK.`,
      );
    }

    // FK must reference the parent's PRIMARY KEY (same columns, same order).
    const parentPk = pks.get(r.parent_table);
    if (parentPk) {
      const matches =
        parentPk.length === r.parent_columns.length &&
        parentPk.every((c, i) => c === r.parent_columns[i]);
      if (!matches) {
        throw new Error(
          `FK "${r.constraint_name}" from "${r.child_table}" to "${r.parent_table}" ` +
            `references (${r.parent_columns.join(", ")}), which does not match ` +
            `the parent PRIMARY KEY (${parentPk.join(", ")}). The audit supports ` +
            `only FKs that point to the whole PRIMARY KEY in the same order.`,
        );
      }
    }

    childMap.set(r.parent_table, r.fk_columns);
  }

  return { pks, fks };
}

// ---------- Flatten config into a list of tables ----------

function collectTables(
  tableName: string,
  rule: TableRule,
  clusterName: string,
  parentChain: ChainLink[],
  inheritedExclude: string[],
  schema: DbSchema,
): ResolvedTable[] {
  assertIdentifier(tableName, "table name");

  // PK - always from the DB.
  const pkKeys = schema.pks.get(tableName);
  if (!pkKeys || pkKeys.length === 0) {
    throw new Error(
      `Table "${tableName}": no PRIMARY KEY in the DB. ` +
        `The audit requires every table from audit-config.json to have a PK.`,
    );
  }
  pkKeys.forEach((k) => assertIdentifier(k, "PK column"));

  // FK - always from the DB, only for level 2 and below.
  const parent = parentChain[parentChain.length - 1];
  let fkKeys: string[];
  if (parent) {
    const fromDb = schema.fks.get(tableName)?.get(parent.table);
    if (!fromDb || fromDb.length === 0) {
      throw new Error(
        `Table "${tableName}": no FK to the parent "${parent.table}" in the DB. ` +
          `Check the hierarchy in audit-config.json - the parent must be the ` +
          `table that "${tableName}" actually references via a FOREIGN KEY.`,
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
        `Table "${tableName}": FK references ${fkKeys.length} columns, but the ` +
          `parent "${parent.table}" PK has ${parent.pkKeys.length}. ` +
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
        `Table "${tableName}": all fields from 'fields' are excluded by 'exclude'`,
      );
    }
  }

  const currentChain: ChainLink[] = [
    ...parentChain,
    { table: tableName, pkKeys, fkKeys },
  ];

  const resolved: ResolvedTable = {
    table: tableName,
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
    result.push(
      ...collectTables(
        childName,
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

function resolveConfig(config: AuditConfig, schema: DbSchema): ResolvedTable[] {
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
      result.push(
        ...collectTables(
          tableName,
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
    .map((k) => `'${k}', ${l1.table}.${k}`)
    .join(", ")})`;

  const joins: string[] = [];
  for (let i = 1; i < chain.length - 1; i++) {
    const parent = chain[i - 1];
    const child = chain[i];
    const conditions = child.fkKeys
      .map(
        (fk, j) => `${child.table}.${fk} = ${parent.table}.${parent.pkKeys[j]}`,
      )
      .join(" AND ");
    joins.push(`JOIN ${child.table} ON ${conditions}`);
  }

  const lastParent = chain[chain.length - 2];
  const current = chain[chain.length - 1];

  const whereFrom = (dataRef: "new_data" | "old_data") =>
    current.fkKeys
      .map(
        (fk, j) =>
          `${lastParent.table}.${lastParent.pkKeys[j]}::text = ${dataRef} ->> '${fk}'`,
      )
      .join(" AND ");

  const fkArr = current.fkKeys.map((k) => `'${k}'`).join(", ");
  const joinsSQL = joins.join("\n             ");

  return `(
    CASE
        WHEN new_data ?& ARRAY[${fkArr}] THEN
            (SELECT ${clusterKeyExpr}
             FROM ${l1.table}
             ${joinsSQL}
             WHERE ${whereFrom("new_data")})
        WHEN old_data ?& ARRAY[${fkArr}] THEN
            (SELECT ${clusterKeyExpr}
             FROM ${l1.table}
             ${joinsSQL}
             WHERE ${whereFrom("old_data")})
        ELSE NULL
    END
)`;
}

function buildTriggerFunction(resolved: ResolvedTable): string {
  const { table, clusterName, pkKeys, fields, exclude, chain } = resolved;

  const includeArr = arrayLiteral(fields);
  const excludeArr = arrayLiteral(exclude);
  const pkArr = pkKeys.map((k) => `'${k}'`).join(", ");
  const clusterSQL = buildClusterRowKeySQL(chain);

  // The trigger function is created in the "audit" schema.
  // search_path is pinned so all unqualified names resolve predictably.
  return `
CREATE OR REPLACE FUNCTION audit.audit_trigger_${table}()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, audit, pg_temp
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
            TG_TABLE_NAME,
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

function buildTrigger(tableName: string): string {
  return `DROP TRIGGER IF EXISTS trg_audit_${tableName} ON ${tableName};
CREATE TRIGGER trg_audit_${tableName}
AFTER INSERT OR UPDATE OR DELETE ON ${tableName}
FOR EACH ROW EXECUTE FUNCTION audit.audit_trigger_${tableName}();`;
}

function describeMode(r: ResolvedTable): string {
  const parts: string[] = [];
  parts.push(`cluster=${r.clusterName}`);
  parts.push(`chain=${r.chain.map((c) => c.table).join(" -> ")}`);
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

  const tableNames = collectTableNames(config);
  console.log(`Tables in config: ${tableNames.length}`);

  const pool = new Pool({ connectionString: DATABASE_URL });
  try {
    console.log("Connected to PostgreSQL.");

    const schema = await loadSchema(pool, tableNames);
    console.log(
      `Schema loaded: PK for ${schema.pks.size} tables, FK for ${schema.fks.size}`,
    );

    const resolved = resolveConfig(config, schema);

    const auditSql = fs.readFileSync(
      path.join(DB_DIR, "audit-log.sql"),
      "utf8",
    );
    await pool.query(auditSql);
    console.log("Audit schema and audit.audit_log table are ready.");

    for (const r of resolved) {
      await pool.query(buildTriggerFunction(r));
      await pool.query(buildTrigger(r.table));
      console.log(`Trigger installed on ${r.table} (${describeMode(r)})`);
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