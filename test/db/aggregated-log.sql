-- ============================================================
-- Агрегированная таблица аудита.
-- Одна строка = одна группа (transaction_id, cluster_name, cluster_row_key).
-- Заполняется функцией aggregate_audit_log(), которую вызывает
-- воркер src/aggregate-audit.ts по расписанию.
--
-- Формат changes:
--   {
--     "<table_name>": [
--       {
--         "row_key":   {"id": 5},
--         "operation": "INSERT" | "UPDATE" | "DELETE",
--         "fields": [
--           {"field_name": "email", "old_value": "a", "new_value": "b"},
--           ...
--         ]
--       },
--       ...
--     ],
--     ...
--   }
-- ============================================================

CREATE TABLE IF NOT EXISTS audit_log_aggregated (
    id              BIGSERIAL PRIMARY KEY,
    transaction_id  BIGINT,                       -- ID транзакции БД (атомарный пакет изменений)
    cluster_name    TEXT NOT NULL,                -- имя кластера из audit-config.json
    cluster_row_key JSONB,                        -- PK сущности уровня 1
    "timestamp"     TIMESTAMPTZ NOT NULL,         -- момент изменения (min по группе)
    changes         JSONB NOT NULL,
    aggregated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_audit_log_aggregated_tx_cluster
    ON audit_log_aggregated (transaction_id, cluster_name, cluster_row_key);

CREATE INDEX IF NOT EXISTS idx_audit_log_aggregated_tx
    ON audit_log_aggregated (transaction_id);
CREATE INDEX IF NOT EXISTS idx_audit_log_aggregated_cluster
    ON audit_log_aggregated (cluster_name, cluster_row_key);
CREATE INDEX IF NOT EXISTS idx_audit_log_aggregated_time
    ON audit_log_aggregated ("timestamp");
CREATE INDEX IF NOT EXISTS idx_audit_log_aggregated_changes_gin
    ON audit_log_aggregated USING GIN (changes);

-- ============================================================
-- Агрегация: сворачивает audit_log по группе
-- (transaction_id, cluster_name, cluster_row_key) и удаляет
-- обработанные строки. Один вызов = одна транзакция.
-- Возвращает (aggregated, deleted) для логов.
-- ============================================================
CREATE OR REPLACE FUNCTION aggregate_audit_log()
RETURNS TABLE(aggregated BIGINT, deleted BIGINT) AS $$
DECLARE
    v_aggregated BIGINT;
    v_deleted    BIGINT;
BEGIN
    WITH groups AS (
        SELECT
            transaction_id,
            cluster_name,
            cluster_row_key,
            min("timestamp")                 AS timestamp,
            array_agg(DISTINCT operation_id) AS operation_ids
        FROM audit_log
        WHERE transaction_id IS NOT NULL
        GROUP BY transaction_id, cluster_name, cluster_row_key
    ),
    built AS (
        SELECT
            g.transaction_id,
            g.cluster_name,
            g.cluster_row_key,
            g.timestamp,
            (
                SELECT jsonb_object_agg(t.table_name, t.entries)
                FROM (
                    SELECT
                        per_op.table_name,
                        jsonb_agg(
                            jsonb_build_object(
                                'row_key',   per_op.row_key,
                                'operation', per_op.operation,
                                'fields',    per_op.fields
                            )
                            ORDER BY per_op.operation_id
                        ) AS entries
                    FROM (
                        SELECT
                            al.operation_id,
                            al.table_name,
                            al.row_key,
                            al.operation,
                            jsonb_agg(
                                jsonb_build_object(
                                    'field_name', al.column_name,
                                    'old_value',  al.old_value,
                                    'new_value',  al.new_value
                                )
                                ORDER BY al.column_name
                            ) AS fields
                        FROM audit_log al
                        WHERE al.operation_id = ANY(g.operation_ids)
                        GROUP BY al.operation_id, al.table_name, al.row_key, al.operation
                    ) per_op
                    GROUP BY per_op.table_name
                ) t
            ) AS changes
        FROM groups g
    ),
    inserted AS (
        INSERT INTO audit_log_aggregated
            (transaction_id, cluster_name, cluster_row_key, "timestamp", changes)
        SELECT transaction_id, cluster_name, cluster_row_key, timestamp, changes
        FROM built
        ON CONFLICT (transaction_id, cluster_name, cluster_row_key) DO NOTHING
        RETURNING transaction_id, cluster_name, cluster_row_key
    ),
    deleted AS (
        DELETE FROM audit_log
        WHERE operation_id IN (
            SELECT unnest(g.operation_ids)
            FROM groups g
            JOIN inserted i
              ON i.transaction_id  = g.transaction_id
             AND i.cluster_name    = g.cluster_name
             AND i.cluster_row_key = g.cluster_row_key
        )
        RETURNING 1
    )
    SELECT
        (SELECT count(*) FROM inserted),
        (SELECT count(*) FROM deleted)
    INTO v_aggregated, v_deleted;

    RETURN QUERY SELECT v_aggregated, v_deleted;
END;
$$ LANGUAGE plpgsql;