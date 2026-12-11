import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { openDatabase } from './db.js';
import { openCache } from './cache.js';
import { allow, identify, login, logout, passwordHash } from './auth.js';
import { addInvigilator, createExam, listExams, listHalls, saveHall, setExamHalls, updateStaffPassword } from './configuration.js';
import { prepareRoster, importRoster } from './roster.js';
import { chart, complete, generate, overrideSeat, publish, recalculate, restrictHall } from './allocation.js';
import { createPlan, preparePlan } from './planner.js';
import { hallSheet, invigilatorSessions, markAttendance, studentSeat, studentSessions } from './portals.js';
import { attendanceReport, auditReport, auditRows, csv, seatingReport, seatSlip } from './reports.js';
import { HttpError, record, requireThat } from './validation.js';

const assets = new Map([
  ['/', ['../public/index.html', 'text/html']],
  ['/app.js', ['../public/app.js', 'text/javascript']],
  ['/admin.js', ['../public/admin.js', 'text/javascript']],
  ['/planner.js', ['../public/planner.js', 'text/javascript']],
  ['/sidebar.js', ['../public/sidebar.js', 'text/javascript']],
  ['/views.js', ['../public/views.js', 'text/javascript']],
  ['/styles.css', ['../public/styles.css', 'text/css']],
  ['/manifest.webmanifest', ['../public/manifest.webmanifest', 'application/manifest+json']],
  ['/icon-192.png', ['../public/icon-192.png', 'image/png']],
  ['/icon-512.png', ['../public/icon-512.png', 'image/png']],
  ['/roster-example.csv', ['../public/roster-example.csv', 'text/csv']],
  ['/scanner.js', ['../node_modules/@zxing/browser/umd/zxing-browser.min.js', 'text/javascript']],
]);

function send(response, body, status = 200) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body ?? {}));
}

function download(response, content, type, filename, extra) {
  response.writeHead(200, { 'Content-Type': type, 'Content-Disposition': `attachment; filename="${filename}"`, ...extra });
  response.end(content);
}

function cookie(credential, seconds, secure) {
  return `exam_session=${credential}; Max-Age=${seconds}; Path=/; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`;
}

async function body(request, format = 'json') {
  const limit = 4 * 1024 * 1024;
  requireThat(Number(request.headers['content-length'] ?? 0) <= limit, 'Upload exceeds 4 MiB.', 413);
  const type = request.headers['content-type']?.split(';')[0];
  requireThat(type === 'application/json' || (format === 'roster' && type === 'text/csv'),
    'Send JSON or a supported CSV upload.', 415);
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    requireThat(size <= limit, 'Upload exceeds 4 MiB.', 413);
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (type === 'text/csv') return { format: 'csv', data: text };
  try {
    const input = record(JSON.parse(text), 'Request data');
    return format === 'roster' ? { format: 'json', data: input } : input;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, 'Request contains invalid JSON.');
  }
}

