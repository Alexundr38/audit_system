export { setupAudit } from "./core/setup-audit.js";
export { startAggregator, aggregateOnce } from "./core/aggregate-audit.js";
export type {
  AuditConfig,
  TableRule,
  SetupAuditOptions,
  AggregatorOptions,
  AggregationResult,
  QualifiedName,
  ChainLink,
  ResolvedTable,
  DbSchema,
} from "./core/types.js";