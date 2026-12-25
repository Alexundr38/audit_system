-- ============================================================
-- Aggregated audit log.
-- One row = one group (transaction_id, cluster_name, cluster_row_key).
-- Filled by audit.aggregate_audit_log(), called by
-- src/aggregate-audit.ts on a schedule.
--
-- changes format:
--   {
--     "<table_name>": [
--       {
--         "row_key": {"id": 5},
--         "fields": [
--           {"field_name": "email", "old_value": "a", "new_value": "c"},
--           ...
--         ]
--       },
--       ...
--     ],
--     ...,
--     "_is": {"user_id": 42, "information": "optional application note"}
--   }
--
-- Multiple operations on the same row within one transaction are
-- merged into a single entry. Per field we keep only the FIRST
-- old_value and the LAST new_value (net effect of the transaction).
-- Fields that net out to no change (first_old == last_new) are dropped.
-- ============================================================

CREATE SCHEMA IF NOT EXISTS __AUDIT_SCHEMA__;

CREATE TABLE IF NOT EXISTS __AUDIT_SCHEMA__.is_logs (
    id              BIGSERIAL PRIMARY KEY,
    transaction_id  BIGINT NOT NULL UNIQUE,
    user_id         __AUDIT_USER_ID_TYPE__,
    "timestamp"     TIMESTAMPTZ NOT NULL DEFAULT statement_timestamp(),
    information     TEXT
);

