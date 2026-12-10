import { parse } from 'csv-parse/sync';
import { audit } from './db.js';
import { createRoleAccount, passwordHash } from './auth.js';
import { findExam } from './configuration.js';
import { HttpError, code, field, flag, list, record, requireThat } from './validation.js';

const kinds = ['courses', 'students', 'enrollments'];

export async function prepareRoster(input, format) {
  const entries = { courses: [], students: [], enrollments: [] };
  const issues = [];
  if (format === 'csv') {
    try {
      let headers;
      const lines = parse(input, {
        bom: true, skip_empty_lines: true, info: true, max_record_size: 4096,
        columns: (columns) => {
          headers = columns.map((value) => value.trim());
          requireThat(headers.includes('kind') && new Set(headers).size === headers.length,
            'CSV requires a kind column and unique headers.');
          return headers;
        },
      });
      for (const { record: row, info } of list(lines, 'CSV rows')) {
        const source = `Line ${info.lines}`;
        if (!kinds.includes(row.kind)) issues.push({ source, message: 'kind must be courses, students, or enrollments.' });
        else entries[row.kind].push({ row, source });
      }
    } catch (error) {
      throw new HttpError(400, 'Invalid CSV.', [{ source: `Line ${error.lines ?? 1}`, message: error.message }]);
    }
  } else {
    record(input, 'Roster');
    for (const kind of kinds) {
      entries[kind] = list(input[kind] ?? [], kind).map((row, i) => ({ row, source: `${kind} row ${i + 1}` }));
    }
  }
  const seen = { courses: new Set(), students: new Set(), enrollments: new Set() };
  for (const kind of kinds) {
    for (const entry of entries[kind]) {
      try {
        const row = record(entry.row, 'Roster row');
        if (kind === 'courses') {
          entry.value = { key: code(row.code, 'Course code'), title: field(row.title, 'Course title'),
            cohort: row.cohort ? code(row.cohort, 'Cohort') : '' };
        } else if (kind === 'students') {
          const email = field(row.email, 'Email', 254);
          requireThat(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email), 'Enter a valid email address.');
          entry.value = { key: code(row.regNo, 'Registration number'), name: field(row.name, 'Student name'), email,
            accessible: flag(row.accessible === '' ? false : (row.accessible ?? false), 'Accessibility'), password: row.password };
          if (row.password) requireThat(typeof row.password === 'string' && row.password.length >= 12 &&
            Buffer.byteLength(row.password) <= 72, 'Passwords require 12 characters and at most 72 UTF-8 bytes.');
        } else {
          entry.value = { key: code(row.regNo, 'Registration number'), course: code(row.courseCode, 'Course code') };
        }
        requireThat(!seen[kind].has(entry.value.key), `${entry.value.key} appears more than once.`);
        seen[kind].add(entry.value.key);
      } catch (error) {
        issues.push({ source: entry.source, message: error.message });
      }
    }
  }
  requireThat(!issues.length, 'Roster rejected. Correct the listed rows and upload again.', 400, issues);
  requireThat(kinds.some((kind) => entries[kind].length), 'Add at least one roster row.');
  for (const { value } of entries.students) {
    value.hash = value.password ? await passwordHash(value.password) : null;
    delete value.password;
  }
  return entries;
}

async function applyRows(rows, apply) {
  for (const { source, value } of rows) {
    try {
      await apply(value);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      throw new HttpError(error.status, 'Roster rejected. Correct the listed row and upload again.',
        [{ source, message: error.message }]);
    }
  }
}

export async function importRoster(tx, user, examId, entries) {
  const tenant = user.tenant;
  const exam = await findExam(tx, tenant, examId);
  requireThat(exam.state === 'DRAFT', 'Roster imports require a draft exam session.', 409);
  const courses = new Map((await tx.all('SELECT * FROM courses WHERE tenant_id = ?', tenant)).map((row) => [row.code, row]));
  const students = new Map((await tx.all('SELECT reg_no, accessible FROM students WHERE tenant_id = ?', tenant)).map((row) => [row.reg_no, row]));
  const locked = await tx.all(`SELECT n.reg_no, n.course_code FROM enrollments n JOIN exams e
    ON e.tenant_id = n.tenant_id AND e.id = n.exam_id WHERE n.tenant_id = ? AND e.state <> 'DRAFT'`, tenant);
  const lockedCourses = new Set(locked.map((entry) => entry.course_code));
  const lockedStudents = new Set(locked.map((entry) => entry.reg_no));
  await applyRows(entries.courses, async ({ key, title, cohort }) => {
    requireThat(!lockedCourses.has(key) || courses.get(key).cohort === cohort,
      `The cohort of ${key} is locked by a seating plan.`, 409);
    await tx.run(`INSERT INTO courses VALUES (?, ?, ?, ?) ON CONFLICT (tenant_id, code)
      DO UPDATE SET title = excluded.title, cohort = excluded.cohort`, tenant, key, title, cohort);
    courses.set(key, { code: key, cohort });
  });
  await applyRows(entries.students, async ({ key, name, email, accessible, hash }) => {
    requireThat(!lockedStudents.has(key) || students.get(key).accessible === accessible,
      `Accessibility for ${key} is locked by a seating plan.`, 409);
    await createRoleAccount(tx, tenant, key, hash ?? '!', 'student');
    if (hash) {
      await tx.run('UPDATE accounts SET password_hash = ? WHERE tenant_id = ? AND username = ?', hash, tenant, key);
      await tx.run('DELETE FROM login_sessions WHERE tenant_id = ? AND username = ?', tenant, key);
    }
    await tx.run(`INSERT INTO students VALUES (?, ?, ?, ?, ?) ON CONFLICT (tenant_id, reg_no)
      DO UPDATE SET name = excluded.name, email = excluded.email, accessible = excluded.accessible`,
    tenant, key, name, email, accessible);
    students.set(key, { reg_no: key, accessible });
  });
  await applyRows(entries.enrollments, async ({ key, course }) => {
    requireThat(students.has(key), `Unknown student ${key}.`);
    requireThat(courses.has(course), `Unknown course ${course}.`);
    await tx.run(`INSERT INTO enrollments VALUES (?, ?, ?, ?) ON CONFLICT (tenant_id, exam_id, reg_no)
      DO UPDATE SET course_code = excluded.course_code`, tenant, examId, key, course);
  });
  const counts = Object.fromEntries(kinds.map((kind) => [kind, entries[kind].length]));
  await audit(tx, tenant, user.username, 'ROSTER_IMPORTED', examId, counts);
  return counts;
}
