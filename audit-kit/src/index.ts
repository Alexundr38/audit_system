export { setupAudit } from "./core/setup-audit.js";
export { startAudit, stopAudit } from "./core/start-audit.js";
export { startAggregator, aggregateOnce } from "./core/aggregate-audit.js";
export { createAuditContext } from "./core/audit-context.js";
export type { AuditContextOptions, IsLogContext } from "./core/audit-context.js";
export type {
  AuditConfig,
  AuditExclusions,
  TableRule,
  SetupAuditOptions,
  StartAuditOptions,
  AuditSession,
  AggregatorOptions,
  AggregationResult,
  QualifiedName,
  ChainLink,
  ResolvedTable,
  DbSchema,
} from "./core/types.js";
