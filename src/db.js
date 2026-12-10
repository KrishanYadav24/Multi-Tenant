import { readFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import pg from 'pg';

const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
const scopedTables = [...schema.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)]
  .map((match) => match[1]).filter((table) => table !== 'tenants');

export async function openDatabase({
  url = process.env.DATABASE_URL,
  file = process.env.SQLITE_PATH || 'data/exams.sqlite',
} = {}) {
  if (url) {
    const pool = new pg.Pool({
      connectionString: url,
      types: {
        getTypeParser(oid, format) {
          if (oid !== pg.types.builtins.INT8 || format === 'binary') return pg.types.getTypeParser(oid, format);
          return (value) => {
            const number = Number(value);
            if (!Number.isSafeInteger(number)) throw new RangeError('Database integer exceeds safe JavaScript range.');
            return number;
          };
        },
      },
    });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [role] } = await client.query('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user');
      if (role.rolsuper || role.rolbypassrls) throw new Error('DATABASE_URL must use a PostgreSQL role subject to row-level security.');
      await client.query('SELECT pg_advisory_xact_lock(526019)');
      await client.query(schema);
      for (const table of scopedTables) {
        await client.query(`
          ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;
          ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
          DO $$ BEGIN
            CREATE POLICY tenant_scope ON ${table}
            USING (tenant_id = current_setting('exam.tenant', true));
          EXCEPTION WHEN duplicate_object THEN NULL;
          END $$;
        `);
      }
      await client.query(`
        CREATE OR REPLACE FUNCTION prevent_audit_changes() RETURNS trigger
          LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Audit records are append-only'; END $$;
        DROP TRIGGER IF EXISTS audit_immutable ON audit;
        CREATE TRIGGER audit_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON audit
          FOR EACH STATEMENT EXECUTE FUNCTION prevent_audit_changes();
      `);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    return {
      async transaction(tenant, work, { write = true } = {}) {
        const connection = await pool.connect();
        try {
          await connection.query(write ? 'BEGIN' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
          await connection.query("SELECT set_config('exam.tenant', $1, true)", [tenant ?? '']);
          if (write && tenant) {
            await connection.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [tenant]);
          }
          const query = async (sql, ...params) => {
            let index = 0;
            return connection.query(sql.replaceAll('?', () => '$' + ++index), params);
          };
          const result = await work({
            all: async (...args) => (await query(...args)).rows,
            get: async (...args) => (await query(...args)).rows[0],
            run: async (...args) => (await query(...args)).rowCount,
          });
          await connection.query('COMMIT');
          return result;
        } catch (error) {
          await connection.query('ROLLBACK');
          throw error;
        } finally {
          connection.release();
        }
      },
      close: () => pool.end(),
    };
  }

  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000');
  db.exec(schema);
  for (const operation of ['UPDATE', 'DELETE']) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS audit_no_${operation} BEFORE ${operation} ON audit
      BEGIN SELECT RAISE(ABORT, 'Audit records are append-only'); END;`);
  }
  let queue = Promise.resolve();
  return {
    transaction(tenant, work, { write = true } = {}) {
      const next = queue.then(async () => {
        db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
        try {
          const result = await work({
            all: (sql, ...params) => db.prepare(sql).all(...params),
            get: (sql, ...params) => db.prepare(sql).get(...params),
            run: (sql, ...params) => db.prepare(sql).run(...params).changes,
          });
          db.exec('COMMIT');
          return result;
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      });
      queue = next.catch(() => {});
      return next;
    },
    close: async () => { await queue; db.close(); },
  };
}

export function audit(tx, tenant, actor, event, exam, detail) {
  return tx.run(`INSERT INTO audit (tenant_id, id, actor, event, exam_id, detail, occurred_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`, tenant, randomUUID(), actor, event, exam, JSON.stringify(detail), Date.now());
}
