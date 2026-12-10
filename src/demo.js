import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { openDatabase } from './db.js';
import { passwordHash, provisionTenant } from './auth.js';
import { addInvigilator, createExam, saveHall } from './configuration.js';
import { importRoster, prepareRoster } from './roster.js';
import { generate, publish } from './allocation.js';

if (process.env.DATABASE_URL) throw new Error('The demo uses local SQLite. Unset DATABASE_URL before running it.');
const file = process.env.SQLITE_PATH || 'data/exams.sqlite';
if (file === ':memory:') throw new Error('Set SQLITE_PATH to a file to keep your demo available after setup.');
const credentialsFile = file + '.demo-credentials';
const db = await openDatabase({ file });
try {
  const existing = await db.transaction(null, (tx) => tx.get("SELECT id FROM tenants WHERE slug = 'north-campus'"), { write: false });
  if (existing) {
    if (!existsSync(credentialsFile)) {
      throw new Error('No credentials file accompanies this demo. Set SQLITE_PATH to a new file to create a fresh demo.');
    }
    console.log('North Campus demo already exists.');
  } else {
    if (!existsSync(credentialsFile)) {
      writeFileSync(credentialsFile, randomBytes(24).toString('base64url') + '\n', { mode: 0o600, flag: 'wx' });
    }
    const password = readFileSync(credentialsFile, 'utf8').trim();
    const campus = await provisionTenant(db, {
      slug: 'north-campus', name: 'North Campus University', timezone: 'Asia/Kolkata', username: 'CONTROLLER', password,
    });
    const user = { tenant: campus.id, username: 'CONTROLLER' };
    const hash = await passwordHash(password);
    const courses = [
      { code: 'CS301', title: 'Data Structures', cohort: 'CSE-3' },
      { code: 'MA204', title: 'Discrete Mathematics', cohort: 'MATH-2' },
      { code: 'EC207', title: 'Digital Systems', cohort: 'ECE-2' },
      { code: 'HS201', title: 'Technical Communication', cohort: 'HS-2' },
    ];
    const names = ['Aarav Mehta', 'Ananya Rao', 'Dev Sharma', 'Diya Nair', 'Ishaan Patel', 'Kavya Menon',
      'Mira Joshi', 'Neel Shah', 'Prisha Gupta', 'Reyansh Singh', 'Riya Desai', 'Vihaan Das'];
    const students = names.map((name, i) => {
      const regNo = `REG${String(i + 1).padStart(3, '0')}`;
      return { regNo, name, email: `${regNo.toLowerCase()}@example.invalid`, accessible: i === 0 };
    });
    const enrollments = students.map(({ regNo }, index) => ({ regNo, courseCode: courses[index % courses.length].code }));
    const roster = await prepareRoster({ courses, students, enrollments }, 'json');
    for (const entry of roster.students) entry.value.hash = hash;
    await db.transaction(user.tenant, async (tx) => {
      const rooms = [];
      for (const hall of [
        { building: 'North Academic Block', room: 'N-101', floor: 0, rows: 6, columns: 8, accessible: true,
          blocked: [{ row: 1, column: 8 }, { row: 6, column: 1 }] },
        { building: 'North Academic Block', room: 'N-102', floor: 0, rows: 6, columns: 6, accessible: true },
        { building: 'Science Centre', room: 'S-204', floor: 2, rows: 5, columns: 6, accessible: false },
      ]) rooms.push(await saveHall(tx, user, hall));
      const now = Date.now();
      const { id } = await createExam(tx, user, {
        title: 'End-semester examination', startsAt: new Date(now + 20 * 60_000).toISOString(),
        reportingAt: new Date(now + 5 * 60_000).toISOString(),
        endsAt: new Date(now + 200 * 60_000).toISOString(), hallIds: rooms.map((hall) => hall.id),
      });
      await importRoster(tx, user, id, roster);
      for (const [staffCode, name, department] of [
        ['INV001', 'Sana Kulkarni', 'Academic Affairs'],
        ['INV002', 'Arjun Bose', 'Academic Affairs'],
        ['INV003', 'Maya Thomas', 'Academic Affairs'],
      ]) await addInvigilator(tx, user, { staffCode, name, department }, hash);
      await generate(tx, user, id);
      await publish(tx, user, id, { ratio: 4 });
    });
    console.log('North Campus demo loaded with one published exam.');
  }
  console.log('Campus: north-campus | Controller: CONTROLLER | Student: REG001 | Invigilator: INV001');
  console.log(`Read the demo password from the Git-ignored file: ${credentialsFile}`);
} finally {
  await db.close();
}
