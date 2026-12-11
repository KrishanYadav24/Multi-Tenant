import { randomUUID } from 'node:crypto';
import { audit } from './db.js';
import { code, field, flag, integer, list, record, requireThat, timestamp } from './validation.js';

export async function findExam(tx, tenant, id) {
  const exam = await tx.get('SELECT * FROM exams WHERE tenant_id = ? AND id = ?', tenant, id);
  requireThat(exam, 'This exam session is unavailable to your campus.', 403);
  return exam;
}

export async function findHall(tx, tenant, id) {
  const hall = await tx.get('SELECT * FROM halls WHERE tenant_id = ? AND id = ?', tenant, id);
  requireThat(hall, 'This hall is unavailable to your campus.', 403);
  return hall;
}

export function coordinates(items, rows, columns) {
  const keys = new Set();
  return list(items ?? [], 'Blocked seats', rows * columns).map((item) => {
    record(item, 'Seat');
    const row = integer(item.row, 'Seat row', 1, rows);
    const column = integer(item.column, 'Seat column', 1, columns);
    const key = `${row}:${column}`;
    requireThat(!keys.has(key), `Seat ${row}–${column} is listed twice.`);
    keys.add(key);
    return [row, column];
  });
}

export async function listHalls(tx, tenant) {
  const halls = await tx.all('SELECT * FROM halls WHERE tenant_id = ? ORDER BY building, room', tenant);
  const blocks = await tx.all('SELECT hall_id, row_no AS row, col_no AS column FROM seats WHERE tenant_id = ? AND usable = 0 ORDER BY row_no, col_no', tenant);
  const byHall = Map.groupBy(blocks, (seat) => seat.hall_id);
  return halls.map((hall) => ({ ...hall, blocked: (byHall.get(hall.id) ?? []).map(({ row, column }) => ({ row, column })) }));
}

export async function saveHall(tx, user, input, id = randomUUID(), updating = false) {
  const tenant = user.tenant;
  const building = field(input.building, 'Building');
  const room = field(input.room, 'Room', 48);
  const floor = integer(input.floor, 'Floor', -10, 100);
  const rows = integer(input.rows, 'Rows', 1, 60);
  const columns = integer(input.columns, 'Columns', 1, 60);
  const accessible = flag(input.accessible ?? false, 'Accessible');
  const active = flag(input.active ?? true, 'Active');
  const blocked = coordinates(input.blocked, rows, columns);
  const existing = updating && await findHall(tx, tenant, id);
  const duplicate = await tx.get('SELECT id FROM halls WHERE tenant_id = ? AND building = ? AND room = ? AND id <> ?',
    tenant, building, room, id);
  requireThat(!duplicate, 'That building already has a hall with this room number.', 409);

  if (existing) {
    const archived = await tx.get(`SELECT e.state, h.closed FROM exam_halls h
      JOIN exams e ON e.tenant_id = h.tenant_id AND e.id = h.exam_id
      WHERE h.tenant_id = ? AND h.hall_id = ? AND e.state <> 'DRAFT'
      ORDER BY CASE WHEN h.closed = 0 AND e.state <> 'COMPLETED' THEN 0 ELSE 1 END LIMIT 1`, tenant, id);
    if (archived) {
      const previous = await tx.all('SELECT row_no, col_no FROM seats WHERE tenant_id = ? AND hall_id = ? AND usable = 0', tenant, id);
      const blocks = new Set(blocked.map((seat) => seat.join(':')));
      const same = ['building', 'room', 'floor', 'rows', 'columns', 'accessible'].every((key) =>
        existing[key] === { building, room, floor, rows, columns, accessible }[key])
        && previous.length === blocked.length && previous.every((seat) => blocks.has(`${seat.row_no}:${seat.col_no}`));
      requireThat(same, 'This hall has seating history. Configure new blocks through the exam session.', 409);
      requireThat(active || archived.closed || archived.state === 'COMPLETED',
        'Close the hall in its scheduled exam before deactivating it.', 409);
      await tx.run('UPDATE halls SET active = ? WHERE tenant_id = ? AND id = ?', active, tenant, id);
      await audit(tx, tenant, user.username, 'HALL_UPDATED', null, { hall: id, building, room, active });
      return { id };
    }
    await tx.run('UPDATE halls SET building = ?, room = ?, floor = ?, rows = ?, columns = ?, accessible = ?, active = ? WHERE tenant_id = ? AND id = ?',
      building, room, floor, rows, columns, accessible, active, tenant, id);
    await tx.run('DELETE FROM seats WHERE tenant_id = ? AND hall_id = ?', tenant, id);
  } else {
    await tx.run('INSERT INTO halls VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', tenant, id, building, room, floor, rows, columns, accessible, active);
  }
  const unusable = new Set(blocked.map((seat) => seat.join(':')));
  for (let start = 0; start < rows * columns; start += 350) {
    const count = Math.min(350, rows * columns - start);
    const placeholders = Array(count).fill('(?, ?, ?, ?, ?)').join(', ');
    const values = Array.from({ length: count }, (_, offset) => {
      const row = Math.floor((start + offset) / columns) + 1;
      const column = (start + offset) % columns + 1;
      return [tenant, id, row, column, Number(!unusable.has(`${row}:${column}`))];
    }).flat();
    await tx.run(`INSERT INTO seats VALUES ${placeholders}`, ...values);
  }
  await audit(tx, tenant, user.username, updating ? 'HALL_UPDATED' : 'HALL_CREATED', null, { hall: id, building, room, active });
  return { id };
}

