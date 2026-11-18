-- ============================================================
-- Общая таблица аудита изменений.
-- Триггерные функции генерируются setup-audit.ts под каждую
-- таблицу из audit-config.json (с учётом правил полей и кластеров).
-- ============================================================


DO $$
BEGIN
    CREATE TYPE audit_operation AS ENUM ('INSERT', 'UPDATE', 'DELETE');
EXCEPTION
    WHEN duplicate_object THEN NULL;
END$$;

CREATE SEQUENCE IF NOT EXISTS audit_log_operation_id_seq;

CREATE TABLE IF NOT EXISTS audit_log (
    id              BIGSERIAL PRIMARY KEY,               -- id записи аудита
    operation_id    BIGINT NOT NULL,                     -- id операции (общий для всех полей одного изменения)??
    transaction_id  BIGINT,                              -- ID транзакции БД (pg_current_xact_id)
    row_key         JSONB,                               -- PK строки
    cluster_row_key JSONB,                               -- PK сущности-кластера (таблица уровня 1)
    cluster_name    TEXT NOT NULL,                       -- имя кластера из audit-config.json
    table_name      TEXT NOT NULL,
    operation       audit_operation NOT NULL,
    "timestamp"     TIMESTAMPTZ NOT NULL DEFAULT now(),
    column_name     TEXT NOT NULL,
    old_value       TEXT,
    new_value       TEXT
);

CREATE INDEX IF NOT EXISTS idx_audit_log_table_time       ON audit_log (table_name, "timestamp");
CREATE INDEX IF NOT EXISTS idx_audit_log_operation_id     ON audit_log (operation_id);
CREATE INDEX IF NOT EXISTS idx_audit_log_transaction_id   ON audit_log (transaction_id);
CREATE INDEX IF NOT EXISTS idx_audit_log_row_key          ON audit_log USING gin (row_key);
CREATE INDEX IF NOT EXISTS idx_audit_log_cluster_row_key  ON audit_log USING gin (cluster_row_key);
CREATE INDEX IF NOT EXISTS idx_audit_log_cluster          ON audit_log (cluster_name, "timestamp");