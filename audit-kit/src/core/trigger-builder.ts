import type { ChainLink, QualifiedName, ResolvedTable } from "./types.js";
import {
  auditFunctionName,
  auditTriggerName,
  legacyAuditTriggerName,
  quoteIdentifier,
  quoteLiteral,
  quoteQualifiedName,
} from "./identifiers.js";

function tableIdentifier(table: QualifiedName): string {
  return quoteQualifiedName(table.schema, table.table);
}

function columnIdentifier(table: QualifiedName, column: string): string {
  return `${tableIdentifier(table)}.${quoteIdentifier(column, "column name")}`;
}

function arrayLiteral(fields: string[] | undefined): string {
  if (!fields || fields.length === 0) return "NULL";
  return `ARRAY[${fields.map(quoteLiteral).join(", ")}]`;
}

function buildRowKeyExpr(
  pkKeys: string[],
  dataRef: "new_data" | "old_data"
): string {
  return `jsonb_build_object(${pkKeys
    .map((k) => `${quoteLiteral(k)}, ${dataRef} -> ${quoteLiteral(k)}`)
    .join(", ")})`;
}

function buildClusterRowKeySQL(chain: ChainLink[]): string {
  if (chain.length === 1) return "row_key";

  const isComplete = chain.slice(1).every((link) => link.fkKeys.length > 0);
  if (!isComplete) return "NULL::jsonb";

  const l1 = chain[0];
  const clusterKeyExpr = `jsonb_build_object(${l1.pkKeys
    .map((k) => `${quoteLiteral(k)}, ${columnIdentifier(l1.table, k)}`)
    .join(", ")})`;

  const joins: string[] = [];
  for (let i = 1; i < chain.length - 1; i++) {
    const parent = chain[i - 1];
    const child = chain[i];
    const conditions = child.fkKeys
      .map(
        (fk, j) =>
          `${columnIdentifier(child.table, fk)} = ${columnIdentifier(parent.table, parent.pkKeys[j])}`
      )
      .join(" AND ");
    joins.push(`JOIN ${tableIdentifier(child.table)} ON ${conditions}`);
  }

  const lastParent = chain[chain.length - 2];
  const current = chain[chain.length - 1];

  const whereFrom = (dataRef: "new_data" | "old_data") =>
    current.fkKeys
      .map(
        (fk, j) =>
          `${columnIdentifier(lastParent.table, lastParent.pkKeys[j])}::text = ${dataRef} ->> ${quoteLiteral(fk)}`
      )
      .join(" AND ");

  const fkArr = current.fkKeys.map(quoteLiteral).join(", ");
  const joinsSQL = joins.join("\n             ");

  return `(
    CASE
        WHEN new_data ?& ARRAY[${fkArr}] THEN
            (SELECT ${clusterKeyExpr}
             FROM ${tableIdentifier(l1.table)}
             ${joinsSQL}
             WHERE ${whereFrom("new_data")})
        WHEN old_data ?& ARRAY[${fkArr}] THEN
            (SELECT ${clusterKeyExpr}
             FROM ${tableIdentifier(l1.table)}
             ${joinsSQL}
             WHERE ${whereFrom("old_data")})
        ELSE NULL
    END
)`;
}

export function buildTriggerFunction(
  resolved: ResolvedTable,
  auditSchema: string
): string {
  const { table, clusterName, pkKeys, fields, exclude, chain } = resolved;

  const funcName = quoteQualifiedName(
    auditSchema,
    auditFunctionName(table.schema, table.table)
  );
  const auditLog = quoteQualifiedName(auditSchema, "audit_log");

  const includeArr = arrayLiteral(fields);
  const excludeArr = arrayLiteral(exclude);
  const pkArr = pkKeys.map(quoteLiteral).join(", ");
  const clusterSQL = buildClusterRowKeySQL(chain);

  return `
CREATE OR REPLACE FUNCTION ${funcName}()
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

    op_id := nextval('${quoteIdentifier(auditSchema, "audit schema")}."audit_log_operation_id_seq"');

    IF new_data ?& ARRAY[${pkArr}] THEN
        row_key := ${buildRowKeyExpr(pkKeys, "new_data")};
    ELSIF old_data ?& ARRAY[${pkArr}] THEN
        row_key := ${buildRowKeyExpr(pkKeys, "old_data")};
    END IF;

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

        INSERT INTO ${auditLog} (
            operation_id, transaction_id, row_key, cluster_row_key, cluster_name,
            table_name, "timestamp", column_name, old_value, new_value
        ) VALUES (
            op_id,
            pg_current_xact_id()::text::bigint,
            row_key,
            cluster_row_key,
            ${quoteLiteral(clusterName)},
            ${quoteLiteral(table.full)},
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

export function buildTrigger(qn: QualifiedName, auditSchema: string): string {
  const funcName = quoteQualifiedName(
    auditSchema,
    auditFunctionName(qn.schema, qn.table)
  );
  const trgName = quoteIdentifier(auditTriggerName(qn.schema, qn.table));
  const legacyTrgName = quoteIdentifier(legacyAuditTriggerName(qn.table));
  const table = tableIdentifier(qn);

  return `DROP TRIGGER IF EXISTS ${legacyTrgName} ON ${table};
DROP TRIGGER IF EXISTS ${trgName} ON ${table};
CREATE TRIGGER ${trgName}
AFTER INSERT OR UPDATE OR DELETE ON ${table}
FOR EACH ROW EXECUTE FUNCTION ${funcName}();`;
}

export function describeMode(r: ResolvedTable): string {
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
