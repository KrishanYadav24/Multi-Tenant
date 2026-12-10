import { audit } from './db.js';
import { findExam } from './configuration.js';
import { revealedDuty } from './duties.js';
import { code, field, requireThat } from './validation.js';

export function studentSessions(tx, user) {
  return tx.all(`SELECT e.id, e.title, e.starts_at, e.ends_at, e.revision FROM enrollments n
    JOIN exams e ON e.tenant_id = n.tenant_id AND e.id = n.exam_id
    WHERE n.tenant_id = ? AND n.reg_no = ? AND e.state = 'PUBLISHED' ORDER BY e.starts_at`,
  user.tenant, user.username);
}

export async function studentSeat(db, cache, user, id) {
  const { tenant, username } = user;
  const exam = await db.transaction(tenant, (tx) => findExam(tx, tenant, id), { write: false });
  requireThat(exam.state === 'PUBLISHED', 'This seating plan is not published.', 403);
  const keyFor = (revision) => `${tenant}:${id}:${username}:${revision}`;
  const cached = await cache.get(keyFor(exam.revision));
  if (cached) return cached;
  const data = await db.transaction(tenant, async (tx) => {
    const current = await findExam(tx, tenant, id);
    requireThat(current.state === 'PUBLISHED', 'This seating plan is not published.', 403);
    const row = await tx.get(`SELECT a.hall_id, a.row_no, a.col_no, h.building, h.room, h.floor, h.rows, h.columns,
      h.accessible, s.name FROM allocations a
      JOIN halls h ON h.tenant_id = a.tenant_id AND h.id = a.hall_id
      JOIN students s ON s.tenant_id = a.tenant_id AND s.reg_no = a.reg_no
      WHERE a.tenant_id = ? AND a.exam_id = ? AND a.reg_no = ?`, tenant, id, username);
    requireThat(row, 'You do not have a seat in this session.', 404);
    const blocked = await tx.all(`SELECT row_no, col_no FROM seats
      WHERE tenant_id = ? AND hall_id = ? AND usable = 0
      UNION SELECT row_no, col_no FROM exam_blocked_seats WHERE tenant_id = ? AND exam_id = ? AND hall_id = ?`,
    tenant, row.hall_id, tenant, id, row.hall_id);
    return { seat: row, blocked, registration: username, ticket: `EXAM:${id}:${username}`,
      exam: { id, title: current.title, starts_at: current.starts_at, ends_at: current.ends_at,
        reporting_at: current.reporting_at, revision: current.revision } };
  }, { write: false });
  await cache.set(keyFor(data.exam.revision), data);
  return data;
}

export function invigilatorSessions(tx, user) {
  return tx.all(`SELECT e.id, e.title, e.starts_at, e.ends_at, e.revision,
    e.reporting_at - e.reveal_minutes * 60000 AS reveal_at
    FROM duties d JOIN exams e ON e.tenant_id = d.tenant_id AND e.id = d.exam_id
    WHERE d.tenant_id = ? AND d.staff_code = ? AND e.state = 'PUBLISHED' ORDER BY e.starts_at`,
  user.tenant, user.username);
}

export async function hallSheet(tx, user, id) {
  const { exam, hall } = await revealedDuty(tx, user, id);
  const people = await tx.all(`SELECT a.reg_no, a.row_no, a.col_no, s.name, n.course_code,
    p.status, p.barcode, p.marked_at
    FROM allocations a JOIN students s ON s.tenant_id = a.tenant_id AND s.reg_no = a.reg_no
    JOIN enrollments n ON n.tenant_id = a.tenant_id AND n.exam_id = a.exam_id AND n.reg_no = a.reg_no
    LEFT JOIN attendance p ON p.tenant_id = a.tenant_id AND p.exam_id = a.exam_id AND p.reg_no = a.reg_no
    WHERE a.tenant_id = ? AND a.exam_id = ? AND a.hall_id = ? ORDER BY a.row_no, a.col_no`,
  user.tenant, id, hall.id);
  return { exam, hall, people };
}

export async function markAttendance(tx, user, id, input) {
  const tenant = user.tenant;
  const { hall } = await revealedDuty(tx, user, id);
  const raw = field(input.registration, 'Registration or hall ticket', 100);
  const parts = raw.split(':');
  if (parts.length > 1) {
    requireThat(parts.length === 3 && parts[0] === 'EXAM' && parts[1] === id,
      'This hall ticket is for another exam session.', 409);
  }
  const reg = code(parts.at(-1), 'Registration number');
  const status = input.status;
  requireThat(['PRESENT', 'ABSENT'].includes(status), 'Select Present or Absent.');
  const barcode = input.barcode ? field(input.barcode, 'Booklet barcode', 100) : null;
  requireThat(status === 'PRESENT' || !barcode, 'Only present students can receive a booklet.');
  requireThat(await tx.get(`SELECT reg_no FROM allocations WHERE tenant_id = ? AND exam_id = ? AND hall_id = ? AND reg_no = ?`,
    tenant, id, hall.id, reg), 'The student is not assigned to your hall.', 403);
  const current = await tx.get('SELECT * FROM attendance WHERE tenant_id = ? AND exam_id = ? AND reg_no = ?', tenant, id, reg);
  if (current?.status === status && current.barcode === barcode) {
    return { reg_no: reg, status, barcode, marked_at: current.marked_at };
  }
  if (barcode) {
    const other = await tx.get('SELECT reg_no, exam_id FROM attendance WHERE tenant_id = ? AND barcode = ?', tenant, barcode);
    requireThat(!other || (other.reg_no === reg && other.exam_id === id), 'That booklet barcode is already bound to another student.', 409);
  }
  const now = Date.now();
  await tx.run(`INSERT INTO attendance VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (tenant_id, exam_id, reg_no) DO UPDATE SET staff_code = excluded.staff_code,
    status = excluded.status, barcode = excluded.barcode, marked_at = excluded.marked_at`,
  tenant, id, reg, user.username, status, barcode, now);
  await audit(tx, tenant, user.username, 'ATTENDANCE_RECORDED', id,
    { reg, hall: hall.id, status, barcode, previous: current ? { status: current.status, barcode: current.barcode } : null });
  return { reg_no: reg, status, barcode, marked_at: now };
}
