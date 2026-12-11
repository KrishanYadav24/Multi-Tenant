import { randomUUID } from 'node:crypto';
import { generate } from './allocation.js';
import { addInvigilator, createExam, findExam, listHalls, saveHall } from './configuration.js';
import { audit } from './db.js';
import { assignDuties } from './duties.js';
import { code, field, flag, integer, list, record, requireThat } from './validation.js';

export function preparePlan(input) {
  const courses = list(input.courses, 'Courses').map((item) => {
    record(item, 'Course');
    const course = code(item.code, 'Course code');
    const count = integer(item.students, 'Student count', 1, 20_000);
    return { code: course, title: field(item.title || course, 'Course title'), count,
      accessible: integer(item.accessible ?? 0, 'Accessible places', 0, count) };
  });
  requireThat(courses.length && new Set(courses.map((course) => course.code)).size === courses.length,
    'Enter at least one course and use each course code once.');
  requireThat(courses.reduce((total, course) => total + course.count, 0) <= 20_000,
    'An exam can contain up to 20,000 candidates.');
  const halls = [...new Set(list(input.hallIds ?? [], 'Existing halls', 500))];
  const template = record(input.hallTemplate ?? {}, 'New hall settings');
  const count = integer(template.count ?? 0, 'New hall count', 0, 100);
  const newHalls = count ? {
    count, building: field(template.building, 'Building'), prefix: field(template.prefix || 'Hall', 'Room prefix', 40),
    rows: integer(template.rows, 'Rows', 1, 60), columns: integer(template.columns, 'Seats per row', 1, 60),
    floor: integer(template.floor, 'Floor', -10, 100), accessible: flag(template.accessible ?? false, 'Accessible'),
  } : null;
  requireThat(halls.length + count > 0 && halls.length + count <= 500, 'Select or create between 1 and 500 halls.');

  const staff = list(input.staffCodes ?? [], 'Existing invigilators').map((value) => code(value, 'Staff code'));
  const newStaff = list(input.newStaff ?? [], 'New invigilators').map((item) => {
    record(item, 'Invigilator');
    return { staffCode: code(item.staffCode, 'Staff code'), name: field(item.name, 'Invigilator name'),
      department: field(item.department || 'Examinations', 'Department'),
      courses: list(item.courses ?? [], 'Courses taught', 200).map((value) => code(value, 'Course code')) };
  });
  const allStaff = [...staff, ...newStaff.map((person) => person.staffCode)];
  requireThat(allStaff.length && new Set(allStaff).size === allStaff.length,
    'Select or enter at least one invigilator and use each staff code once.');

  const id = input.requestId ?? randomUUID();
  requireThat(typeof id === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id),
    'The planning request ID is invalid.');
  return { id, courses, halls, newHalls, staff, newStaff, allStaff,
    ratio: integer(input.ratio ?? 30, 'Students per invigilator', 1, 300),
    exam: { title: input.title, startsAt: input.startsAt, endsAt: input.endsAt, reportingAt: input.reportingAt } };
}

async function insertCandidates(tx, tenant, exam, courses) {
  const prefix = 'C-' + exam.replaceAll('-', '').slice(0, 12).toUpperCase();
  let next = 0;
  const candidates = courses.flatMap((course) => Array.from({ length: course.count }, (_, index) => {
    const number = String(++next).padStart(4, '0');
    return { reg: prefix + '-' + number, name: 'Candidate ' + number, course: course.code, accessible: Number(index < course.accessible) };
  }));
  for (let index = 0; index < candidates.length; index += 350) {
    const batch = candidates.slice(index, index + 350);
    const values = (columns) => batch.map(() => '(' + Array(columns).fill('?').join(', ') + ')').join(', ');
    await tx.run(`INSERT INTO accounts VALUES ${values(4)}`, ...batch.flatMap(({ reg }) => [tenant, reg, '!', 'student']));
    await tx.run(`INSERT INTO students VALUES ${values(5)}`, ...batch.flatMap(({ reg, name, accessible }) =>
      [tenant, reg, name, reg.toLowerCase() + '@example.invalid', accessible]));
    await tx.run(`INSERT INTO enrollments VALUES ${values(4)}`, ...batch.flatMap(({ reg, course }) => [tenant, exam, reg, course]));
  }
}

export async function createPlan(tx, user, plan) {
  const { tenant, username } = user;
  const prior = await tx.get('SELECT id FROM exams WHERE tenant_id = ? AND id = ?', tenant, plan.id);
  if (prior) {
    const previous = await tx.get(`SELECT id FROM audit WHERE tenant_id = ? AND exam_id = ?
      AND event = 'COURSE_COUNT_PLAN_CREATED' AND actor = ?`, tenant, plan.id, username);
    requireThat(previous, 'This planning request ID is already in use.', 409);
    return { id: plan.id, reused: true };
  }

  for (const staff of plan.staff) {
    const existing = await tx.get('SELECT staff_code FROM invigilators WHERE tenant_id = ? AND staff_code = ?', tenant, staff);
    requireThat(existing, `Invigilator ${staff} is unavailable to your campus.`, 403);
  }
  const hallIds = [...plan.halls];
  if (plan.newHalls) {
    const { count, prefix, ...configuration } = plan.newHalls;
    const used = new Set((await listHalls(tx, tenant)).filter((hall) => hall.building === configuration.building).map((hall) => hall.room));
    let number = 1;
    for (let index = 0; index < count; index++) {
      while (used.has(`${prefix} ${number}`)) number++;
      const { id } = await saveHall(tx, user, { ...configuration, room: `${prefix} ${number++}` });
      hallIds.push(id);
    }
  }

  const { id } = await createExam(tx, user, { ...plan.exam, hallIds, diagonals: true }, plan.id);
  for (const course of plan.courses) {
    await tx.run(`INSERT INTO courses VALUES (?, ?, ?, ?) ON CONFLICT (tenant_id, code) DO NOTHING`,
      tenant, course.code, course.title, '');
  }
  for (const person of plan.newStaff) await addInvigilator(tx, user, person, '!');
  await insertCandidates(tx, tenant, id, plan.courses);
  for (const staff of plan.allStaff) await tx.run('INSERT INTO exam_invigilators VALUES (?, ?, ?)', tenant, id, staff);
  const result = await generate(tx, user, id);
  const exam = await findExam(tx, tenant, id);
  const duties = await assignDuties(tx, user, exam, plan.ratio);
  await tx.run('INSERT INTO duty_settings VALUES (?, ?, ?)', tenant, id, plan.ratio);
  await audit(tx, tenant, username, 'COURSE_COUNT_PLAN_CREATED', id, {
    courses: plan.courses.map(({ code, count, accessible }) => ({ code, count, accessible })), assigned: result.assigned, duties,
  });
  return { id, ...result, duties };
}