export async function createApplication({ database, cache, secureCookies = process.env.SECURE_COOKIES === 'true' } = {}) {
  const db = database ?? await openDatabase();
  const store = cache ?? await openCache();
  const streams = new Set();
  const failures = new Map();
  let activeLogins = 0;
  function refreshTenant(tenant) {
    for (const stream of streams) {
      if (stream.tenant === tenant && !stream.response.write('event: refresh\ndata: {}\n\n')) stream.response.end();
    }
  }
  await store.subscribe(refreshTenant);
  const routes = [];
  const add = (method, pattern, role, handle) => routes.push({ method, pattern, role, handle });
  const read = (context, operation) => db.transaction(context.user.tenant, operation, { write: false });
  const write = async ({ user }, operation) => {
    const result = await db.transaction(user.tenant, operation);
    refreshTenant(user.tenant);
    store.announce(user.tenant);
    return result;
  };

  add('GET', /^\/api\/admin\/overview$/, 'admin', (ctx) => read(ctx, async (tx) => ({
    halls: await listHalls(tx, ctx.user.tenant),
    exams: await listExams(tx, ctx.user.tenant),
    courses: await tx.all('SELECT code, title, cohort FROM courses WHERE tenant_id = ? ORDER BY code', ctx.user.tenant),
    staff: await tx.all('SELECT staff_code, name, department, max_duties FROM invigilators WHERE tenant_id = ? ORDER BY name', ctx.user.tenant),
  })));
  add('POST', /^\/api\/admin\/halls$/, 'admin', async (ctx) => {
    const input = await body(ctx.request);
    return write(ctx, (tx) => saveHall(tx, ctx.user, input));
  });
  add('PUT', /^\/api\/admin\/halls\/([\w-]+)$/, 'admin', async (ctx) => {
    const input = await body(ctx.request);
    return write(ctx, (tx) => saveHall(tx, ctx.user, input, ctx.args[0], true));
  });
  add('POST', /^\/api\/admin\/exams$/, 'admin', async (ctx) => {
    const input = await body(ctx.request);
    return write(ctx, (tx) => createExam(tx, ctx.user, input));
  });
  add('POST', /^\/api\/admin\/plans$/, 'admin', async (ctx) => {
    const plan = preparePlan(await body(ctx.request));
    return write(ctx, (tx) => createPlan(tx, ctx.user, plan));
  });
  add('PUT', /^\/api\/admin\/exams\/([\w-]+)\/halls$/, 'admin', async (ctx) => {
    const { hallIds } = await body(ctx.request);
    return write(ctx, (tx) => setExamHalls(tx, ctx.user, ctx.args[0], hallIds));
  });
  add('POST', /^\/api\/admin\/exams\/([\w-]+)\/roster$/, 'admin', async (ctx) => {
    const { format, data } = await body(ctx.request, 'roster');
    const prepared = await prepareRoster(data, format);
    return write(ctx, (tx) => importRoster(tx, ctx.user, ctx.args[0], prepared));
  });
  add('POST', /^\/api\/admin\/staff$/, 'admin', async (ctx) => {
    const input = await body(ctx.request);
    const hash = await passwordHash(input.password);
    return write(ctx, (tx) => addInvigilator(tx, ctx.user, input, hash));
  });
  add('PUT', /^\/api\/admin\/staff\/([\w.-]+)\/password$/, 'admin', async (ctx) => {
    const input = await body(ctx.request);
    const hash = await passwordHash(input.password);
    return write(ctx, (tx) => updateStaffPassword(tx, ctx.user, ctx.args[0], hash));
  });
  add('GET', /^\/api\/admin\/exams\/([\w-]+)$/, 'admin',
    (ctx) => read(ctx, (tx) => chart(tx, ctx.user.tenant, ctx.args[0])));
  add('POST', /^\/api\/admin\/exams\/([\w-]+)\/(generate|publish|complete|override|recalculate)$/, 'admin', async (ctx) => {
    const input = await body(ctx.request);
    const operation = { generate, publish, complete, override: overrideSeat, recalculate }[ctx.args[1]];
    return write(ctx, (tx) => operation(tx, ctx.user, ctx.args[0], input));
  });
  add('POST', /^\/api\/admin\/exams\/([\w-]+)\/restrict\/([\w-]+)$/, 'admin', async (ctx) => {
    const input = await body(ctx.request);
    return write(ctx, (tx) => restrictHall(tx, ctx.user, ctx.args[0], ctx.args[1], input));
  });
  add('GET', /^\/api\/admin\/reports\/audit\.(csv|pdf)$/, 'admin', async (ctx) => {
    const rows = await read(ctx, (tx) => auditRows(tx, ctx.user, ctx.url.searchParams.get('exam')));
    if (ctx.args[0] === 'pdf') {
      download(ctx.response, await auditReport(rows, ctx.user), 'application/pdf', 'exam-audit.pdf');
      return;
    }
    const headings = ['UTC time', 'ID', 'Exam', 'Actor', 'Event', 'Metadata'];
    const content = rows.map((row) => [new Date(Number(row.occurred_at)).toISOString(),
      row.id, row.exam_id, row.actor, row.event, row.detail]);
    download(ctx.response, csv([headings, ...content]), 'text/csv; charset=utf-8', 'exam-audit.csv');
  });
  add('GET', /^\/api\/admin\/exams\/([\w-]+)\/attendance\.csv$/, 'admin', async (ctx) => {
    const data = await read(ctx, (tx) => chart(tx, ctx.user.tenant, ctx.args[0]));
    const report = attendanceReport(data, ctx.user);
    download(ctx.response, report.content, 'text/csv; charset=utf-8', 'exam-attendance.csv',
      report.signature ? { 'X-Report-Signature': `sha256=${report.signature}` } : undefined);
  });
  add('GET', /^\/api\/admin\/exams\/([\w-]+)\/seating\.csv$/, 'admin', async (ctx) => {
    const data = await read(ctx, (tx) => chart(tx, ctx.user.tenant, ctx.args[0]));
    download(ctx.response, seatingReport(data), 'text/csv; charset=utf-8', 'exam-seating.csv');
  });

  add('GET', /^\/api\/student\/exams$/, 'student', (ctx) => read(ctx, (tx) => studentSessions(tx, ctx.user)));
  add('GET', /^\/api\/student\/exams\/([\w-]+)$/, 'student', (ctx) => studentSeat(db, store, ctx.user, ctx.args[0]));
  add('GET', /^\/api\/student\/exams\/([\w-]+)\/slip\.pdf$/, 'student', async (ctx) => {
    const data = await studentSeat(db, store, ctx.user, ctx.args[0]);
    download(ctx.response, await seatSlip(data, ctx.user), 'application/pdf', 'exam-seat-slip.pdf');
  });
  add('GET', /^\/api\/invigilator\/exams$/, 'invigilator', (ctx) => read(ctx, (tx) => invigilatorSessions(tx, ctx.user)));
  add('GET', /^\/api\/invigilator\/exams\/([\w-]+)$/, 'invigilator',
    (ctx) => read(ctx, (tx) => hallSheet(tx, ctx.user, ctx.args[0])));
  add('POST', /^\/api\/invigilator\/exams\/([\w-]+)\/attendance$/, 'invigilator', async (ctx) => {
    const input = await body(ctx.request);
    return write(ctx, (tx) => markAttendance(tx, ctx.user, ctx.args[0], input));
  });

  const server = createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
    response.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    if (secureCookies) response.setHeader('Strict-Transport-Security', 'max-age=31536000');
    try {
      const url = new URL(request.url, 'http://localhost');
      const path = url.pathname;
      const asset = request.method === 'GET' && assets.get(path);
      if (asset) {
        const [file, mime] = asset;
        const payload = await readFile(new URL(file, import.meta.url));
        response.writeHead(200, { 'Content-Type': mime.startsWith('image/') ? mime : `${mime}; charset=utf-8` });
        response.end(payload);
        return;
      }
      if (request.method === 'GET' && path === '/api/health') {
        await db.transaction(null, (tx) => tx.get('SELECT 1 AS ready'), { write: false });
        send(response, { status: 'ready' });
        return;
      }
      if (request.method === 'POST' && path === '/api/login') {
        const input = await body(request);
        const key = JSON.stringify([String(input.campus ?? '').slice(0, 48), String(input.username ?? '').slice(0, 48)]).toLowerCase();
        const now = Date.now();
        const previous = failures.get(key);
        const counter = previous?.until > now ? previous : { count: 0, until: now + 60_000 };
        requireThat(counter.count < 8 && activeLogins < 12, 'Too many sign-in attempts. Try again shortly.', 429);
        if (failures.size >= 5000) failures.delete(failures.keys().next().value);
        counter.count++;
        failures.set(key, counter);
        activeLogins++;
        try {
          const result = await login(db, input);
          failures.delete(key);
          response.setHeader('Set-Cookie', cookie(result.token, result.expiresIn, secureCookies));
          send(response, { signedIn: true });
        } finally {
          activeLogins--;
        }
        return;
      }
      requireThat(path.startsWith('/api/'), 'Page not found.', 404);
      const credential = /(?:^|;\s*)exam_session=([^;]+)/.exec(request.headers.cookie ?? '')?.[1];
      const user = await identify(db, credential);
      if (request.method === 'GET' && path === '/api/me') return send(response, user);
      if (request.method === 'POST' && path === '/api/logout') {
        await body(request);
        await logout(db, user, credential);
        response.setHeader('Set-Cookie', cookie('', 0, secureCookies));
        return send(response, { signedOut: true });
      }
      if (request.method === 'GET' && path === '/api/events') {
        requireThat(streams.size < 4000, 'Live connection capacity reached.', 503);
        response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no' });
        response.write('retry: 5000\n: connected\n\n');
        const connection = { tenant: user.tenant, response };
        streams.add(connection);
        const heartbeat = setInterval(() => response.write(': keep-alive\n\n'), 15_000);
        const timeout = setTimeout(() => response.end(), 60_000);
        response.once('close', () => {
          streams.delete(connection);
          clearInterval(heartbeat);
          clearTimeout(timeout);
        });
        return;
      }
      for (const route of routes) {
        if (request.method !== route.method) continue;
        const match = route.pattern.exec(path);
        if (!match) continue;
        allow(user, route.role);
        const result = await route.handle({ request, response, user, url, args: match.slice(1) });
        if (!response.headersSent) send(response, result);
        return;
      }
      throw new HttpError(404, 'Endpoint not found.');
    } catch (error) {
      if (!(error instanceof HttpError)) console.error(error);
      if (!response.headersSent) send(response, {
        error: error instanceof HttpError ? error.message : 'The server could not complete this request.',
        ...(error instanceof HttpError && error.details !== undefined ? { details: error.details } : {}),
      }, error instanceof HttpError ? error.status : 500);
      else response.end();
    }
  });
  return {
    server,
    async close() {
      for (const stream of streams) stream.response.end();
      if (server.listening) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      store.close();
      await db.close();
    },
  };
}
