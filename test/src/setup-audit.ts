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

interface TableRule {
  pk_key?: string[];
  fk_key?: string[];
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
  fkKeys: string[]; // [] для уровня 1 или если связь не задана
}

interface ResolvedTable {
  table: string;
  clusterName: string;
  pkKeys: string[];
  fields?: string[];
  exclude?: string[];
  chain: ChainLink[]; // от уровня 1 до этой таблицы
}

function assertIdentifier(name: string, label: string): void {
  if (!IDENTIFIER_RE.test(name)) {
    throw new Error(`Некорректный ${label} «${name}»`);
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
  throw new Error("Поле 'tables' должно быть объектом или массивом объектов");
}

// ---------- Разворачивание конфига в плоский список таблиц ----------

function collectTables(
  tableName: string,
  rule: TableRule,
  clusterName: string,
  parentChain: ChainLink[],
  inheritedExclude: string[],
): ResolvedTable[] {
  assertIdentifier(tableName, "имя таблицы");

  const pkKeys = rule.pk_key && rule.pk_key.length > 0 ? rule.pk_key : ["id"];
  pkKeys.forEach((k) => assertIdentifier(k, "pk_key"));

  const fkKeys = rule.fk_key ?? [];
  fkKeys.forEach((k) => assertIdentifier(k, "fk_key"));

  // Проверка пары fk→pk (если связь вообще задана)
  if (fkKeys.length > 0) {
    const parent = parentChain[parentChain.length - 1];
    if (!parent) {
      throw new Error(
        `Таблица «${tableName}» — корень кластера, fk_key не имеет смысла`,
      );
    }
    if (fkKeys.length !== parent.pkKeys.length) {
      throw new Error(
        `Таблица «${tableName}»: длина fk_key (${fkKeys.length}) не совпадает ` +
          `с длиной pk_key родителя «${parent.table}» (${parent.pkKeys.length})`,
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
        `Таблица «${tableName}»: все поля из fields исключены через exclude`,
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
      ),
    );
  }

  return result;
}

function resolveConfig(config: AuditConfig): ResolvedTable[] {
  const globalExclude = (config.exclude ?? []) as string[];
  globalExclude.forEach((k) => assertIdentifier(k, "exclude (global)"));

  const result: ResolvedTable[] = [];

  for (const [clusterName, clusterValue] of Object.entries(config)) {
    if (clusterName === "exclude") continue;

    // Имя кластера подставляется в SQL как строковый литерал — валидируем.
    assertIdentifier(clusterName, "имя кластера");

    if (
      !clusterValue ||
      typeof clusterValue !== "object" ||
      Array.isArray(clusterValue)
    ) {
      throw new Error(`Кластер «${clusterName}» должен быть объектом`);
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
        ),
      );
    }
  }

  return result;
}

// ---------- Генерация SQL триггера ----------

function buildRowKeyExpr(
  pkKeys: string[],
  dataRef: "new_data" | "old_data",
): string {
  return `jsonb_build_object(${pkKeys
    .map((k) => `'${k}', ${dataRef} -> '${k}'`)
    .join(", ")})`;
}

/**
 * cluster_row_key — PK таблицы уровня 1, к которой относится изменение.
 *  - уровень 1: тот же, что row_key
 *  - уровень N≥2: цепочка джойнов по fk_key → pk_key вплоть до уровня 1.
 *    Если в цепочке есть звено без fk_key (связь не задана),
 *    возвращаем NULL::jsonb — резолв невозможен.
 */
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
        (fk, j) =>
          `${child.table}.${fk} = ${parent.table}.${parent.pkKeys[j]}`,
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

  return `
CREATE OR REPLACE FUNCTION audit_trigger_${table}()
RETURNS TRIGGER AS $fn$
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

    op_id := nextval('audit_log_operation_id_seq');

    -- row_key: собственный PK строки (составной поддерживается)
    IF new_data ?& ARRAY[${pkArr}] THEN
        row_key := ${buildRowKeyExpr(pkKeys, "new_data")};
    ELSIF old_data ?& ARRAY[${pkArr}] THEN
        row_key := ${buildRowKeyExpr(pkKeys, "old_data")};
    END IF;

    -- cluster_row_key: PK таблицы уровня 1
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

        INSERT INTO audit_log (
            operation_id, transaction_id, row_key, cluster_row_key, cluster_name,
            table_name, operation, "timestamp", column_name, old_value, new_value
        ) VALUES (
            op_id,
            pg_current_xact_id()::text::bigint,
            row_key,
            cluster_row_key,
            '${clusterName}',
            TG_TABLE_NAME,
            TG_OP::audit_operation,
            now(),
            j.col_name,
            j.old_val,
            j.new_val
        );
    END LOOP;

    RETURN COALESCE(NEW, OLD);
END;
$fn$ LANGUAGE plpgsql;
`;
}

function buildTrigger(tableName: string): string {
  return `DROP TRIGGER IF EXISTS trg_audit_${tableName} ON ${tableName};
CREATE TRIGGER trg_audit_${tableName}
AFTER INSERT OR UPDATE OR DELETE ON ${tableName}
FOR EACH ROW EXECUTE FUNCTION audit_trigger_${tableName}();`;
}

function describeMode(r: ResolvedTable): string {
  const parts: string[] = [];
  parts.push(`cluster=${r.clusterName}`);
  parts.push(`chain=${r.chain.map((c) => c.table).join("→")}`);
  parts.push(`pk=[${r.pkKeys.join(",")}]`);
  if (r.fields?.length) parts.push(`fields=[${r.fields.join(",")}]`);
  else if (r.exclude?.length) parts.push(`exclude=[${r.exclude.join(",")}]`);
  else parts.push("all fields");
  return parts.join("; ");
}

async function main(): Promise<void> {
  const configPath = path.join(DB_DIR, "audit-config.json");
  const config: AuditConfig = JSON.parse(
    fs.readFileSync(configPath, "utf8"),
  );

  const resolved = resolveConfig(config);

  const pool = new Pool({ connectionString: DATABASE_URL });
  try {
    console.log("Подключение к PostgreSQL установлено.");

    const auditSql = fs.readFileSync(
      path.join(DB_DIR, "audit-log.sql"),
      "utf8",
    );
    await pool.query(auditSql);
    console.log("Общая таблица audit_log готова.");

    for (const r of resolved) {
      await pool.query(buildTriggerFunction(r));
      await pool.query(buildTrigger(r.table));
      console.log(`Триггер навешан на ${r.table} (${describeMode(r)})`);
    }

    console.log("Готово. Аудит включён.");
  } finally {
    await pool.end();
  }
}

export const setupAudit = main;

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main().catch((err) => {
    console.error("Ошибка:", err);
    process.exit(1);
  });
}