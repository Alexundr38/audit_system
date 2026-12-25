import type pg from "pg";
import { assertIdentifier, quoteQualifiedName } from "./identifiers.js";
import type { AuditConfig } from "./types.js";

interface UserIdType {
  oid: string;
  sql: string;
}

export async function resolveUserIdType(
  client: pg.PoolClient,
  config: AuditConfig
): Promise<UserIdType> {
  const name = config.user_id_type === undefined ? "bigint" : config.user_id_type;
  if (typeof name !== "string" || !name.trim() || /[()]/.test(name)) {
    throw new Error("'user_id_type' must be a PostgreSQL type name without modifiers");
  }

  const { rows: [type] } = await client.query<UserIdType>(
    `SELECT t.oid::text AS oid, pg_catalog.format('%I.%I', n.nspname, t.typname) AS sql
       FROM pg_catalog.pg_type t
       JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
      WHERE t.oid = pg_catalog.to_regtype($1) AND t.typisdefined AND t.typtype <> 'p'`,
    [name]
  ).catch((error: unknown) => {
    throw new Error(`Invalid PostgreSQL user_id_type "${name}"`, { cause: error });
  });
  if (!type) throw new Error(`Invalid PostgreSQL user_id_type "${name}"`);

  const ref = config.user_id_ref;
  if (ref === undefined) return type;
  const parts = typeof ref === "string" ? ref.split(".") : [];
  if (parts.length !== 3) {
    throw new Error("'user_id_ref' must use the format schema.table.column");
  }
  const [schema, table, column] = parts;
  for (const part of parts) assertIdentifier(part, "user_id_ref identifier");

  const { rows: [target] } = await client.query<{ oid: string; type: string; modifier: number }>(
    `SELECT a.atttypid::text AS oid,
            pg_catalog.format_type(a.atttypid, a.atttypmod) AS type,
            a.atttypmod AS modifier
       FROM pg_catalog.pg_attribute a
       JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relname = $2 AND a.attname = $3
        AND c.relkind IN ('r', 'p', 'f') AND a.attnum > 0 AND NOT a.attisdropped`,
    [schema, table, column]
  );
  if (!target) throw new Error(`Column "${ref}" from 'user_id_ref' does not exist`);
  if (target.oid !== type.oid || target.modifier !== -1) {
    throw new Error(
      `'user_id_ref' column "${ref}" has type "${target.type}", expected user_id_type "${name}"`
    );
  }
  return type;
}

export async function updateUserIdColumns(
  client: pg.PoolClient,
  auditSchema: string,
  type: UserIdType
): Promise<void> {
  const { rows } = await client.query<{ table_name: string }>(
    `SELECT c.relname::text AS table_name
       FROM pg_catalog.pg_attribute a
       JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relname IN ('is_logs', 'audit_log_aggregated')
        AND a.attname = 'user_id' AND a.attnum > 0 AND NOT a.attisdropped
        AND (a.atttypid::text <> $2 OR a.atttypmod <> -1)
      ORDER BY c.relname`,
    [auditSchema, type.oid]
  );
  for (const { table_name } of rows) {
    const table = quoteQualifiedName(auditSchema, table_name);
    try {
      await client.query(
        `ALTER TABLE ${table} ALTER COLUMN user_id TYPE ${type.sql}
         USING user_id::text::${type.sql}`
      );
    } catch (error) {
      throw new Error(`Could not convert ${table}.user_id to ${type.sql}`, { cause: error });
    }
  }
}
