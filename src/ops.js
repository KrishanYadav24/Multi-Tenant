import { openCache } from './cache.js';
import { openDatabase } from './db.js';
import { auditRows } from './reports.js';

const [command, campus] = process.argv.slice(2);
if (!['status', 'audit'].includes(command) || (command === 'audit' && !campus)) {
  console.error('Run npm run ops -- status or npm run ops -- audit <campus-code|all>.');
  process.exitCode = 1;
} else {
  const db = await openDatabase();
  try {
    if (command === 'status') {
      const cache = await openCache();
      try {
        await db.transaction(null, (tx) => tx.get('SELECT 1 AS ready'), { write: false });
        console.log(JSON.stringify({ database: process.env.DATABASE_URL ? 'postgresql' : 'sqlite', cache: cache.status, ready: true }));
        if (cache.status === 'redis-unavailable') process.exitCode = 1;
      } finally {
        cache.close();
      }
    } else {
      const campuses = await db.transaction(null, (tx) => campus === 'all'
        ? tx.all('SELECT id, slug FROM tenants ORDER BY slug')
        : tx.all('SELECT id, slug FROM tenants WHERE slug = ?', campus), { write: false });
      if (!campuses.length) throw new Error('No matching campuses.');
      for (const { id, slug } of campuses) {
        const events = await db.transaction(id, (tx) => auditRows(tx, { tenant: id }), { write: false });
        for (const event of events) console.log(JSON.stringify({ campus: slug, ...event, detail: JSON.parse(event.detail) }));
      }
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    await db.close();
  }
}
