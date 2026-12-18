# relational-audit-kit

PostgreSQL audit logging for Node.js applications. It installs row triggers, stores field-level changes, and provides a worker function that groups changes into one JSONB record per transaction and configured root entity. Despite the package name, the current implementation supports PostgreSQL only; other relational database engines are not implemented yet.

The package is ESM and requires Node.js 18 or newer and PostgreSQL 13 or newer. Identifiers supplied in configuration must match `[A-Za-z_][A-Za-z0-9_$]*`. Uppercase letters are supported and preserved: for example, use `Users` or `userId` as written in the database, without adding SQL double quotes in the configuration. The library quotes identifiers when generating SQL, so PostgreSQL does not fold mixed-case names to lowercase. A table can be written by itself (`Users`) or with its schema (`public.Users`); spaces and punctuation inside an identifier are not supported.

## Install

From npm:

```sh
yarn add relational-audit-kit
```

The package installs its own PostgreSQL driver. Add `pg` separately only if your application imports the driver directly.

To try the current checkout before publishing, build and pack it, then install the tarball in a consumer project:

```sh
cd audit-kit
yarn pack --filename ../consumer/relational-audit-kit.tgz
cd ../consumer
yarn add file:./relational-audit-kit.tgz
```

`yarn pack` builds a clean `dist/` first. The archive contains the compiled ESM, TypeScript declarations, SQL templates, CLI commands, and this README.

## Configure audit triggers

`setupAudit` accepts a parsed configuration object. Each top-level key names a cluster; its tables are nested by foreign-key relationships. Primary and foreign keys are read from PostgreSQL catalogs, so they do not belong in the configuration.

```ts
import { setupAudit } from "relational-audit-kit";

await setupAudit({
  databaseUrl: process.env.DATABASE_URL!,
  sourceSchema: "public",
  auditSchema: "audit",
  config: {
    exclude: {
      fields: ["created_at", "updated_at"],
      tables: ["student_sessions", "internal.import_logs"],
    },
    students: {
      students: {
        tables: {
          gradebooks: {
            exclude: ["status"],
            tables: { gradebook_entries: {} },
          },
          student_documents: { exclude: ["document_number"] },
        },
      },
    },
  },
});
```

`exclude.fields` applies to every configured table. Cluster and table rules can add exclusions with their own `exclude` arrays, which child tables inherit. The global array form `exclude: ["created_at", "updated_at"]` also works. A table's `fields` list limits which fields are audited. If every field in that list is excluded, setup removes the table's audit trigger.

`exclude.tables` accepts table names in the source schema and qualified names such as `internal.import_logs`. Setup removes existing audit triggers for these tables even when they are absent from the clusters. An excluded parent can still link tracked children to their root entity.

If a child has multiple foreign keys to its configured parent, set `fk` on that child to the database constraint name. Rerunning setup applies field filters and table exclusions in one transaction and preserves audit history.

The raw log stores one row per changed field. It keeps `operation_id` to preserve ordering and transaction ID for grouping; new installations do not store a separate `operation` column. When upgrading an older audit schema, the legacy column is made nullable and historical values are retained.

## Start setup and aggregation together

For the usual always-on service, `startAudit` installs the configured triggers and starts the polling aggregator in the background. It returns an audit session as soon as setup and worker startup are complete. Call `stopAudit` when the host application wants to detach auditing:

```ts
import fs from "node:fs";
import { startAudit, stopAudit } from "relational-audit-kit";

const config = JSON.parse(fs.readFileSync("./audit-config.json", "utf8"));
const auditSession = await startAudit({
  databaseUrl: process.env.DATABASE_URL!,
  config,
  sourceSchema: "public",
  auditSchema: "audit",
  intervalMs: 60_000,
});

// On application shutdown or when disabling audit:
await stopAudit(auditSession);
```

`stopAudit()` removes the configured source-table triggers and their trigger functions, aggregates pending raw audit rows, and closes the worker connection. Audit tables and collected history remain in the database. The host application controls when this function is called; the library does not install process signal handlers.

The matching CLI command performs the same setup-and-run flow:

