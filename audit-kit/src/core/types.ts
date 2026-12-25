export interface TableRule {
  fields?: string[];
  exclude?: string[];
  fk?: string;
  tables?: unknown;
}

export interface AuditExclusions {
  fields?: string[];
  tables?: string[];
}

export interface AuditConfig {
  exclude?: string[] | AuditExclusions;
  user_id_type?: string;
  user_id_ref?: string;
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
  fks: Map<string, Map<string, ForeignKeyReference[]>>;
}

export interface ForeignKeyReference {
  name: string;
  columns: string[];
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
  signal?: AbortSignal;
  onError?: (error: unknown) => void;
}

export interface AuditSession {
  /** Stops aggregation, removes this session's source-table triggers, and flushes pending audit rows. */
  stop(): Promise<void>;
}

export type StartAuditOptions = SetupAuditOptions &
  Pick<AggregatorOptions, "intervalMs" | "onError">;

export interface AggregationResult {
  aggregated: number;
  deleted: number;
}
