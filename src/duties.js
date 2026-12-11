import { randomInt } from 'node:crypto';
import { audit } from './db.js';
import { findExam } from './configuration.js';
import { requireThat } from './validation.js';

function shuffle(items) {
  const result = [...items];
  for (let index = result.length - 1; index > 0; index--) {
    const swap = randomInt(index + 1);
    [result[index], result[swap]] = [result[swap], result[index]];
  }
  return result;
}

export function matchDuties(placements, staff, ratio, previous = []) {
  const halls = [...Map.groupBy(placements, (entry) => entry.hall_id)];
  const current = new Map(previous.map((duty) => [duty.staff_code, duty.hall_id]));
  const slots = halls.flatMap(([hall, people]) => {
    const courses = new Set(people.map((person) => person.course_code));
    const candidates = shuffle(staff.filter((person) => !person.courses.some((course) => courses.has(course))))
      .sort((a, b) => Number(current.get(b.staff_code) === hall) - Number(current.get(a.staff_code) === hall));
    return Array.from({ length: Math.ceil(people.length / ratio) }, () => ({ hall, candidates }));
  }).sort((a, b) => a.candidates.length - b.candidates.length);

  const assigned = new Map();
  function fill(slot, tried) {
    for (const { staff_code } of slot.candidates) {
      if (tried.has(staff_code)) continue;
      tried.add(staff_code);
      const displaced = assigned.get(staff_code);
      if (!displaced || fill(displaced, tried)) {
        assigned.set(staff_code, slot);
        return true;
      }
    }
    return false;
  }
  for (const slot of slots) {
    requireThat(fill(slot, new Set()), 'There are too few eligible invigilators to staff the occupied halls.', 409,
      { hall: slot.hall, requiredDuties: slots.length });
  }
  return [...assigned].map(([staff_code, { hall }]) => ({ staff_code, hall_id: hall }));
}

export async function assignDuties(tx, user, exam, ratio) {
  const tenant = user.tenant;
  const placements = await tx.all(`SELECT a.hall_id, n.course_code FROM allocations a
    JOIN enrollments n ON n.tenant_id = a.tenant_id AND n.exam_id = a.exam_id AND n.reg_no = a.reg_no
    WHERE a.tenant_id = ? AND a.exam_id = ?`, tenant, exam.id);
  const staff = await tx.all(`SELECT i.staff_code FROM invigilators i WHERE i.tenant_id = ?
    AND i.max_duties > (SELECT COUNT(*) FROM duties d
      WHERE d.tenant_id = i.tenant_id AND d.staff_code = i.staff_code AND d.exam_id <> ?)
    AND NOT EXISTS (SELECT 1 FROM duties d JOIN exams e ON e.tenant_id = d.tenant_id AND e.id = d.exam_id
      WHERE d.tenant_id = i.tenant_id AND d.staff_code = i.staff_code AND d.exam_id <> ?
      AND e.reporting_at < ? AND e.ends_at > ?)`, tenant, exam.id, exam.id, exam.ends_at, exam.reporting_at);
  const selected = new Set((await tx.all('SELECT staff_code FROM exam_invigilators WHERE tenant_id = ? AND exam_id = ?',
    tenant, exam.id)).map((person) => person.staff_code));
  const conflicts = Map.groupBy(await tx.all('SELECT staff_code, course_code FROM invigilator_courses WHERE tenant_id = ?', tenant),
    (row) => row.staff_code);
  const candidates = staff.filter((person) => !selected.size || selected.has(person.staff_code)).map((person) => ({ ...person,
    courses: (conflicts.get(person.staff_code) ?? []).map((row) => row.course_code) }));
  const previous = await tx.all('SELECT hall_id, staff_code FROM duties WHERE tenant_id = ? AND exam_id = ?', tenant, exam.id);
  const duties = matchDuties(placements, candidates, ratio, previous);
  await tx.run('DELETE FROM duties WHERE tenant_id = ? AND exam_id = ?', tenant, exam.id);
  for (const duty of duties) await tx.run('INSERT INTO duties VALUES (?, ?, ?, ?)', tenant, exam.id, duty.hall_id, duty.staff_code);
  await audit(tx, tenant, user.username, 'DUTIES_ASSIGNED', exam.id, { count: duties.length, ratio });
  return duties.length;
}

export async function revealedDuty(tx, user, id, now = Date.now()) {
  const tenant = user.tenant;
  const exam = await findExam(tx, tenant, id);
  requireThat(exam.state === 'PUBLISHED', 'This session is not open to invigilators.', 403);
  requireThat(now >= Number(exam.reporting_at) - exam.reveal_minutes * 60_000,
    'Hall assignments are still under embargo.', 403);
  const hall = await tx.get(`SELECT h.* FROM duties d JOIN halls h ON h.tenant_id = d.tenant_id AND h.id = d.hall_id
    WHERE d.tenant_id = ? AND d.exam_id = ? AND d.staff_code = ?`, tenant, id, user.username);
  requireThat(hall, 'You do not have a duty in this session.', 403);
  return { exam, hall };
}
