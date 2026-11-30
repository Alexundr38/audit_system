-- ============================================================
-- Логическая сущность «Учебный процесс»
-- Проверка СОСТАВНЫХ (composite) PK/FK.
-- Уровень 1: academic_periods  — PK (year, term)
-- Уровень 2: course_offerings  — PK (year, term, course_code),
--                                FK (year, term) → academic_periods
-- Уровень 3: course_grades     — PK (year, term, course_code, student_email),
--                                FK (year, term, course_code) → course_offerings
-- ============================================================

CREATE TABLE IF NOT EXISTS academic_periods (
    year          SMALLINT NOT NULL,
    term          SMALLINT NOT NULL CHECK (term IN (1, 2)),
    starts_at     DATE NOT NULL,
    ends_at       DATE NOT NULL,
    is_current    BOOLEAN NOT NULL DEFAULT false,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (year, term)
);

CREATE TABLE IF NOT EXISTS course_offerings (
    year           SMALLINT NOT NULL,
    term           SMALLINT NOT NULL,
    course_code    VARCHAR(20) NOT NULL,
    teacher_email  VARCHAR(120),
    capacity       SMALLINT NOT NULL DEFAULT 30 CHECK (capacity > 0),
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (year, term, course_code),
    FOREIGN KEY (year, term)
        REFERENCES academic_periods (year, term) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS course_grades (
    year           SMALLINT NOT NULL,
    term           SMALLINT NOT NULL,
    course_code    VARCHAR(20) NOT NULL,
    student_email  VARCHAR(120) NOT NULL,
    grade          SMALLINT NOT NULL CHECK (grade BETWEEN 2 AND 5),
    graded_at      DATE NOT NULL DEFAULT CURRENT_DATE,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (year, term, course_code, student_email),
    FOREIGN KEY (year, term, course_code)
        REFERENCES course_offerings (year, term, course_code) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_course_offerings_period
    ON course_offerings (year, term);
CREATE INDEX IF NOT EXISTS idx_course_grades_offering
    ON course_grades (year, term, course_code);