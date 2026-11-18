-- ============================================================
-- Логическая сущность «Преподаватель»
-- Уровень 1: teachers
-- Уровень 2: departments (справочник-родитель), courses (справочник-ребёнок для departments),
--            course_assignments, teacher_documents
-- ============================================================

CREATE TABLE IF NOT EXISTS departments (
    id          SERIAL PRIMARY KEY,
    name        VARCHAR(150) NOT NULL UNIQUE,
    head_name   VARCHAR(120),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS courses (
    id            SERIAL PRIMARY KEY,
    title         VARCHAR(150) NOT NULL,
    code          VARCHAR(20) UNIQUE,
    credits       SMALLINT NOT NULL DEFAULT 3 CHECK (credits > 0),
    department_id INTEGER REFERENCES departments (id) ON DELETE SET NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS teachers (
    id            SERIAL PRIMARY KEY,
    first_name    VARCHAR(60) NOT NULL,
    last_name     VARCHAR(60) NOT NULL,
    middle_name   VARCHAR(60),
    email         VARCHAR(120) UNIQUE,
    degree        VARCHAR(40),
    department_id INTEGER REFERENCES departments (id) ON DELETE SET NULL,
    hired_at      DATE NOT NULL DEFAULT CURRENT_DATE,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS teacher_documents (
    id            SERIAL PRIMARY KEY,
    teacher_id    INTEGER NOT NULL REFERENCES teachers (id) ON DELETE CASCADE,
    doc_type      VARCHAR(40) NOT NULL,       -- 'diploma' | 'certificate' | 'contract'
    doc_number    VARCHAR(60) NOT NULL,
    issued_at     DATE,
    issued_by     VARCHAR(200),
    is_verified   BOOLEAN NOT NULL DEFAULT false,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (teacher_id, doc_type, doc_number)
);

CREATE TABLE IF NOT EXISTS course_assignments (
    id            SERIAL PRIMARY KEY,
    teacher_id    INTEGER NOT NULL REFERENCES teachers (id) ON DELETE CASCADE,
    course_id     INTEGER NOT NULL REFERENCES courses (id) ON DELETE CASCADE,
    semester      SMALLINT NOT NULL CHECK (semester BETWEEN 1 AND 12),
    year          SMALLINT NOT NULL DEFAULT EXTRACT(YEAR FROM now())::smallint,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (teacher_id, course_id, semester, year)
);

CREATE INDEX IF NOT EXISTS idx_teachers_department_id         ON teachers (department_id);
CREATE INDEX IF NOT EXISTS idx_teacher_documents_teacher      ON teacher_documents (teacher_id);
CREATE INDEX IF NOT EXISTS idx_course_assignments_teacher     ON course_assignments (teacher_id);
CREATE INDEX IF NOT EXISTS idx_course_assignments_course      ON course_assignments (course_id);