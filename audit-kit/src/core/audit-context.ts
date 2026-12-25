import { qualifyAuditSchema } from "./sql-template.js";

export interface IsLogContext {
  userId: number | string | null;
  information?: string;
}

type AuditWork<Transaction, Result> = (transaction: Transaction) => Promise<Result>;

export interface AuditContext<Transaction> {
  recordIsLog(transaction: Transaction, context?: Partial<IsLogContext>): Promise<void>;
  applyChanges(transaction: Transaction): Promise<void>;
  withAudit<Result>(callback: AuditWork<Transaction, Result>): Promise<Result>;
  withAudit<Result>(
    context: Partial<IsLogContext>,
    callback: AuditWork<Transaction, Result>
  ): Promise<Result>;
}

export interface AuditContextOptions<Transaction> {
  execute(
    transaction: Transaction,
    sql: string,
    bind: (number | string | null)[]
  ): Promise<unknown>;
  transaction<Result>(callback: (transaction: Transaction) => Promise<Result>): Promise<Result>;
  auditSchema?: string;
  getUserId?: () => IsLogContext["userId"] | undefined;
}

export interface SequelizeClient<Transaction> {
  query(
    sql: string,
    options: { transaction: Transaction; bind: (number | string | null)[] }
  ): Promise<unknown>;
  transaction<Result>(callback: (transaction: Transaction) => Promise<Result>): Promise<Result>;
}

/** Reuses the Sequelize instance that executes the application's writes. */
export function createSequelizeAudit<Transaction>(
  sequelize: SequelizeClient<Transaction>,
  options: Pick<AuditContextOptions<Transaction>, "auditSchema" | "getUserId"> = {}
) {
  return createAuditContext<Transaction>({
    ...options,
    execute: (transaction, sql, bind) => sequelize.query(sql, { transaction, bind }),
    transaction: (callback) => sequelize.transaction(callback),
  });
}

/** Binds application audit context to the same transaction as the data changes. */
export function createAuditContext<Transaction>(
  options: AuditContextOptions<Transaction>
): AuditContext<Transaction> {
  const schema = qualifyAuditSchema(options.auditSchema ?? "audit");

  function resolveContext(context: Partial<IsLogContext>): IsLogContext {
    const { userId = options.getUserId?.() ?? null, information } = context;
    return { userId, information };
  }

  async function recordIsLog(
    transaction: Transaction,
    context: Partial<IsLogContext> = {}
  ): Promise<void> {
    if (transaction == null) {
      throw new Error("recordIsLog requires an active transaction");
    }
    const { userId, information } = resolveContext(context);
    if (typeof userId === "number" && !Number.isSafeInteger(userId)) {
      throw new Error("userId must be a safe integer or a string");
    }
    await options.execute(
      transaction,
      `INSERT INTO ${schema}.is_logs (transaction_id, user_id, information)
       VALUES (pg_current_xact_id()::text::bigint, $1, $2::text)
       ON CONFLICT (transaction_id) DO UPDATE
       SET user_id = EXCLUDED.user_id,
           information = EXCLUDED.information,
           "timestamp" = EXCLUDED."timestamp"`,
      [userId, information?.trim() ? information : null]
    );
  }

  async function applyChanges(transaction: Transaction): Promise<void> {
    if (transaction == null) {
      throw new Error("applyChanges requires an active transaction");
    }
    await options.execute(
      transaction,
      `SELECT * FROM ${schema}.aggregate_audit_log(pg_current_xact_id()::text::bigint)`,
      []
    );
  }

  function withAudit<Result>(
    callback: AuditWork<Transaction, Result>
  ): Promise<Result>;
  function withAudit<Result>(
    context: Partial<IsLogContext>,
    callback: AuditWork<Transaction, Result>
  ): Promise<Result>;
  function withAudit<Result>(
    contextOrCallback: Partial<IsLogContext> | AuditWork<Transaction, Result>,
    callback?: AuditWork<Transaction, Result>
  ): Promise<Result> {
    const write = typeof contextOrCallback === "function" ? contextOrCallback : callback;
    if (!write) throw new Error("withAudit requires a callback");
    const context = resolveContext(typeof contextOrCallback === "function" ? {} : contextOrCallback);
    return options.transaction(async (transaction) => {
      const result = await write(transaction);
      await recordIsLog(transaction, context);
      await applyChanges(transaction);
      return result;
    });
  }

  return { recordIsLog, applyChanges, withAudit };
}
