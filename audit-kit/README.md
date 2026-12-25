# relational-audit-kit

Audit PostgreSQL row changes from Node.js. The library installs triggers, records field changes, and aggregates them by database transaction and configured root entity. Applications can add the ID of the user who performed the action and an optional comment.

## Install

```sh
npm install relational-audit-kit
```

Requires Node.js 18+ and PostgreSQL 13+. Use ESM imports on Node.js 18. CommonJS can use `require("relational-audit-kit")` on Node.js versions with synchronous ESM loading enabled, such as Node.js 22.12+. The package includes its PostgreSQL driver. The Sequelize adapter uses your existing Sequelize instance.

## Configure

Create `audit-config.json`. This example tracks each row in `students` as a root entity and includes changes to its `gradebooks`.

```json
{
  "exclude": {
    "fields": ["created_at", "updated_at"],
    "tables": ["student_sessions", "internal.import_logs"]
  },
  "student_history": {
    "students": {
      "tables": {
        "gradebooks": { "exclude": ["status"] }
      }
    }
  }
}
```

- Each top-level key other than `exclude`, `user_id_type`, and `user_id_ref` names a cluster. Use table names as they appear in PostgreSQL, including case, without SQL quotes. A bare table name uses the source schema at the root and the parent's schema when nested.
- Use `fields` on a table to select specific columns. Global, cluster, and table exclusions accumulate down the hierarchy. The global array form `exclude: ["updated_at"]` also works. Setup removes a table's audit trigger if its entire explicit `fields` list is excluded.
- List tables in `exclude.tables` to remove their audit triggers, even when those tables are absent from the clusters. An excluded parent can still link tracked children to their root entity.
- Setup reads primary and foreign keys from PostgreSQL. Foreign keys between configured tables must reference the complete parent primary key in the same order. If a child has multiple foreign keys to its parent, set `fk` on the child to the constraint name.

To configure user IDs, add `"user_id_type": "uuid"` and optionally `"user_id_ref": "public.accounts.id"` at the top level. The default type is `bigint`. Use a PostgreSQL type name without length or precision modifiers. The type applies to `is_logs.user_id` and `audit_log_aggregated.user_id`. The optional reference validates one source column and its type during setup, without creating a foreign key. If a type change cannot convert the IDs already stored in either audit table, setup rolls back.

## Start and stop

Set `DATABASE_URL` to the PostgreSQL connection string. In a Sequelize application, start auditing once during application startup:

```ts
import { readFileSync } from "node:fs";
import { startSequelizeAudit } from "relational-audit-kit";
import type { Transaction } from "sequelize";

const audit = await startSequelizeAudit<Transaction>(sequelize, {
  databaseUrl: process.env.DATABASE_URL!,
  config: JSON.parse(readFileSync("./audit-config.json", "utf8")),
});
```

Use the same database for `databaseUrl` and `sequelize`. Defaults are `sourceSchema: "public"`, `auditSchema: "audit"`, and `intervalMs: 60_000`. Startup installs the schema and triggers, then starts the background worker.

In the application's shutdown handler, after pending writes finish, call `await audit.stop()`. It removes the configured triggers, flushes pending audit rows, and closes the worker's pool. The application manages its own shutdown signals and Sequelize connection. The triggers are shared by connections using the same database and audit schema.

For trigger auditing without Sequelize, use `startAudit({ databaseUrl, config, ... })`. It returns a session with `stop()`, also available as `stopAudit(session)`. You can run the same setup and worker from the terminal with `DATABASE_URL` set:

```sh
npx audit-run --config ./audit-config.json
```

## Attach an application user

**Pass the ID explicitly** when the handler already has the authenticated user:

```ts
await audit.withAudit({ userId: user.id }, async (transaction) => {
  await notification.destroy({ transaction });
});
```

`withAudit` opens a transaction, runs the callback, records application context, aggregates that transaction, then returns the callback's result. Pass its transaction to the database writes. Supply UUIDs and numeric IDs outside JavaScript's safe integer range as strings.

