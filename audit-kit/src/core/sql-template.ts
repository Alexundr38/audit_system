import { assertIdentifier, quoteIdentifier } from "./identifiers.js";
const AUDIT_SCHEMA_TOKEN = "__AUDIT_SCHEMA__";

export function assertSchemaName(name: string, label = "audit schema"): void {
  assertIdentifier(name, label);
}

export function renderAuditSql(template: string, schema: string, userIdType = "bigint"): string {
  const qualifiedSchema = qualifyAuditSchema(schema);
  return template
    .replaceAll(AUDIT_SCHEMA_TOKEN, () => qualifiedSchema)
    .replaceAll("__AUDIT_USER_ID_TYPE__", () => userIdType);
}

export function qualifyAuditSchema(schema: string): string {
  return quoteIdentifier(schema, "audit schema");
}
