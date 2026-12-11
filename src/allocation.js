import { audit } from './db.js';
import { coordinates, findExam, findHall } from './configuration.js';
import { assignDuties } from './duties.js';
import { countSeparationConflicts, position, solveSeating, validatePlan } from './solver.js';
import { code, field, integer, requireThat } from './validation.js';

function roster(tx, tenant, exam) {
  return tx.all(`SELECT n.reg_no, n.course_code, c.cohort, s.accessible
    FROM enrollments n JOIN students s ON s.tenant_id = n.tenant_id AND s.reg_no = n.reg_no
    JOIN courses c ON c.tenant_id = n.tenant_id AND c.code = n.course_code
    WHERE n.tenant_id = ? AND n.exam_id = ? ORDER BY n.reg_no`, tenant, exam);
}

function usableSeats(tx, tenant, exam) {
  return tx.all(`SELECT s.hall_id, s.row_no, s.col_no,
      CASE WHEN h.floor = 0 AND h.accessible = 1 THEN 1 ELSE 0 END AS accessible
    FROM exam_halls x JOIN halls h ON h.tenant_id = x.tenant_id AND h.id = x.hall_id
    JOIN seats s ON s.tenant_id = h.tenant_id AND s.hall_id = h.id
    WHERE x.tenant_id = ? AND x.exam_id = ? AND x.closed = 0 AND h.active = 1 AND s.usable = 1
    AND NOT EXISTS (SELECT 1 FROM exam_blocked_seats b WHERE b.tenant_id = x.tenant_id
      AND b.exam_id = x.exam_id AND b.hall_id = s.hall_id AND b.row_no = s.row_no AND b.col_no = s.col_no)
    ORDER BY s.hall_id, s.row_no, s.col_no`, tenant, exam);
}

function allocations(tx, tenant, exam) {
  return tx.all('SELECT * FROM allocations WHERE tenant_id = ? AND exam_id = ?', tenant, exam);
}

const chartChanges = (rows) => rows.map(({ reg_no, hall_id, row_no, col_no }) => [reg_no, hall_id, row_no, col_no]);

function withCourses(placements, students) {
  const byRegistration = new Map(students.map((student) => [student.reg_no, student]));
  return placements.map((placement) => ({ ...placement, ...byRegistration.get(placement.reg_no) }));
}

async function insertAllocations(tx, tenant, exam, plan) {
  const at = Date.now();
  for (let start = 0; start < plan.length; start += 350) {
    const batch = plan.slice(start, start + 350);
    const values = batch.flatMap((entry) => [tenant, exam, entry.reg_no, entry.hall_id, entry.row_no, entry.col_no, at]);
    await tx.run(`INSERT INTO allocations VALUES ${batch.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ')}`, ...values);
  }
}

export async function generate(tx, user, id) {
  const tenant = user.tenant;
  const exam = await findExam(tx, tenant, id);
  requireThat(exam.state === 'DRAFT', 'Only draft sessions can generate seating.', 409);
  const clashes = await tx.all(`SELECT h.building, h.room
    FROM exam_halls x JOIN halls h ON h.tenant_id = x.tenant_id AND h.id = x.hall_id
    WHERE x.tenant_id = ? AND x.exam_id = ? AND (h.active = 0 OR EXISTS (
      SELECT 1 FROM exam_halls y JOIN exams e ON e.tenant_id = y.tenant_id AND e.id = y.exam_id
      WHERE y.tenant_id = x.tenant_id AND y.hall_id = x.hall_id AND y.exam_id <> x.exam_id AND y.closed = 0
      AND e.state IN ('ALLOCATED', 'PUBLISHED') AND e.reporting_at < ? AND e.ends_at > ?
    ))`, tenant, id, exam.ends_at, exam.reporting_at);
  requireThat(!clashes.length, 'Some selected halls are inactive or reserved by an overlapping exam.', 409, clashes);
  const students = await roster(tx, tenant, id);
  requireThat(students.length, 'Import enrollments before generating seating.', 409);
  const seats = await usableSeats(tx, tenant, id);
  const plan = solveSeating({ students, seats });
  await insertAllocations(tx, tenant, id, plan);
  await tx.run("UPDATE exams SET state = 'ALLOCATED', revision = revision + 1 WHERE tenant_id = ? AND id = ?", tenant, id);
  await audit(tx, tenant, user.username, 'SEATING_GENERATED', id, { seats: chartChanges(plan) });
  return { assigned: plan.length, state: 'ALLOCATED' };
}

