import { openDatabase } from './db.js';
import { provisionTenant } from './auth.js';

const [slug, name, username, timezone] = process.argv.slice(2);
if (!slug || !name || !username || !process.env.EXAM_ADMIN_PASSWORD) {
  console.error('Set EXAM_ADMIN_PASSWORD, then run npm run provision -- <campus-code> "<institution>" <admin-username> [time-zone].');
  process.exitCode = 1;
} else {
  const database = await openDatabase();
  try {
    const tenant = await provisionTenant(database, { slug, name, username, timezone, password: process.env.EXAM_ADMIN_PASSWORD });
    console.log(`Provisioned ${tenant.name} (${tenant.slug}).`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    await database.close();
  }
}
