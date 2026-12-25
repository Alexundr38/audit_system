import { removeAuditTriggers, setupAudit } from "./setup-audit.js";
import { createSequelizeAudit } from "./audit-context.js";
import type { AuditContextOptions, SequelizeClient } from "./audit-context.js";
import {
  assertAggregationInterval,
  DEFAULT_AGGREGATION_INTERVAL_MS,
  startAggregatorInBackground,
} from "./aggregate-audit.js";
import type { AuditSession, StartAuditOptions } from "./types.js";

/** Installs audit triggers, starts aggregation in the background, and returns a stoppable session. */
export async function startAudit(options: StartAuditOptions): Promise<AuditSession> {
  const {
    databaseUrl,
    config,
    sourceSchema,
    auditSchema,
    intervalMs = DEFAULT_AGGREGATION_INTERVAL_MS,
    onError,
  } = options;
  assertAggregationInterval(intervalMs);

  await setupAudit({ databaseUrl, config, sourceSchema, auditSchema });
  let stopWorker: () => Promise<void>;
  try {
    stopWorker = await startAggregatorInBackground({ databaseUrl, auditSchema, intervalMs, onError });
  } catch (error) {
    try {
      await removeAuditTriggers({ databaseUrl, config, sourceSchema, auditSchema });
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Failed to start audit aggregation and to remove installed audit triggers"
      );
    }
    throw error;
  }
  let stopPromise: Promise<void> | undefined;

  return {
    stop() {
      if (!stopPromise) {
        stopPromise = (async () => {
          try {
            await removeAuditTriggers({ databaseUrl, config, sourceSchema, auditSchema });
          } finally {
            await stopWorker();
          }
        })();
      }
      return stopPromise;
    },
  };
}

/** Stops a session returned by startAudit(). Safe to call more than once. */
export async function stopAudit(session: AuditSession): Promise<void> {
  await session.stop();
}

/** Installs auditing and returns the methods wired to the host's Sequelize instance. */
export async function startSequelizeAudit<Transaction>(
  sequelize: SequelizeClient<Transaction>,
  options: StartAuditOptions & Pick<AuditContextOptions<Transaction>, "getUserId">
) {
  const { auditSchema, getUserId, ...setup } = options;
  const context = createSequelizeAudit(sequelize, { auditSchema, getUserId });
  const session = await startAudit({ ...setup, auditSchema });
  return { ...context, stop: session.stop };
}