```sh
yarn run audit-run \
  --config ./audit-config.json \
  --database-url "$DATABASE_URL" \
  --source-schema public \
  --audit-schema audit \
  --interval 60000
```

`audit-run` is the continuous mode: it installs triggers first, then keeps aggregating until stopped. The separate `audit-setup` and `audit-aggregate` commands remain available when setup and worker lifecycle need to be managed independently.

## Record application context

Use `createAuditContext` with adapters for your application's database client. The executor must use the supplied transaction. For example, with Sequelize:

```ts
import { createAuditContext } from "relational-audit-kit";
import type { Transaction } from "sequelize";

const { recordIsLog, withAudit } = createAuditContext<Transaction>({
  execute: (transaction, sql, bind) => sequelize.query(sql, { transaction, bind }),
  transaction: (callback) => sequelize.transaction(callback),
});

await sequelize.transaction(async (transaction) => {
  await publication.update({ title }, { transaction });
  await recordIsLog(transaction, { userId, information: "Title edited" });
});

await withAudit({ userId }, async (transaction) => {
  await notification.destroy({ transaction });
});
```

`recordIsLog` saves application context in `audit.is_logs` before the transaction commits. `withAudit` opens a transaction, runs the callback, records its context, and returns the callback result. The callback must pass its transaction to the database writes. Use one context per transaction. Calling `recordIsLog` again in the same transaction replaces that context. Supply `auditSchema` if the audit uses a custom schema.

The aggregator joins context by PostgreSQL transaction ID. Aggregated records expose it through `user_id` and the `changes._is` object. Entries under table names still contain arrays of row changes. The `information` property is present only for nonblank text. Changes without context still aggregate, with a null `user_id` and no `_is` object. Each aggregation cycle clears processed raw rows and removes context from `is_logs` once the transaction has no pending raw rows, including transactions with no audited changes.

## Aggregate changes

`setupAudit` installs both raw and aggregated log tables and the PostgreSQL aggregation function. The function keeps the first old value and final new value for each field in a transaction. Net-zero groups, including an insert followed by a delete in the same transaction, are discarded and their raw rows are cleared.

Run one aggregation pass from application code:

```ts
import pg from "pg";
import { aggregateOnce } from "relational-audit-kit";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
try {
  const result = await aggregateOnce(pool, "audit");
  console.log(result); // { aggregated: 1, deleted: 4 }
} finally {
  await pool.end();
}
```

Or run a polling worker. In a library host, pass an `AbortSignal` to stop it; the library does not install process signal handlers or exit the host process:

```ts
import { startAggregator } from "relational-audit-kit";

const controller = new AbortController();
const worker = startAggregator({
  databaseUrl: process.env.DATABASE_URL!,
  intervalMs: 60_000,
  auditSchema: "audit",
  signal: controller.signal,
});

// Later, for example during application shutdown:
controller.abort();
await worker;
```

The CLI commands are also installed:

```sh
yarn run audit-setup --config ./audit-config.json --database-url "$DATABASE_URL"
yarn run audit-aggregate --database-url "$DATABASE_URL" --interval 60000
yarn run audit-aggregate --database-url "$DATABASE_URL" --once
```

`audit-setup` accepts `--source-schema` and `--audit-schema`. `audit-aggregate` accepts `--audit-schema`. A failed one-shot aggregation exits with a nonzero status.

## Database permissions and current limits

The account running setup needs permission to create the audit schema objects and triggers. At runtime, PostgreSQL triggers execute with the privileges of the user performing the source-table change. That application role needs permission to read referenced parent tables, insert into the audit table, and use its operation sequence. The aggregator role needs to read and delete raw log rows, insert aggregated rows, and use the aggregated table's sequence.

For custom audit schemas, setup and aggregation use the same schema name. Schema names must match `[A-Za-z_][A-Za-z0-9_$]*`; uppercase letters are supported and the name is quoted when placed in SQL.

Changes caused by cascade deletes can lose their root `cluster_row_key` when PostgreSQL has already removed or nulled the parent relationship before the child trigger resolves it. Such cascade grouping is not currently guaranteed; ordinary row changes with available parent rows are grouped by the configured root entity.

## License

MIT. See [LICENSE](./LICENSE).
