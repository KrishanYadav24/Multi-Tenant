import { performance } from 'node:perf_hooks';
import { requireThat, HttpError } from './validation.js';

export const position = (seat) => `${seat.hall_id}:${seat.row_no}:${seat.col_no}`;

const neighborOffsets = [[-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 1], [1, -1], [1, 0], [1, 1]];

function graphFor(seats) {
  const locations = new Map(seats.map((seat, index) => [position(seat), index]));
  const neighbors = seats.map(({ hall_id, row_no, col_no }) => neighborOffsets
    .map(([row, column]) => locations.get(position({ hall_id, row_no: row_no + row, col_no: col_no + column })))
    .filter((index) => index !== undefined));
  return { locations, neighbors };
}

function compatible(a, b) {
  return !b || (a.course_code !== b.course_code && (!a.cohort || a.cohort !== b.cohort));
}

export function countSeparationConflicts(placements) {
  const { neighbors } = graphFor(placements);
  return neighbors.reduce((count, adjacent, index) => count + adjacent.filter((near) =>
    near > index && !compatible(placements[index], placements[near])).length, 0);
}

export function validatePlan(students, seats, assignments, graph = graphFor(seats)) {
  const candidates = new Map(students.map((student) => [student.reg_no, student]));
  const occupied = Array(seats.length);
  requireThat(assignments.length === students.length, 'Seating plan does not cover every student.', 500);
  for (const assignment of assignments) {
    const student = candidates.get(assignment.reg_no);
    const index = graph.locations.get(position(assignment));
    requireThat(student && index !== undefined && !occupied[index], 'Seating plan contains a duplicate or invalid seat.', 500);
    requireThat(!student.accessible || seats[index].accessible, 'Seating plan violates an accessibility requirement.', 500);
    requireThat(graph.neighbors[index].every((near) => compatible(student, occupied[near])),
      'Seating plan contains adjacent students with a shared course or cohort.', 500);
    occupied[index] = student;
    candidates.delete(student.reg_no);
  }
}

function shuffle(items, seed) {
  const result = [...items];
  for (let index = result.length - 1; index > 0; index--) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const swap = seed % (index + 1);
    [result[index], result[swap]] = [result[swap], result[index]];
  }
  return result;
}

export function solveSeating({ students, seats, fixed = [], budgetMs = 3500 }) {
  const graph = graphFor(seats);
  const people = new Map(students.map((student) => [student.reg_no, student]));
  const occupied = Array(seats.length);
  const locked = new Set();
  const occupiedHalls = new Set();
  for (const placement of fixed) {
    const index = graph.locations.get(position(placement));
    const student = people.get(placement.reg_no);
    requireThat(index !== undefined && student && !locked.has(placement.reg_no) && !occupied[index], 'A retained seat is invalid.', 500);
    requireThat(!student.accessible || seats[index].accessible, 'A retained seat is not accessible.', 409);
    requireThat(graph.neighbors[index].every((near) => compatible(student, occupied[near])),
      'Seats that must stay fixed contain a course or cohort conflict. Those seats need to be reviewed before generating a plan.', 409);
    occupied[index] = student;
    occupiedHalls.add(placement.hall_id);
    locked.add(student.reg_no);
  }
  const pending = students.filter((student) => !locked.has(student.reg_no));
  const available = seats.map((_, index) => index).filter((index) => !occupied[index]);
  const totalDeficit = Math.max(0, pending.length - available.length);
  const accessibleDeficit = Math.max(0, pending.filter((student) => student.accessible).length
    - available.filter((index) => seats[index].accessible).length);
  requireThat(!totalDeficit && !accessibleDeficit, 'Insufficient usable seating capacity.', 409,
    { totalDeficit, accessibleDeficit });
  const deadline = performance.now() + budgetMs;
  const pressure = new Map();
  for (const student of pending) {
    for (const key of [`course:${student.course_code}`, `cohort:${student.cohort || student.reg_no}`]) {
      pressure.set(key, (pressure.get(key) ?? 0) + 1);
    }
  }
  const priority = (student) => pressure.get(`course:${student.course_code}`) +
    (student.cohort ? pressure.get(`cohort:${student.cohort}`) : 0);
  const ranked = [...pending].sort((a, b) => b.accessible - a.accessible || priority(b) - priority(a));
  const byHall = [...Map.groupBy(available, (index) => seats[index].hall_id).values()]
    .sort((a, b) => Number(occupiedHalls.has(seats[b[0]].hall_id)) - Number(occupiedHalls.has(seats[a[0]].hall_id)) || b.length - a.length);
  const fits = (student, index, placed) => (!student.accessible || seats[index].accessible)
    && graph.neighbors[index].every((near) => compatible(student, placed[near]));
  const resultFor = (placed) => {
    const assignments = placed.flatMap((student, index) => student ? [{ ...seats[index], reg_no: student.reg_no }] : []);
    validatePlan(students, seats, assignments, graph);
    return assignments;
  };

  const parity = (index) => (seats[index].row_no % 2) * 2 + seats[index].col_no % 2;
  for (let attempt = 0; attempt < 20 && performance.now() < deadline; attempt++) {
    const placed = occupied.slice();
    const halls = attempt < 4 ? byHall : shuffle(byHall, attempt * 71);
    const order = halls.flatMap((hall) => {
      if (attempt === 0) return hall;
      if (attempt < 4) return [...hall].sort((a, b) => (parity(a) + attempt - 1) % 4 - (parity(b) + attempt - 1) % 4);
      return shuffle(hall, attempt + hall[0]);
    });
    const candidates = attempt % 3 === 0 ? ranked : shuffle(ranked, attempt * 13)
      .sort((a, b) => b.accessible - a.accessible || (attempt % 3 === 1 ? priority(b) - priority(a) : 0));
    // A linked list removes occupied seats without rescanning them for the next student.
    const next = order.map((_, i) => i + 1);
    let head = 0;
    let count = 0;
    for (const student of candidates) {
      if ((count & 63) === 0 && performance.now() >= deadline) break;
      let previous = -1;
      let cursor = head;
      while (cursor < order.length && !fits(student, order[cursor], placed)) {
        previous = cursor;
        cursor = next[cursor];
      }
      if (cursor === order.length) break;
      placed[order[cursor]] = student;
      if (previous === -1) head = next[cursor];
      else next[previous] = next[cursor];
      count++;
    }
    if (count === candidates.length) return resultFor(placed);
  }

  let visits = 0;
  let exhausted = false;
  function search(index) {
    if (index === ranked.length) return true;
    if (++visits > 120_000 || performance.now() >= deadline) {
      exhausted = true;
      return false;
    }
    const student = ranked[index];
    for (const seat of available) {
      if (occupied[seat] || !fits(student, seat, occupied)) continue;
      occupied[seat] = student;
      if (search(index + 1)) return true;
      occupied[seat] = undefined;
      if (exhausted) return false;
    }
    return false;
  }

  if (ranked.length <= 32 && available.length <= 140) {
    if (search(0)) return resultFor(occupied);
    if (!exhausted) throw new HttpError(409, 'No seating plan satisfies the constraints for the selected halls.');
  }
  throw new HttpError(409, 'No valid seating plan was found within the search budget. Add reserve seats and try again.');
}
