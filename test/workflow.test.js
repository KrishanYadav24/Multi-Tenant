import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { openDatabase } from '../src/db.js';
import { createApplication } from '../src/http.js';
import { provisionTenant } from '../src/auth.js';

const password = randomBytes(24).toString('base64url');
const iso = (offset) => new Date(Date.now() + offset).toISOString();
const where = (person) => [person.hall_id, person.row_no, person.col_no];

test('tenant isolation, import, publishing, attendance, emergency moves and reports over HTTP', async (t) => {
  const database = await openDatabase({ url: process.env.TEST_DATABASE_URL ?? '', file: ':memory:' });
  const app = await createApplication({ database, secureCookies: false });
  t.after(() => app.close());
  const prefix = randomBytes(5).toString('hex');
  const campus = { slug: prefix + '-a', name: 'Campus A', username: 'ADMIN', password, timezone: 'Asia/Kolkata' };
  const other = { ...campus, slug: prefix + '-b', name: 'Campus B' };
  const tenant = await provisionTenant(database, campus);
  await provisionTenant(database, other);
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;

  async function request(path, { method = 'GET', body, cookie, type = 'application/json', status = 200 } = {}) {
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (body !== undefined) headers['Content-Type'] = type;
    const response = await fetch(base + path, { method, headers,
      body: body === undefined || type !== 'application/json' ? body : JSON.stringify(body) });
    const data = response.headers.get('content-type')?.includes('application/json') ? await response.json() : await response.text();
    assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data).slice(0, 700)}`);
    return { response, data };
  }
  async function signIn(username, who = campus) {
    const { response } = await request('/api/login', { method: 'POST', body: { campus: who.slug, username, password } });
    const session = response.headers.get('set-cookie');
    assert.match(session, /HttpOnly; SameSite=Strict/);
    return session.split(';')[0];
  }

  await request('/');
  await request('/styles.css');
  await request('/api/health');
  await request('/api/me', { status: 401 });
  const admin = await signIn('ADMIN');
  const outside = await signIn('ADMIN', other);
  const send = (path, body, cookie = admin, status = 200, type) =>
    request('/api' + path, { method: 'POST', body, cookie, status, type });
  const read = async (path, cookie = admin, status = 200) => (await request('/api' + path, { cookie, status })).data;

  const { data: main } = await send('/admin/halls', { building: 'North', room: 'MAIN', floor: 0, rows: 3, columns: 4, accessible: true });
  const { data: reserve } = await send('/admin/halls', { building: 'North', room: 'RESERVE', floor: 0, rows: 2, columns: 4, accessible: true });
  const { data: upstairs } = await send('/admin/halls', { building: 'West', room: 'UPSTAIRS', floor: 2, rows: 1, columns: 3, accessible: true });
  assert.deepEqual((await read('/admin/overview', outside)).halls, []);
  await request('/api/admin/halls/' + main.id, { method: 'PUT', body: { building: 'North', room: 'MAIN', floor: 0, rows: 3, columns: 4 },
    cookie: outside, status: 403 });
  const { data: exam } = await send('/admin/exams', { title: 'Examination',
    startsAt: iso(60 * 60_000), endsAt: iso(120 * 60_000), reportingAt: iso(30 * 60_000), hallIds: [main.id, reserve.id, upstairs.id] });
  const path = '/admin/exams/' + exam.id;
  await read(path, outside, 403);
  const invalid = await send(path + '/roster', 'kind,regNo,courseCode\nenrollments,R1,UNKNOWN\n', admin, 400, 'text/csv');
  assert.equal(invalid.data.details[0].source, 'Line 2');
  assert.equal((await read('/admin/overview')).exams[0].enrolled, 0);
  const codes = ['A', 'B'];
  const enrolled = ['R1', 'R2', 'R3', 'R4'];
  const roster = {
    courses: codes.map((code) => ({ code, title: 'Course ' + code, cohort: code })),
    students: enrolled.map((regNo, i) => ({ regNo, name: 'Student ' + regNo,
      email: regNo + '@example.invalid', accessible: i === 0, ...(i === 0 && { password }) })),
    enrollments: enrolled.map((regNo, i) => ({ regNo, courseCode: codes[i % 2] })),
  };
  const { data: imported } = await send(path + '/roster', roster);
  assert.equal(imported.enrollments, 4);
  await send('/admin/staff', { staffCode: 'I1', name: 'Eligible examiner', department: 'Exams', password });
  await send('/admin/staff', { staffCode: 'I2', name: 'Own Course examiner', courses: ['A'], department: 'Exams', password });
  await send('/admin/staff', { staffCode: 'I3', name: 'Reserve examiner', department: 'Exams', password });
  const student = await signIn('R1');
  const publicPath = '/student/exams/' + exam.id;
  await read('/admin/overview', student, 403);
  await read(publicPath, student, 403);
  const generated = await send(path + '/generate', {});
  assert.equal(generated.data.assigned, 4);
  await read(publicPath, student, 403);
  await send(path + '/publish', {});
  const before = await read(path);
  assert.equal(before.separationConflicts, 0);
  const assigned = before.duties.find((duty) => duty.hall_id === main.id);
  assert.ok(assigned);
  assert.notEqual(assigned.staff_code, 'I2');
  const invigilator = await signIn(assigned.staff_code);
  const dutyPath = '/invigilator/exams/' + exam.id;
  await read(dutyPath, invigilator, 403);
  await database.transaction(tenant.id, (tx) =>
    tx.run('UPDATE exams SET reporting_at = ? WHERE tenant_id = ? AND id = ?', Date.now(), tenant.id, exam.id));
  const sheet = await read(dutyPath, invigilator);
  assert.equal(sheet.hall.id, main.id);
  const seat = await read(publicPath, student);
  assert.equal(seat.seat.floor, 0);
  const slip = await request('/api' + publicPath + '/slip.pdf', { cookie: student });
  assert.match(slip.response.headers.get('content-type'), /pdf/);
  assert.ok(slip.data.startsWith('%PDF'));
  await send(dutyPath + '/attendance', { registration: 'EXAM:another:R1', status: 'PRESENT' }, invigilator, 409);
  await send(dutyPath + '/attendance', { registration: seat.ticket, status: 'PRESENT', barcode: 'BOOK-A1' }, invigilator);
  await send(dutyPath + '/attendance', { registration: 'R2', status: 'PRESENT', barcode: 'BOOK-A1' }, invigilator, 409);
  assert.equal((await read(dutyPath, invigilator)).people.find((row) => row.reg_no === 'R2').status, null);
  const adjacent = { row: seat.seat.row_no + 1, column: seat.seat.col_no };
  await send(path + '/override', { regNo: 'R3', hallId: main.id, ...adjacent }, admin, 409);
  await database.transaction(tenant.id, (tx) => tx.run(`UPDATE allocations SET row_no = ?, col_no = ?
    WHERE tenant_id = ? AND exam_id = ? AND reg_no = 'R3'`, adjacent.row, adjacent.column, tenant.id, exam.id));
  assert.equal((await read(path)).separationConflicts, 1);
  assert.ok((await send(path + '/recalculate', {})).data.moved > 0);
  const corrected = await read(path);
  assert.equal(corrected.separationConflicts, 0);
  assert.deepEqual(where(corrected.people.find((row) => row.reg_no === 'R1')), [main.id, seat.seat.row_no, seat.seat.col_no]);
  assert.equal(corrected.people.find((row) => row.reg_no === 'R1').barcode, 'BOOK-A1');
  assert.equal((await send(path + '/recalculate', {})).data.moved, 0);
  const { data: overridden } = await send(path + '/override', { regNo: 'R4', hallId: reserve.id, row: 1, column: 1 });
  assert.equal(overridden.moved, 1);
  const fixed = (await read(path)).people.find((row) => row.reg_no === 'R4');
  const resized = await send(path + '/restrict/' + main.id, { blocked: [{ row: seat.seat.row_no, column: seat.seat.col_no }] });
  assert.equal(resized.data.moved, 1);
  const resizedChart = await read(path);
  for (const original of before.people.filter((row) => ['R2', 'R3'].includes(row.reg_no))) {
    assert.deepEqual(where(resizedChart.people.find((row) => row.reg_no === original.reg_no)), where(original));
  }
  await send(path + '/restrict/' + main.id, { close: true });
  const after = await read(path);
  assert.deepEqual(where(after.people.find((row) => row.reg_no === 'R4')), where(fixed));
  assert.equal(after.people.find((row) => row.reg_no === 'R1').barcode, 'BOOK-A1');
  const updated = await read(publicPath, student);
  assert.notEqual(updated.seat.hall_id, seat.seat.hall_id);
  assert.equal(updated.seat.floor, 0);
  await send(path + '/restrict/' + reserve.id, { close: true }, admin, 409);
  assert.equal((await read(path)).halls.find((hall) => hall.id === reserve.id).closed, 0);
  assert.equal((await read(path)).exam.state, 'PUBLISHED');

  const attendance = await read(path + '/attendance.csv');
  assert.match(attendance, /BOOK-A1/);
  const audit = await read('/admin/reports/audit.csv?exam=' + exam.id);
  assert.match(audit, /HALL_CLOSED/);
  assert.match(audit, /SEAT_OVERRIDDEN/);
  assert.match(audit, /SEATING_RECALCULATED/);
  assert.ok((await read('/admin/reports/audit.pdf?exam=' + exam.id)).startsWith('%PDF'));
  await assert.rejects(() => database.transaction(tenant.id,
    (tx) => tx.run('DELETE FROM audit WHERE tenant_id = ?', tenant.id)), /append-only/);
  if (process.env.TEST_DATABASE_URL) {
    const visible = await database.transaction(tenant.id, (tx) => tx.all('SELECT DISTINCT tenant_id FROM accounts'), { write: false });
    assert.deepEqual(visible, [{ tenant_id: tenant.id }]);
  }
  await send(path + '/complete', {});
  await read(publicPath, student, 403);
  await send('/logout', {}, student);
  await read('/me', student, 401);
});
