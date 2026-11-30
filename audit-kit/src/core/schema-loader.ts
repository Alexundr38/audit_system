import pg from "pg";
import type { QualifiedName, DbSchema } from "./types.js";

export async function loadSchema(
  pool: pg.Pool,
  tables: QualifiedName[]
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
    [schemas, tableNames]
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
    [schemas, tableNames]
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
          `clusters or remove the redundant FK.`
      );
    }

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
            `only FKs that point to the whole PRIMARY KEY in the same order.`
        );
      }
    }

    childMap.set(parentFull, r.fk_columns);
  }

  return { pks, fks };
}