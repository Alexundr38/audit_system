-- ============================================================
-- Логическая сущность «Студент»
-- Уровень 1: students
-- Уровень 2: gradebooks, student_documents
-- Уровень 3: gradebook_entries
-- ============================================================

CREATE TABLE IF NOT EXISTS student_groups (
    id            SERIAL PRIMARY KEY,
    code          VARCHAR(20) NOT NULL UNIQUE,
    faculty       VARCHAR(120) NOT NULL,
    course_year   SMALLINT NOT NULL CHECK (course_year BETWEEN 1 AND 6),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS students (
    id            SERIAL PRIMARY KEY,
    first_name    VARCHAR(60) NOT NULL,
    last_name     VARCHAR(60) NOT NULL,
    middle_name   VARCHAR(60),
    birth_date    DATE,
    email         VARCHAR(120) UNIQUE,
    group_id      INTEGER REFERENCES student_groups (id) ON DELETE SET NULL,
    enrolled_at   DATE NOT NULL DEFAULT CURRENT_DATE,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS gradebooks (
    id            SERIAL PRIMARY KEY,
    student_id    INTEGER NOT NULL UNIQUE REFERENCES students (id) ON DELETE CASCADE,
    book_number   VARCHAR(20) NOT NULL UNIQUE,
    issued_at     DATE NOT NULL DEFAULT CURRENT_DATE,
    status        VARCHAR(20) NOT NULL DEFAULT 'active'
                  CHECK (status IN ('active', 'closed', 'lost')),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS student_documents (
    id            SERIAL PRIMARY KEY,
    student_id    INTEGER NOT NULL REFERENCES students (id) ON DELETE CASCADE,
    doc_type      VARCHAR(40) NOT NULL,
    doc_number    VARCHAR(60) NOT NULL,
    issued_at     DATE,
    issued_by     VARCHAR(200),
    is_verified   BOOLEAN NOT NULL DEFAULT false,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (student_id, doc_type, doc_number)
);

CREATE TABLE IF NOT EXISTS gradebook_entries (
    id            SERIAL PRIMARY KEY,
    gradebook_id  INTEGER NOT NULL REFERENCES gradebooks (id) ON DELETE CASCADE,
    subject       VARCHAR(120) NOT NULL,
    grade         SMALLINT NOT NULL CHECK (grade BETWEEN 2 AND 5),
    semester      SMALLINT NOT NULL CHECK (semester BETWEEN 1 AND 12),
    passed_at     DATE,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_students_group_id           ON students (group_id);
CREATE INDEX IF NOT EXISTS idx_student_documents_student   ON student_documents (student_id);
CREATE INDEX IF NOT EXISTS idx_gradebook_entries_gb        ON gradebook_entries (gradebook_id);