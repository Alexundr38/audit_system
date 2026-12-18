import { removeAuditTriggers, setupAudit } from "./setup-audit.js";
import { startAggregatorInBackground } from "./aggregate-audit.js";
import type { AuditSession, StartAuditOptions } from "./types.js";

const MAX_TIMER_MS = 2_147_483_647;

/** Installs audit triggers, starts aggregation in the background, and returns a stoppable session. */
export async function startAudit(options: StartAuditOptions): Promise<AuditSession> {
  const { databaseUrl, config, sourceSchema, auditSchema, intervalMs, onError } = options;

  if (
    intervalMs !== undefined &&
    (!Number.isSafeInteger(intervalMs) || intervalMs < 1 || intervalMs > MAX_TIMER_MS)
  ) {
    throw new Error(`intervalMs must be an integer between 1 and ${MAX_TIMER_MS}`);
  }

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