CREATE TABLE IF NOT EXISTS __AUDIT_SCHEMA__.audit_log_aggregated (
    id              BIGSERIAL PRIMARY KEY,
    transaction_id  BIGINT,                       -- database transaction id (atomic batch)
    user_id         __AUDIT_USER_ID_TYPE__,       -- user id supplied by the application
    cluster_name    TEXT NOT NULL,                -- cluster name from audit-config.json
    cluster_row_key JSONB,                        -- PK of the level-1 entity
    "timestamp"     TIMESTAMPTZ NOT NULL,         -- moment of change (min per group)
    changes         JSONB NOT NULL,               -- see format above
    aggregated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE __AUDIT_SCHEMA__.audit_log_aggregated
    ADD COLUMN IF NOT EXISTS user_id __AUDIT_USER_ID_TYPE__;

-- Grouping key: one aggregated row per (tx, cluster, entity).
CREATE UNIQUE INDEX IF NOT EXISTS uq_audit_log_aggregated_tx_cluster
    ON __AUDIT_SCHEMA__.audit_log_aggregated (transaction_id, cluster_name, cluster_row_key);

CREATE INDEX IF NOT EXISTS idx_audit_log_aggregated_tx
    ON __AUDIT_SCHEMA__.audit_log_aggregated (transaction_id);
CREATE INDEX IF NOT EXISTS idx_audit_log_aggregated_cluster
    ON __AUDIT_SCHEMA__.audit_log_aggregated (cluster_name, cluster_row_key);
CREATE INDEX IF NOT EXISTS idx_audit_log_aggregated_time
    ON __AUDIT_SCHEMA__.audit_log_aggregated ("timestamp");
CREATE INDEX IF NOT EXISTS idx_audit_log_aggregated_changes_gin
    ON __AUDIT_SCHEMA__.audit_log_aggregated USING GIN (changes);

-- ============================================================
-- audit.aggregate_audit_log(bigint) and audit.aggregate_audit_log()
-- Collapses audit_log by (transaction_id, cluster_name, cluster_row_key)
-- and clears processed raw rows and application context. One call = one transaction.
-- Returns (aggregated, deleted) for logging.
-- ============================================================
CREATE OR REPLACE FUNCTION __AUDIT_SCHEMA__.aggregate_audit_log(p_transaction_id BIGINT)
RETURNS TABLE(aggregated BIGINT, deleted BIGINT)
LANGUAGE plpgsql
    SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_aggregated BIGINT;
    v_deleted    BIGINT;
BEGIN
    IF p_transaction_id IS NULL THEN
        -- Background workers can see the same committed rows.
        PERFORM pg_advisory_xact_lock(
            hashtext('postgres-audit-kit'), hashtext('__AUDIT_SCHEMA__')
        );
    ELSIF p_transaction_id IS DISTINCT FROM pg_current_xact_id_if_assigned()::text::bigint THEN
        RAISE EXCEPTION 'Scoped audit aggregation requires the current transaction';
    END IF;

    -- Replan with the actual transaction ID so a scoped call can use the
    -- transaction_id index even after repeated calls with a long-lived client.
    EXECUTE $aggregate$
    WITH per_field AS (
        -- One row per (tx, cluster, cluster_key, table, row_key, column).
        -- operation_id grows monotonically per row-change within a
        -- transaction, so ORDER BY operation_id reflects chronological order.
        SELECT
            al.transaction_id,
            al.cluster_name,
            al.cluster_row_key,
            al.table_name,
            al.row_key,
            al.column_name,
            (array_agg(al.old_value ORDER BY al.operation_id ASC))[1]  AS first_old_value,
            (array_agg(al.new_value ORDER BY al.operation_id DESC))[1] AS last_new_value
        FROM __AUDIT_SCHEMA__.audit_log al
        WHERE al.transaction_id IS NOT NULL
          AND ($1 IS NULL OR al.transaction_id = $1)
        GROUP BY
            al.transaction_id, al.cluster_name, al.cluster_row_key,
            al.table_name, al.row_key, al.column_name
    ),
    changed_fields AS (
        -- Drop fields whose net effect is "no change".
        SELECT * FROM per_field
        WHERE first_old_value IS DISTINCT FROM last_new_value
    ),
    per_row AS (
        SELECT
            transaction_id, cluster_name, cluster_row_key, table_name, row_key,
            jsonb_agg(
                jsonb_build_object(
                    'field_name', column_name,
                    'old_value',  first_old_value,
                    'new_value',  last_new_value
                )
                ORDER BY column_name
            ) AS fields
        FROM changed_fields
        GROUP BY transaction_id, cluster_name, cluster_row_key, table_name, row_key
    ),
    per_table AS (
        SELECT
            transaction_id, cluster_name, cluster_row_key, table_name,
            jsonb_agg(
                jsonb_build_object(
                    'row_key', row_key,
                    'fields',  fields
                )
                ORDER BY row_key::text
            ) AS entries
        FROM per_row
        GROUP BY transaction_id, cluster_name, cluster_row_key, table_name
    ),
    changes_by_group AS (
        SELECT
            transaction_id, cluster_name, cluster_row_key,
            jsonb_object_agg(table_name, entries) AS changes
        FROM per_table
        GROUP BY transaction_id, cluster_name, cluster_row_key
    ),
    groups AS (
        SELECT
            transaction_id, cluster_name, cluster_row_key,
            min("timestamp")                 AS timestamp,
            array_agg(DISTINCT operation_id) AS operation_ids
        FROM __AUDIT_SCHEMA__.audit_log
        WHERE transaction_id IS NOT NULL
          AND ($1 IS NULL OR transaction_id = $1)
        GROUP BY transaction_id, cluster_name, cluster_row_key
    ),
    built AS (
        SELECT
            g.transaction_id,
            g.cluster_name,
            g.cluster_row_key,
            g.timestamp,
            COALESCE(c.changes, '{}'::jsonb) AS changes,
            g.operation_ids
        FROM groups g
        LEFT JOIN changes_by_group c
               ON c.transaction_id  = g.transaction_id
              AND c.cluster_name    = g.cluster_name
              AND c.cluster_row_key IS NOT DISTINCT FROM g.cluster_row_key
    ),
    inserted AS (
        INSERT INTO __AUDIT_SCHEMA__.audit_log_aggregated
            (transaction_id, user_id, cluster_name, cluster_row_key, "timestamp", changes)
        SELECT b.transaction_id, i.user_id, b.cluster_name, b.cluster_row_key, b.timestamp,
               b.changes ||
               CASE WHEN i.transaction_id IS NULL THEN '{}'::jsonb
                    WHEN i.information IS NULL THEN
                        jsonb_build_object('_is', jsonb_build_object('user_id', i.user_id))
                    ELSE
                        jsonb_build_object('_is', jsonb_build_object(
                            'user_id', i.user_id, 'information', i.information
                        ))
               END
        FROM built b
        LEFT JOIN __AUDIT_SCHEMA__.is_logs i ON i.transaction_id = b.transaction_id
        WHERE b.changes <> '{}'::jsonb
        ON CONFLICT (transaction_id, cluster_name, cluster_row_key) DO NOTHING
        RETURNING transaction_id, cluster_name, cluster_row_key
    ),
    no_op_groups AS (
        SELECT transaction_id, cluster_name, cluster_row_key, operation_ids
        FROM built
        WHERE changes = '{}'::jsonb
    ),
    processed_groups AS (
        SELECT g.transaction_id, g.cluster_name, g.cluster_row_key, g.operation_ids
        FROM groups g
        JOIN inserted i
          ON i.transaction_id = g.transaction_id
         AND i.cluster_name = g.cluster_name
         AND i.cluster_row_key IS NOT DISTINCT FROM g.cluster_row_key
        UNION ALL
        SELECT transaction_id, cluster_name, cluster_row_key, operation_ids
        FROM no_op_groups
    ),
    deleted AS (
        DELETE FROM __AUDIT_SCHEMA__.audit_log
        WHERE operation_id IN (
            SELECT unnest(p.operation_ids)
            FROM processed_groups p
        )
        AND ($1 IS NULL OR transaction_id = $1)
        RETURNING 1
    )
    SELECT
        (SELECT count(*) FROM inserted),
        (SELECT count(*) FROM deleted)
    $aggregate$ INTO v_aggregated, v_deleted USING p_transaction_id;

    IF p_transaction_id IS NOT NULL AND EXISTS (
        SELECT 1
        FROM __AUDIT_SCHEMA__.audit_log
        WHERE transaction_id = p_transaction_id
    ) THEN
        RAISE EXCEPTION 'Unprocessed audit rows for the current transaction: apply changes after the final write';
    END IF;

    -- Read the remaining raw log after deletion so context stays available
    -- for every transaction that still has pending rows.
    EXECUTE $cleanup$
    DELETE FROM __AUDIT_SCHEMA__.is_logs i
    WHERE ($1 IS NULL OR i.transaction_id = $1)
      AND NOT EXISTS (
        SELECT 1
        FROM __AUDIT_SCHEMA__.audit_log al
        WHERE al.transaction_id = i.transaction_id
    )
    $cleanup$ USING p_transaction_id;

    RETURN QUERY SELECT v_aggregated, v_deleted;
END;
$$;

CREATE OR REPLACE FUNCTION __AUDIT_SCHEMA__.aggregate_audit_log()
RETURNS TABLE(aggregated BIGINT, deleted BIGINT)
LANGUAGE sql
    SET search_path = pg_catalog, pg_temp
AS $$
    SELECT * FROM __AUDIT_SCHEMA__.aggregate_audit_log(NULL::bigint)
$$;
