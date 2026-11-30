export interface TableRule {
  fields?: string[];
  exclude?: string[];
  tables?: unknown;
}

export interface AuditConfig {
  exclude?: string[];
  [clusterOrKey: string]: unknown;
}

export interface QualifiedName {
  schema: string;
  table: string;
  full: string;
}

export interface ChainLink {
  table: QualifiedName;
  pkKeys: string[];
  fkKeys: string[];
}

export interface ResolvedTable {
  table: QualifiedName;
  clusterName: string;
  pkKeys: string[];
  fields?: string[];
  exclude?: string[];
  chain: ChainLink[];
}

export interface DbSchema {
  pks: Map<string, string[]>;
  fks: Map<string, Map<string, string[]>>;
}

export interface SetupAuditOptions {
  databaseUrl: string;
  config: AuditConfig;
  sourceSchema?: string;
  auditSchema?: string;
}

export interface AggregatorOptions {
  databaseUrl: string;
  intervalMs?: number;
  auditSchema?: string;
  once?: boolean;
}

export interface AggregationResult {
  aggregated: number;
  deleted: number;
}