import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { openDatabase } from '../src/db.js';
import { createApplication } from '../src/http.js';
import { provisionTenant } from '../src/auth.js';

test('a controller can plan from headcounts, review and publish using only selected staff', async (t) => {
  const db = await openDatabase({ url: process.env.TEST_DATABASE_URL ?? '', file: ':memory:' });
  const app = await createApplication({ database: db, secureCookies: false });
  t.after(() => app.close());
  const slug = 'planner-' + randomBytes(6).toString('hex');
  const password = randomBytes(24).toString('base64url');
  await provisionTenant(db, { slug, name: 'Planning Campus', username: 'ADMIN', password });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + app.server.address().port;

  let cookie;
  async function request(path, { body, method = body ? 'POST' : 'GET', status = 200, session = cookie } = {}) {
    const headers = session ? { Cookie: session } : {};
    if (body) headers['Content-Type'] = 'application/json';
    const response = await fetch(url + path, { method, headers, body: body && JSON.stringify(body) });
    const bytes = Buffer.from(await response.arrayBuffer());
    const type = response.headers.get('content-type') ?? '';
    const data = type.includes('json') ? JSON.parse(bytes.toString('utf8')) : bytes;
    assert.equal(response.status, status, `${method} ${path} response ${JSON.stringify(data).slice(0, 500)}`);
    return { data, cookie: response.headers.get('set-cookie')?.split(';')[0] };
  }

  const manifest = (await request('/manifest.webmanifest')).data;
  assert.equal(manifest.display, 'standalone');
  for (const icon of manifest.icons) {
    const { data } = await request(icon.src);
    const [width, height] = icon.sizes.split('x').map(Number);
    assert.equal(data.readUInt32BE(16), width);
    assert.equal(data.readUInt32BE(20), height);
  }

  cookie = (await request('/api/login', { body: { campus: slug, username: 'ADMIN', password } })).cookie;
  await request('/api/admin/staff', { body: { staffCode: 'UNSELECTED', name: 'Unselected', department: 'Science', password } });
  const plan = {
    requestId: randomUUID(), title: 'Level 2 examination', ratio: 4,
    startsAt: new Date(Date.now() + 600_000).toISOString(),
    endsAt: new Date(Date.now() + 3600_000).toISOString(),
    hallTemplate: { count: 2, building: 'North', prefix: 'Hall', rows: 3, columns: 6, floor: 0, accessible: true },
    courses: [{ code: 'CS1', students: 4, accessible: 1 }, { code: 'MA1', students: 4 }],
    newStaff: [{ staffCode: 'EX01', name: 'Examiner One' }],
  };

  await request('/api/admin/plans', { body: plan, status: 409 });
  const overview = (await request('/api/admin/overview')).data;
  assert.equal(overview.exams.length, 0);
  assert.equal(overview.halls.length, 0);
  assert.deepEqual(overview.staff.map((person) => person.staff_code), ['UNSELECTED']);

  plan.newStaff.push({ staffCode: 'EX02', name: 'Examiner Two' },
    { staffCode: 'TEACHER', name: 'Course teacher', courses: ['CS1'] });
  const { data: created } = await request('/api/admin/plans', { body: plan });
  assert.deepEqual(created, { id: plan.requestId, assigned: 8, duties: 2, state: 'ALLOCATED' });
  assert.deepEqual((await request('/api/admin/plans', { body: plan })).data, { id: created.id, reused: true });
  const path = '/api/admin/exams/' + created.id;
  const chart = (await request(path)).data;
  assert.equal(chart.halls.length, 2);
  assert.equal(chart.people.length, 8);
  assert.equal(chart.dutyRatio, 4);
  assert.deepEqual(chart.duties.map((duty) => duty.staff_code).sort(), ['EX01', 'EX02']);
  assert.ok(chart.people.every((person) => person.reg_no.startsWith('C-')));
  const csv = (await request(path + '/seating.csv')).data.toString('utf8');
  assert.match(csv, /Candidate ID.*Invigilators/);
  assert.match(csv, /EX01 Examiner One/);
  assert.match(csv, /EX02 Examiner Two/);

  const invigilator = randomBytes(24).toString('base64url');
  await request('/api/admin/staff/EX01/password', { method: 'PUT', body: { password: invigilator } });
  const { cookie: staffCookie } = await request('/api/login', { body: { campus: slug, username: 'EX01', password: invigilator } });
  await request('/api/admin/plans', { body: plan, status: 403, session: staffCookie });
  assert.equal((await request('/api/invigilator/exams', { session: staffCookie })).data.length, 0);
  await request(path + '/publish', { body: {} });
  const sheet = (await request('/api/invigilator/exams/' + created.id, { session: staffCookie })).data;
  assert.equal(sheet.people.length, 8);
  await request('/api/admin/staff/EX01/password', { method: 'PUT', body: { password: randomBytes(24).toString('base64url') } });
  await request('/api/me', { status: 401, session: staffCookie });
});