export async function createExam(tx, user, input, id = randomUUID()) {
  const tenant = user.tenant;
  const title = field(input.title, 'Exam title');
  const start = timestamp(input.startsAt, 'Start');
  const end = timestamp(input.endsAt, 'End');
  const report = input.reportingAt ? timestamp(input.reportingAt, 'Reporting time') : start;
  requireThat(end > start && report <= start, 'Reporting must be at or before start, and end must follow start.');
  const reveal = integer(input.revealMinutes ?? 15, 'Reveal window', 0, 120);
  const diagonals = flag(input.diagonals ?? true, 'Diagonal constraints');
  await tx.run('INSERT INTO exams VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    tenant, id, title, start, end, report, reveal, diagonals, 'DRAFT', 0);
  await setExamHalls(tx, user, id, input.hallIds);
  return { id };
}

export async function setExamHalls(tx, user, id, input) {
  const tenant = user.tenant;
  const exam = await findExam(tx, tenant, id);
  requireThat(exam.state === 'DRAFT', 'Only draft sessions can change their hall selection.', 409);
  const ids = new Set(list(input, 'Exam halls', 500));
  requireThat(ids.size, 'Select at least one exam hall.');
  const halls = await tx.all('SELECT id FROM halls WHERE tenant_id = ? AND active = 1', tenant);
  const active = new Set(halls.map((hall) => hall.id));
  for (const hall of ids) requireThat(active.has(hall), 'An active hall is unavailable to your campus.', 403);
  await tx.run('DELETE FROM exam_halls WHERE tenant_id = ? AND exam_id = ?', tenant, id);
  for (const hall of ids) await tx.run('INSERT INTO exam_halls VALUES (?, ?, ?, 0)', tenant, id, hall);
  await audit(tx, tenant, user.username, 'EXAM_HALLS_CONFIGURED', id, { halls: [...ids] });
}

export async function listExams(tx, tenant) {
  return tx.all(`SELECT e.*, (SELECT COUNT(*) FROM enrollments n WHERE n.tenant_id = e.tenant_id AND n.exam_id = e.id) AS enrolled
    FROM exams e WHERE e.tenant_id = ? ORDER BY e.starts_at DESC`, tenant);
}

export async function addInvigilator(tx, user, input, hash) {
  const tenant = user.tenant;
  const staff = code(input.staffCode, 'Staff code');
  const name = field(input.name, 'Name');
  const department = field(input.department, 'Department');
  const maxDuties = integer(input.maxDuties ?? 4, 'Maximum duties', 1, 200);
  const courses = new Set(list(input.courses ?? [], 'Own courses', 200).map((item) => code(item, 'Course code')));
  for (const course of courses) {
    requireThat(await tx.get('SELECT code FROM courses WHERE tenant_id = ? AND code = ?', tenant, course), `Unknown course ${course}.`);
  }
  const created = await tx.run('INSERT INTO accounts VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING', tenant, staff, hash, 'invigilator');
  requireThat(created, 'That staff code is already in use.', 409);
  await tx.run('INSERT INTO invigilators VALUES (?, ?, ?, ?, ?)', tenant, staff, name, department, maxDuties);
  for (const course of courses) await tx.run('INSERT INTO invigilator_courses VALUES (?, ?, ?)', tenant, staff, course);
  await audit(tx, tenant, user.username, 'INVIGILATOR_CREATED', null, { staff });
  return { staff };
}

export async function updateStaffPassword(tx, user, id, hash) {
  const staff = code(id, 'Staff code');
  const changed = await tx.run(`UPDATE accounts SET password_hash = ?
    WHERE tenant_id = ? AND username = ? AND role = 'invigilator'`, hash, user.tenant, staff);
  requireThat(changed, 'This invigilator is unavailable to your campus.', 403);
  await tx.run('DELETE FROM login_sessions WHERE tenant_id = ? AND username = ?', user.tenant, staff);
  await audit(tx, user.tenant, user.username, 'INVIGILATOR_PASSWORD_SET', null, { staff });
  return { staff };
}
