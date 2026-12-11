CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  timezone TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS accounts (
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  username TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'student', 'invigilator')),
  PRIMARY KEY (tenant_id, username)
);
CREATE TABLE IF NOT EXISTS login_sessions (
  tenant_id TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  username TEXT NOT NULL,
  expires_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, token_hash),
  FOREIGN KEY (tenant_id, username) REFERENCES accounts(tenant_id, username) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS halls (
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  id TEXT NOT NULL,
  building TEXT NOT NULL,
  room TEXT NOT NULL,
  floor INTEGER NOT NULL,
  rows INTEGER NOT NULL CHECK (rows BETWEEN 1 AND 60),
  columns INTEGER NOT NULL CHECK (columns BETWEEN 1 AND 60),
  accessible INTEGER NOT NULL CHECK (accessible IN (0, 1)),
  active INTEGER NOT NULL CHECK (active IN (0, 1)),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, building, room)
);
CREATE TABLE IF NOT EXISTS seats (
  tenant_id TEXT NOT NULL,
  hall_id TEXT NOT NULL,
  row_no INTEGER NOT NULL,
  col_no INTEGER NOT NULL,
  usable INTEGER NOT NULL CHECK (usable IN (0, 1)),
  PRIMARY KEY (tenant_id, hall_id, row_no, col_no),
  FOREIGN KEY (tenant_id, hall_id) REFERENCES halls(tenant_id, id)
);
CREATE TABLE IF NOT EXISTS courses (
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  code TEXT NOT NULL,
  title TEXT NOT NULL,
  cohort TEXT NOT NULL,
  PRIMARY KEY (tenant_id, code)
);
CREATE TABLE IF NOT EXISTS students (
  tenant_id TEXT NOT NULL,
  reg_no TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  accessible INTEGER NOT NULL CHECK (accessible IN (0, 1)),
  PRIMARY KEY (tenant_id, reg_no),
  FOREIGN KEY (tenant_id, reg_no) REFERENCES accounts(tenant_id, username)
);
CREATE TABLE IF NOT EXISTS invigilators (
  tenant_id TEXT NOT NULL,
  staff_code TEXT NOT NULL,
  name TEXT NOT NULL,
  department TEXT NOT NULL,
  max_duties INTEGER NOT NULL CHECK (max_duties > 0),
  PRIMARY KEY (tenant_id, staff_code),
  FOREIGN KEY (tenant_id, staff_code) REFERENCES accounts(tenant_id, username)
);
CREATE TABLE IF NOT EXISTS invigilator_courses (
  tenant_id TEXT NOT NULL,
  staff_code TEXT NOT NULL,
  course_code TEXT NOT NULL,
  PRIMARY KEY (tenant_id, staff_code, course_code),
  FOREIGN KEY (tenant_id, staff_code) REFERENCES invigilators(tenant_id, staff_code) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, course_code) REFERENCES courses(tenant_id, code)
);
CREATE TABLE IF NOT EXISTS exams (
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  id TEXT NOT NULL,
  title TEXT NOT NULL,
  starts_at BIGINT NOT NULL,
  ends_at BIGINT NOT NULL CHECK (ends_at > starts_at),
  reporting_at BIGINT NOT NULL,
  reveal_minutes INTEGER NOT NULL CHECK (reveal_minutes BETWEEN 0 AND 120),
  diagonals INTEGER NOT NULL CHECK (diagonals IN (0, 1)),
  state TEXT NOT NULL CHECK (state IN ('DRAFT', 'ALLOCATED', 'PUBLISHED', 'REALLOCATING', 'COMPLETED')),
  revision INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, id)
);
CREATE TABLE IF NOT EXISTS enrollments (
  tenant_id TEXT NOT NULL,
  exam_id TEXT NOT NULL,
  reg_no TEXT NOT NULL,
  course_code TEXT NOT NULL,
  PRIMARY KEY (tenant_id, exam_id, reg_no),
  FOREIGN KEY (tenant_id, exam_id) REFERENCES exams(tenant_id, id),
  FOREIGN KEY (tenant_id, reg_no) REFERENCES students(tenant_id, reg_no),
  FOREIGN KEY (tenant_id, course_code) REFERENCES courses(tenant_id, code)
);
CREATE TABLE IF NOT EXISTS exam_halls (
  tenant_id TEXT NOT NULL,
  exam_id TEXT NOT NULL,
  hall_id TEXT NOT NULL,
  closed INTEGER NOT NULL DEFAULT 0 CHECK (closed IN (0, 1)),
  PRIMARY KEY (tenant_id, exam_id, hall_id),
  FOREIGN KEY (tenant_id, exam_id) REFERENCES exams(tenant_id, id),
  FOREIGN KEY (tenant_id, hall_id) REFERENCES halls(tenant_id, id)
);
CREATE TABLE IF NOT EXISTS exam_blocked_seats (
  tenant_id TEXT NOT NULL,
  exam_id TEXT NOT NULL,
  hall_id TEXT NOT NULL,
  row_no INTEGER NOT NULL,
  col_no INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, exam_id, hall_id, row_no, col_no),
  FOREIGN KEY (tenant_id, exam_id, hall_id) REFERENCES exam_halls(tenant_id, exam_id, hall_id),
  FOREIGN KEY (tenant_id, hall_id, row_no, col_no) REFERENCES seats(tenant_id, hall_id, row_no, col_no)
);
CREATE TABLE IF NOT EXISTS allocations (
  tenant_id TEXT NOT NULL,
  exam_id TEXT NOT NULL,
  reg_no TEXT NOT NULL,
  hall_id TEXT NOT NULL,
  row_no INTEGER NOT NULL,
  col_no INTEGER NOT NULL,
  allocated_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, exam_id, reg_no),
  UNIQUE (tenant_id, exam_id, hall_id, row_no, col_no),
  FOREIGN KEY (tenant_id, exam_id, reg_no) REFERENCES enrollments(tenant_id, exam_id, reg_no),
  FOREIGN KEY (tenant_id, exam_id, hall_id) REFERENCES exam_halls(tenant_id, exam_id, hall_id),
  FOREIGN KEY (tenant_id, hall_id, row_no, col_no) REFERENCES seats(tenant_id, hall_id, row_no, col_no)
);
CREATE TABLE IF NOT EXISTS duties (
  tenant_id TEXT NOT NULL,
  exam_id TEXT NOT NULL,
  hall_id TEXT NOT NULL,
  staff_code TEXT NOT NULL,
  PRIMARY KEY (tenant_id, exam_id, staff_code),
  FOREIGN KEY (tenant_id, exam_id, hall_id) REFERENCES exam_halls(tenant_id, exam_id, hall_id),
  FOREIGN KEY (tenant_id, staff_code) REFERENCES invigilators(tenant_id, staff_code)
);
CREATE TABLE IF NOT EXISTS duty_settings (
  tenant_id TEXT NOT NULL,
  exam_id TEXT NOT NULL,
  ratio INTEGER NOT NULL CHECK (ratio > 0),
  PRIMARY KEY (tenant_id, exam_id),
  FOREIGN KEY (tenant_id, exam_id) REFERENCES exams(tenant_id, id)
);
CREATE TABLE IF NOT EXISTS exam_invigilators (
  tenant_id TEXT NOT NULL,
  exam_id TEXT NOT NULL,
  staff_code TEXT NOT NULL,
  PRIMARY KEY (tenant_id, exam_id, staff_code),
  FOREIGN KEY (tenant_id, exam_id) REFERENCES exams(tenant_id, id),
  FOREIGN KEY (tenant_id, staff_code) REFERENCES invigilators(tenant_id, staff_code)
);
CREATE TABLE IF NOT EXISTS attendance (
  tenant_id TEXT NOT NULL,
  exam_id TEXT NOT NULL,
  reg_no TEXT NOT NULL,
  staff_code TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PRESENT', 'ABSENT')),
  barcode TEXT,
  marked_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, exam_id, reg_no),
  UNIQUE (tenant_id, barcode),
  FOREIGN KEY (tenant_id, exam_id, reg_no) REFERENCES allocations(tenant_id, exam_id, reg_no),
  FOREIGN KEY (tenant_id, staff_code) REFERENCES invigilators(tenant_id, staff_code)
);
CREATE TABLE IF NOT EXISTS audit (
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  id TEXT NOT NULL,
  exam_id TEXT,
  actor TEXT NOT NULL,
  event TEXT NOT NULL,
  detail TEXT NOT NULL,
  occurred_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS audit_exam_time ON audit(tenant_id, exam_id, occurred_at);
CREATE INDEX IF NOT EXISTS login_expiry ON login_sessions(tenant_id, expires_at);
