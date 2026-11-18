-- 1
INSERT INTO student_groups (code, faculty, course_year)
VALUES ('ИВТ-21-1', 'ФИТ', 1);

-- 2
INSERT INTO majors (code, title, budget_places)
VALUES ('09.03.04', 'Программная инженерия', 50);

-- 3
INSERT INTO departments (name, head_name)
VALUES ('Кафедра ИВТ', 'Иванов И.И.');

-- 4
INSERT INTO courses (title, code, credits, department_id)
VALUES ('Базы данных', 'DB-101', 4, 1);


-- END;
BEGIN;

INSERT INTO students (first_name, last_name, middle_name, email, group_id)
VALUES ('Иван', 'Петров', 'Сергеевич', 'аsfgffdвыыввыsffаыа@eапвафаle.com', 1);  -- id=1

INSERT INTO gradebooks (student_id, book_number)
VALUES (1, 'ЗК-08');                                             -- id=1

INSERT INTO gradebook_entries (gradebook_id, subject, grade, semester)
VALUES (1, 'Математика', 5, 1);                                   -- id=1

INSERT INTO student_documents (student_id, doc_type, doc_number, issued_by)
VALUES (1, 'passport', '4512 143456', 'ОВД');                     -- id=1

UPDATE gradebook_entries
SET subject = 'выывыввы'
where subject = 'Математика';

COMMIT;