export async function publish(tx, user, id, input) {
  const tenant = user.tenant;
  const exam = await findExam(tx, tenant, id);
  requireThat(exam.state === 'ALLOCATED', 'Generate a seating plan before publishing.', 409);
  const existing = withCourses(await allocations(tx, tenant, id), await roster(tx, tenant, id));
  requireThat(!countSeparationConflicts(existing), 'Recalculate seating to apply the separation rule before publishing.', 409);
  const settings = await tx.get('SELECT ratio FROM duty_settings WHERE tenant_id = ? AND exam_id = ?', tenant, id);
  const ratio = integer(input.ratio ?? settings?.ratio ?? 30, 'Students per invigilator', 1, 300);
  const duties = await assignDuties(tx, user, exam, ratio);
  await tx.run(`INSERT INTO duty_settings VALUES (?, ?, ?) ON CONFLICT (tenant_id, exam_id)
    DO UPDATE SET ratio = excluded.ratio`, tenant, id, ratio);
  await tx.run("UPDATE exams SET state = 'PUBLISHED', revision = revision + 1 WHERE tenant_id = ? AND id = ?", tenant, id);
  await audit(tx, tenant, user.username, 'EXAM_PUBLISHED', id, { duties });
  return { state: 'PUBLISHED', duties };
}

export async function complete(tx, user, id) {
  const { tenant, username } = user;
  const exam = await findExam(tx, tenant, id);
  requireThat(exam.state === 'PUBLISHED', 'Only published sessions can be completed.', 409);
  await tx.run("UPDATE exams SET state = 'COMPLETED', revision = revision + 1 WHERE tenant_id = ? AND id = ?", tenant, id);
  await audit(tx, tenant, username, 'EXAM_COMPLETED', id, {});
  return { state: 'COMPLETED' };
}

async function finishMoves(tx, user, exam, moves, event, detail) {
  const { tenant, username } = user;
  const settings = await tx.get('SELECT ratio FROM duty_settings WHERE tenant_id = ? AND exam_id = ?', tenant, exam.id);
  if (settings) await assignDuties(tx, user, exam, settings.ratio);
  await tx.run('UPDATE exams SET state = ?, revision = revision + 1 WHERE tenant_id = ? AND id = ?', exam.state, tenant, exam.id);
  await audit(tx, tenant, username, event, exam.id, { ...detail, seats: chartChanges(moves) });
  return { moved: moves.length, state: exam.state };
}

async function writeMoves(tx, user, exam, moves, event, detail) {
  const now = Date.now();
  for (const row of moves) {
    await tx.run(`UPDATE allocations SET hall_id = ?, row_no = ?, col_no = ?, allocated_at = ?
      WHERE tenant_id = ? AND exam_id = ? AND reg_no = ?`, row.hall_id, row.row_no, row.col_no, now, user.tenant, exam.id, row.reg_no);
  }
  return finishMoves(tx, user, exam, moves, event, detail);
}

export async function recalculate(tx, user, id) {
  const { tenant } = user;
  const exam = await findExam(tx, tenant, id);
  requireThat(['ALLOCATED', 'PUBLISHED'].includes(exam.state), 'This action requires an allocated or published exam.', 409);
  const current = await allocations(tx, tenant, id);
  const students = await roster(tx, tenant, id);
  const conflicts = countSeparationConflicts(withCourses(current, students));
  if (!conflicts) return { moved: 0, state: exam.state };
  const recorded = new Set((await tx.all('SELECT reg_no FROM attendance WHERE tenant_id = ? AND exam_id = ?', tenant, id))
    .map((row) => row.reg_no));
  const seats = await usableSeats(tx, tenant, id);
  const plan = solveSeating({ students, seats, fixed: current.filter((row) => recorded.has(row.reg_no)) });
  const original = new Map(current.map((row) => [row.reg_no, position(row)]));
  const moves = plan.filter((row) => position(row) !== original.get(row.reg_no));

  // Clear only moving assignments before inserting them, so a swap can reuse both old coordinates.
  for (let start = 0; start < moves.length; start += 350) {
    const batch = moves.slice(start, start + 350);
    await tx.run(`DELETE FROM allocations WHERE tenant_id = ? AND exam_id = ? AND reg_no IN (${batch.map(() => '?').join(', ')})`,
      tenant, id, ...batch.map((row) => row.reg_no));
  }
  await insertAllocations(tx, tenant, id, moves);
  return finishMoves(tx, user, exam, moves, 'SEATING_RECALCULATED', { resolvedConflicts: conflicts });
}

