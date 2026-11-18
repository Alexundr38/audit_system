-- ============================================================
-- Логическая сущность «Приёмная кампания»
-- Уровень 1: applicants
-- Уровень 2: majors (справочник-родитель), applications, applicant_exam_results
-- Уровень 3: application_documents
-- ============================================================

CREATE TABLE IF NOT EXISTS majors (
    id            SERIAL PRIMARY KEY,
    code          VARCHAR(20) NOT NULL UNIQUE,
    title         VARCHAR(150) NOT NULL,
    budget_places SMALLINT NOT NULL DEFAULT 0 CHECK (budget_places >= 0),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS applicants (
    id            SERIAL PRIMARY KEY,
    first_name    VARCHAR(60) NOT NULL,
    last_name     VARCHAR(60) NOT NULL,
    middle_name   VARCHAR(60),
    birth_date    DATE,
    email         VARCHAR(120) UNIQUE,
    phone         VARCHAR(20),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS applications (
    id            SERIAL PRIMARY KEY,
    applicant_id  INTEGER NOT NULL REFERENCES applicants (id) ON DELETE CASCADE,
    major_id      INTEGER NOT NULL REFERENCES majors (id) ON DELETE RESTRICT,
    status        VARCHAR(20) NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'accepted', 'rejected', 'withdrawn')),
    submitted_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (applicant_id, major_id)
);

CREATE TABLE IF NOT EXISTS applicant_exam_results (
    id            SERIAL PRIMARY KEY,
    applicant_id  INTEGER NOT NULL REFERENCES applicants (id) ON DELETE CASCADE,
    subject       VARCHAR(120) NOT NULL,
    score         SMALLINT NOT NULL CHECK (score BETWEEN 0 AND 100),
    exam_date     DATE NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (applicant_id, subject, exam_date)
);

CREATE TABLE IF NOT EXISTS application_documents (
    id             SERIAL PRIMARY KEY,
    application_id INTEGER NOT NULL REFERENCES applications (id) ON DELETE CASCADE,
    doc_type       VARCHAR(40) NOT NULL,
    file_name      VARCHAR(200),
    uploaded_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_applications_applicant          ON applications (applicant_id);
CREATE INDEX IF NOT EXISTS idx_applications_major              ON applications (major_id);
CREATE INDEX IF NOT EXISTS idx_applicant_exam_results_applicant ON applicant_exam_results (applicant_id);
CREATE INDEX IF NOT EXISTS idx_application_documents_a         ON application_documents (application_id);