**Resolve the ID per request** with the optional synchronous `getUserId` callback. For example, plain Node.js can use `AsyncLocalStorage`:

```ts
import { AsyncLocalStorage } from "node:async_hooks";
import { startSequelizeAudit } from "relational-audit-kit";
import type { Transaction } from "sequelize";

const currentUser = new AsyncLocalStorage<number>();
const audit = await startSequelizeAudit<Transaction>(sequelize, {
  databaseUrl,
  config,
  getUserId: () => currentUser.getStore(),
});

function updateTitle(userId: number, title: string) {
  // userId comes from server-side authentication.
  return currentUser.run(userId, () =>
    audit.withAudit((transaction) => publication.update({ title }, { transaction }))
  );
}
```

Read the ID from the current request's context, such as `AsyncLocalStorage` or NestJS CLS, so overlapping requests can share one adapter. An explicit ID overrides the resolver, including `null` for an action without a user. If neither supplies an ID, `user_id` is `NULL`. The optional `information` field is a text comment.

**Reuse an open transaction** with `recordIsLog` and `applyChanges`:

```ts
await sequelize.transaction(async (transaction) => {
  await publication.update({ title }, { transaction });
  await audit.recordIsLog(transaction, { information: "Title edited" });
  await audit.applyChanges(transaction);
});
```

The preceding example takes the user from `getUserId`. You can also pass `userId` explicitly or omit the context argument. `recordIsLog` saves one context per transaction and replaces it on a repeated call. Call `applyChanges` after the final write and before commit. It aggregates only the current transaction. If you omit it, the background worker can process the changes after commit. Audit records roll back with the transaction.

`createSequelizeAudit(sequelize, { auditSchema, getUserId })` returns these methods when setup and the worker are managed separately. For another client, use `createAuditContext({ execute, transaction, auditSchema, getUserId })`. Supply `execute(tx, sql, bind)` to run a parameterized query in the given transaction and `transaction(callback)` to open, commit, or roll back a transaction around the callback.

## Run aggregation separately

```sh
npx audit-setup --config ./audit-config.json
npx audit-aggregate --once
```

`audit-setup` installs the audit objects and triggers. Omit `--once` to keep the aggregation worker running. All CLI commands accept `--database-url` or read `DATABASE_URL`. Use the same `--audit-schema` for setup and aggregation when overriding the default.

Programmatic equivalents are `setupAudit(options)`, `aggregateOnce(pool, auditSchema)`, and `startAggregator({ databaseUrl, auditSchema, intervalMs, once, signal, onError })`. Pass a `pg.Pool` to `aggregateOnce`, which returns `{ aggregated, deleted }`. Abort the `signal` to stop a continuous `startAggregator` run.

## Read the history

Query `audit.audit_log_aggregated` after commit. Each record has a `transaction_id`, `cluster_name`, `cluster_row_key`, and `changes` object. Table entries hold row and field changes. When application context exists, `user_id` also appears in `changes._is` along with any nonblank `information`. Changes made directly in SQL still aggregate, with `user_id` set to `NULL` and no `_is` entry.

```sql
SELECT transaction_id, cluster_name, cluster_row_key, user_id, changes
FROM audit.audit_log_aggregated
ORDER BY id DESC
LIMIT 10;
```

Aggregation keeps the first and last value of each changed field and discards net-zero changes. It clears processed rows from `audit_log` and removes the matching context from `is_logs` once no raw rows remain for that transaction.

## Permissions and limits

Use a database role with rights to manage the source-table triggers and install or update audit objects for setup and startup. Source writes need read access to referenced parent rows, permission to insert into `audit_log`, and access to its sequences. Recording context also needs read, insert, and update access to `is_logs` and access to its sequence. Aggregation reads and deletes processed rows from `audit_log` and `is_logs`, reads and inserts rows in `audit_log_aggregated`, and uses the aggregate table's sequence.

Audit triggers cover row-level `INSERT`, `UPDATE`, and `DELETE`. `TRUNCATE` is outside their scope. A cascade delete can leave a child change without its root key if the parent row is already gone when the trigger runs.

MIT, see [LICENSE](./LICENSE).
