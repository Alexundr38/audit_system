import { qualifyAuditSchema } from "./sql-template.js";

export interface IsLogContext {
  userId: number | string | null;
  information?: string;
}

export interface AuditContextOptions<Transaction> {
  execute(transaction: Transaction, sql: string, bind: [number | string | null, string | null]): Promise<unknown>;
  transaction<Result>(callback: (transaction: Transaction) => Promise<Result>): Promise<Result>;
  auditSchema?: string;
}

/** Binds application audit context to the same transaction as the data changes. */
export function createAuditContext<Transaction>(options: AuditContextOptions<Transaction>) {
  const schema = qualifyAuditSchema(options.auditSchema ?? "audit");

  async function recordIsLog(transaction: Transaction, context: IsLogContext): Promise<void> {
    if (transaction == null) {
      throw new Error("recordIsLog requires an active transaction");
    }
    const { userId, information } = context;
    if (typeof userId === "number" && !Number.isSafeInteger(userId)) {
      throw new Error("userId must be a safe integer or a PostgreSQL bigint string");
    }
    await options.execute(
      transaction,
      `INSERT INTO ${schema}.is_logs (transaction_id, user_id, information)
       VALUES (pg_current_xact_id()::text::bigint, $1::bigint, $2::text)
       ON CONFLICT (transaction_id) DO UPDATE
       SET user_id = EXCLUDED.user_id,
           information = EXCLUDED.information,
           "timestamp" = EXCLUDED."timestamp"`,
      [userId, information?.trim() ? information : null]
    );
  }

  function withAudit<Result>(
    context: IsLogContext,
    callback: (transaction: Transaction) => Promise<Result>
  ): Promise<Result> {
    return options.transaction(async (transaction) => {
      const result = await callback(transaction);
      await recordIsLog(transaction, context);
      return result;
    });
  }

  return { recordIsLog, withAudit };
}
