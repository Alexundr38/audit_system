import { createHash } from "node:crypto";

// PostgreSQL folds unquoted identifiers to lowercase. Keep a strict character
// allowlist, but accept uppercase characters so config names can match quoted
// mixed-case identifiers in existing databases.
const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_$]*$/;

export function assertIdentifier(name: string, label = "identifier"): void {
  if (!IDENTIFIER_RE.test(name)) {
    throw new Error(`Invalid ${label} "${name}"`);
  }
}

export function quoteIdentifier(name: string, label = "identifier"): string {
  assertIdentifier(name, label);
  return `"${name}"`;
}

export function quoteLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export function quoteQualifiedName(schema: string, name: string): string {
  return `${quoteIdentifier(schema, "schema name")}.${quoteIdentifier(name)}`;
}

/** Generate a stable PostgreSQL identifier within its 63-byte limit. */
export function generatedIdentifier(prefix: string, ...parts: string[]): string {
  const fullName = `${prefix}_${parts.join("_")}`;
  if (Buffer.byteLength(fullName, "utf8") <= 63) return fullName;

  const suffix = createHash("sha256").update(fullName).digest("hex").slice(0, 12);
  const maxPrefixBytes = 63 - suffix.length - 1;
  let shortened = "";
  for (const char of fullName) {
    if (Buffer.byteLength(shortened + char, "utf8") > maxPrefixBytes) break;
    shortened += char;
  }
  return `${shortened}_${suffix}`;
}

export function auditFunctionName(schema: string, table: string): string {
  return generatedIdentifier("audit_trigger", schema, table);
}

export function auditTriggerName(schema: string, table: string): string {
  return generatedIdentifier("trg_audit", schema, table);
}

export function legacyAuditTriggerName(table: string): string {
  return generatedIdentifier("trg_audit", table);
}
