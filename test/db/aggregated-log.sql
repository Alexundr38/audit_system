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
--     ...
--   }
--
-- Multiple operations on the same row within one transaction are
-- merged into a single entry. Per field we keep only the FIRST
-- old_value and the LAST new_value (net effect of the transaction).
-- Fields that net out to no change (first_old == last_new) are dropped.
-- ============================================================

CREATE SCHEMA IF NOT EXISTS audit;

CREATE TABLE IF NOT EXISTS audit.audit_log_aggregated (
    id              BIGSERIAL PRIMARY KEY,
    transaction_id  BIGINT,                       -- database transaction id (atomic batch)
    cluster_name    TEXT NOT NULL,                -- cluster name from audit-config.json
    cluster_row_key JSONB,                        -- PK of the level-1 entity
    "timestamp"     TIMESTAMPTZ NOT NULL,         -- moment of change (min per group)
    changes         JSONB NOT NULL,               -- see format above
    aggregated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Grouping key: one aggregated row per (tx, cluster, entity).
CREATE UNIQUE INDEX IF NOT EXISTS uq_audit_log_aggregated_tx_cluster
    ON audit.audit_log_aggregated (transaction_id, cluster_name, cluster_row_key);

CREATE INDEX IF NOT EXISTS idx_audit_log_aggregated_tx
    ON audit.audit_log_aggregated (transaction_id);
CREATE INDEX IF NOT EXISTS idx_audit_log_aggregated_cluster
    ON audit.audit_log_aggregated (cluster_name, cluster_row_key);
CREATE INDEX IF NOT EXISTS idx_audit_log_aggregated_time
    ON audit.audit_log_aggregated ("timestamp");
CREATE INDEX IF NOT EXISTS idx_audit_log_aggregated_changes_gin
    ON audit.audit_log_aggregated USING GIN (changes);

-- ============================================================
-- audit.aggregate_audit_log()
-- Collapses audit_log by (transaction_id, cluster_name, cluster_row_key)
-- and deletes the processed rows. One call = one transaction.
-- Returns (aggregated, deleted) for logging.
-- ============================================================
CREATE OR REPLACE FUNCTION audit.aggregate_audit_log()
RETURNS TABLE(aggregated BIGINT, deleted BIGINT)
LANGUAGE plpgsql
SET search_path = public, audit, pg_temp
AS $$
DECLARE
    v_aggregated BIGINT;
    v_deleted    BIGINT;
BEGIN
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
        FROM audit.audit_log al
        WHERE al.transaction_id IS NOT NULL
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
        FROM audit.audit_log
        WHERE transaction_id IS NOT NULL
        GROUP BY transaction_id, cluster_name, cluster_row_key
    ),
    built AS (
        SELECT
            g.transaction_id,
            g.cluster_name,
            g.cluster_row_key,
            g.timestamp,
            COALESCE(c.changes, '{}'::jsonb) AS changes
        FROM groups g
        LEFT JOIN changes_by_group c
               ON c.transaction_id  = g.transaction_id
              AND c.cluster_name    = g.cluster_name
              AND c.cluster_row_key IS NOT DISTINCT FROM g.cluster_row_key
    ),
    inserted AS (
        INSERT INTO audit.audit_log_aggregated
            (transaction_id, cluster_name, cluster_row_key, "timestamp", changes)
        SELECT transaction_id, cluster_name, cluster_row_key, timestamp, changes
        FROM built
        ON CONFLICT (transaction_id, cluster_name, cluster_row_key) DO NOTHING
        RETURNING transaction_id, cluster_name, cluster_row_key
    ),
    deleted AS (
        DELETE FROM audit.audit_log
        WHERE operation_id IN (
            SELECT unnest(g.operation_ids)
            FROM groups g
            JOIN inserted i
              ON i.transaction_id  = g.transaction_id
             AND i.cluster_name    = g.cluster_name
             AND i.cluster_row_key IS NOT DISTINCT FROM g.cluster_row_key
        )
        RETURNING 1
    )
    SELECT
        (SELECT count(*) FROM inserted),
        (SELECT count(*) FROM deleted)
    INTO v_aggregated, v_deleted;

    RETURN QUERY SELECT v_aggregated, v_deleted;
END;
$$;