export async function restrictHall(tx, user, id, hallId, input) {
  const tenant = user.tenant;
  const exam = await findExam(tx, tenant, id);
  requireThat(['ALLOCATED', 'PUBLISHED'].includes(exam.state), 'This action requires an allocated or published exam.', 409);
  const hall = await findHall(tx, tenant, hallId);
  const selected = await tx.get('SELECT closed FROM exam_halls WHERE tenant_id = ? AND exam_id = ? AND hall_id = ?', tenant, id, hallId);
  requireThat(selected && !selected.closed, 'This hall is not open in the selected exam.', 409);
  requireThat(input.close === true || (Array.isArray(input.blocked) && input.blocked.length), 'Choose seats to block or close the entire hall.');
  const blocked = input.close === true ? [] : coordinates(input.blocked, hall.rows, hall.columns);
  await tx.run("UPDATE exams SET state = 'REALLOCATING' WHERE tenant_id = ? AND id = ?", tenant, id);
  if (input.close === true) {
    await tx.run('UPDATE exam_halls SET closed = 1 WHERE tenant_id = ? AND exam_id = ? AND hall_id = ?', tenant, id, hallId);
  } else {
    for (const [row, column] of blocked) {
      await tx.run('INSERT INTO exam_blocked_seats VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING', tenant, id, hallId, row, column);
    }
  }
  const students = await roster(tx, tenant, id);
  const seats = await usableSeats(tx, tenant, id);
  const valid = new Set(seats.map(position));
  const fixed = (await allocations(tx, tenant, id)).filter((row) => valid.has(position(row)));
  const retained = new Set(fixed.map((row) => row.reg_no));
  const plan = solveSeating({ students, seats, fixed, budgetMs: 1400 });
  return writeMoves(tx, user, exam, plan.filter((row) => !retained.has(row.reg_no)),
    input.close === true ? 'HALL_CLOSED' : 'SEATS_BLOCKED', { hall: hallId, blocked });
}

export async function overrideSeat(tx, user, id, input) {
  const tenant = user.tenant;
  const exam = await findExam(tx, tenant, id);
  requireThat(['ALLOCATED', 'PUBLISHED'].includes(exam.state), 'This action requires an allocated or published exam.', 409);
  const reg = code(input.regNo, 'Registration number');
  const hall = await findHall(tx, tenant, field(input.hallId, 'Hall ID', 48));
  const seats = await usableSeats(tx, tenant, id);
  const current = await allocations(tx, tenant, id);
  requireThat(current.some((row) => row.reg_no === reg), 'Student is not seated in this exam.', 404);
  const target = { reg_no: reg, hall_id: hall.id,
    row_no: integer(input.row, 'Row', 1, hall.rows), col_no: integer(input.column, 'Column', 1, hall.columns) };
  const students = await roster(tx, tenant, id);
  try {
    validatePlan(students, seats, [...current.filter((row) => row.reg_no !== reg), target]);
  } catch (error) {
    requireThat(false, error.message, 409);
  }
  return writeMoves(tx, user, exam, [target], 'SEAT_OVERRIDDEN', {});
}

export async function chart(tx, tenant, id) {
  const exam = await findExam(tx, tenant, id);
  const halls = await tx.all(`SELECT h.*, x.closed FROM exam_halls x
    JOIN halls h ON h.tenant_id = x.tenant_id AND h.id = x.hall_id
    WHERE x.tenant_id = ? AND x.exam_id = ? ORDER BY h.building, h.room`, tenant, id);
  const seats = await usableSeats(tx, tenant, id);
  const people = await tx.all(`SELECT a.reg_no, a.hall_id, a.row_no, a.col_no, s.name, n.course_code, c.cohort,
      p.status, p.barcode, p.marked_at, p.staff_code
    FROM allocations a JOIN students s ON s.tenant_id = a.tenant_id AND s.reg_no = a.reg_no
    JOIN enrollments n ON n.tenant_id = a.tenant_id AND n.exam_id = a.exam_id AND n.reg_no = a.reg_no
    JOIN courses c ON c.tenant_id = n.tenant_id AND c.code = n.course_code
    LEFT JOIN attendance p ON p.tenant_id = a.tenant_id AND p.exam_id = a.exam_id AND p.reg_no = a.reg_no
    WHERE a.tenant_id = ? AND a.exam_id = ? ORDER BY a.hall_id, a.row_no, a.col_no`, tenant, id);
  const duties = await tx.all(`SELECT d.hall_id, i.staff_code, i.name FROM duties d
    JOIN invigilators i ON i.tenant_id = d.tenant_id AND i.staff_code = d.staff_code
    WHERE d.tenant_id = ? AND d.exam_id = ? ORDER BY i.name`, tenant, id);
  const settings = await tx.get('SELECT ratio FROM duty_settings WHERE tenant_id = ? AND exam_id = ?', tenant, id);
  return { exam, halls, seats, people, duties, dutyRatio: settings?.ratio ?? null,
    separationConflicts: countSeparationConflicts(people) };
}
