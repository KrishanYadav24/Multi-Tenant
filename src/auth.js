import { createHash, randomBytes, randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { audit } from './db.js';
import { code, field, requireThat } from './validation.js';

const sessionLifetime = 8 * 60 * 60 * 1000;
const dummyHash = bcrypt.hashSync(randomBytes(32).toString('hex'), 12);
const digest = (token) => createHash('sha256').update(token).digest('hex');

export function campusSlug(value) {
  const slug = field(value, 'Campus code', 48).toLowerCase();
  requireThat(/^[a-z0-9][a-z0-9-]*$/.test(slug), 'Use letters, numbers, and hyphens for the campus code.');
  return slug;
}

export function passwordHash(value) {
  requireThat(typeof value === 'string' && value.length >= 12 && Buffer.byteLength(value) <= 72,
    'Passwords require at least 12 characters and at most 72 UTF-8 bytes.');
  return bcrypt.hash(value, 12);
}

export async function provisionTenant(db, input) {
  const slug = campusSlug(input.slug);
  const name = field(input.name, 'Institution name');
  const username = code(input.username, 'Administrator username');
  const timezone = field(input.timezone ?? 'UTC', 'Time zone');
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone }).format();
  } catch {
    requireThat(false, 'Enter a valid IANA time zone.');
  }
  const hash = await passwordHash(input.password);
  const tenant = randomUUID();
  return db.transaction(tenant, async (tx) => {
    const created = await tx.run('INSERT INTO tenants VALUES (?, ?, ?, ?) ON CONFLICT (slug) DO NOTHING',
      tenant, slug, name, timezone);
    requireThat(created, 'This campus code already exists.', 409);
    await tx.run('INSERT INTO accounts VALUES (?, ?, ?, ?)', tenant, username, hash, 'admin');
    await audit(tx, tenant, username, 'TENANT_PROVISIONED', null, { slug });
    return { id: tenant, slug, name, timezone };
  });
}

export async function login(db, input) {
  const slug = campusSlug(input.campus);
  const username = code(input.username, 'Username');
  const password = input.password;
  requireThat(typeof password === 'string' && Buffer.byteLength(password) <= 72, 'Invalid credentials.', 401);
  const campus = await db.transaction(null, (tx) => tx.get('SELECT * FROM tenants WHERE slug = ?', slug), { write: false });
  const account = campus && await db.transaction(campus.id,
    (tx) => tx.get('SELECT * FROM accounts WHERE tenant_id = ? AND username = ?', campus.id, username),
    { write: false });
  const hash = account?.password_hash;
  const valid = await bcrypt.compare(password, hash && hash !== '!' ? hash : dummyHash);
  requireThat(valid && hash !== '!' && account, 'Invalid credentials.', 401);
  const token = randomBytes(32).toString('base64url');
  await db.transaction(campus.id, async (tx) => {
    await tx.run('DELETE FROM login_sessions WHERE tenant_id = ? AND expires_at <= ?', campus.id, Date.now());
    await tx.run('INSERT INTO login_sessions VALUES (?, ?, ?, ?)', campus.id, digest(token), username, Date.now() + sessionLifetime);
  });
  return { token: `${campus.id}.${token}`, expiresIn: sessionLifetime / 1000 };
}

export async function identify(db, credential) {
  requireThat(typeof credential === 'string' && /^[\da-f-]{36}\.[\w-]{43}$/.test(credential),
    'Sign in to continue.', 401);
  const [tenant, token] = credential.split('.');
  const user = await db.transaction(tenant, (tx) => tx.get(`
    SELECT a.tenant_id AS tenant, a.username, a.role, t.name AS campus, t.timezone
    FROM login_sessions l
    JOIN accounts a ON a.tenant_id = l.tenant_id AND a.username = l.username
    JOIN tenants t ON t.id = a.tenant_id
    WHERE l.tenant_id = ? AND l.token_hash = ? AND l.expires_at > ?
  `, tenant, digest(token), Date.now()), { write: false });
  requireThat(user, 'Your session has expired. Sign in again.', 401);
  return user;
}

export async function logout(db, user, credential) {
  const token = credential.split('.')[1];
  await db.transaction(user.tenant, (tx) =>
    tx.run('DELETE FROM login_sessions WHERE tenant_id = ? AND token_hash = ?', user.tenant, digest(token)));
}

export async function createRoleAccount(tx, tenant, username, hash, role) {
  const added = await tx.run('INSERT INTO accounts VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING',
    tenant, username, hash, role);
  const account = !added && await tx.get('SELECT role FROM accounts WHERE tenant_id = ? AND username = ?', tenant, username);
  requireThat(added || account?.role === role, `${username} is already used by a different role.`, 409);
}

export function allow(user, role) {
  requireThat(user.role === role, 'Your role cannot access this resource.', 403);
}
