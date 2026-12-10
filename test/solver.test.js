import test from 'node:test';
import assert from 'node:assert/strict';
import { matchDuties } from '../src/duties.js';
import { solveSeating, validatePlan } from '../src/solver.js';

const seat = (hall_id, row_no, col_no, accessible = 0) => ({ hall_id, row_no, col_no, accessible });
const person = (reg_no, course_code, cohort = '', accessible = 0) => ({ reg_no, course_code, cohort, accessible });

test('reports both general and accessible capacity deficits', () => {
  const students = [person('A', 'PE', '', 1), person('B', 'ART', '', 1)];
  assert.throws(() => solveSeating({ students, seats: [seat('H', 1, 1)] }),
    { status: 409, details: { totalDeficit: 1, accessibleDeficit: 2 } });
});

test('separates restricted cohorts on diagonal seats and supports exam-specific rules', () => {
  const students = [person('A', 'CS', 'Y1'), person('B', 'MA', 'Y1')];
  const seats = [seat('H', 1, 1), seat('H', 2, 2)];
  assert.throws(() => solveSeating({ students, seats }), { status: 409 });
  assert.equal(solveSeating({ students, seats, diagonals: false }).length, 2);
});

test('validates and allocates 5,000 synthetic students across 100 halls', () => {
  const seats = Array.from({ length: 100 }, (_, hall) => Array.from({ length: 60 }, (_, position) =>
    seat(String(hall), 1 + Math.floor(position / 10), 1 + position % 10, Number(hall < 5)))).flat();
  const students = Array.from({ length: 5000 }, (_, index) =>
    person(String(index), String(index % 24), String(index % 12), Number(index < 100)));
  const plan = solveSeating({ students, seats });
  assert.equal(plan.length, 5000);
  validatePlan(students, seats, plan, true);
});

test('staff matching backtracks when a hall has only one eligible invigilator', () => {
  const rows = [{ hall_id: 'X', course_code: 'CS' }, { hall_id: 'Y', course_code: 'MA' }];
  const staff = [{ staff_code: 'A', courses: ['MA'] }, { staff_code: 'B', courses: [] }];
  const plan = matchDuties(rows, staff, 30).sort((a, b) => a.staff_code.localeCompare(b.staff_code));
  assert.deepEqual(plan, [{ staff_code: 'A', hall_id: 'X' }, { staff_code: 'B', hall_id: 'Y' }]);
  assert.throws(() => matchDuties(rows, staff.slice(0, 1), 30), { status: 409 });
});
