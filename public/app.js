import { renderAdmin } from './admin.js';
import { renderInvigilator, renderStudent, syncAttendance } from './views.js';
import { planEditor } from './planner.js';
import { createSidebar } from './sidebar.js';

export const state = { user: null, tab: 'exams', exam: null, hall: null };
const app = document.querySelector('#app');
const editor = document.querySelector('#editor');
let stream;
let clock;
let toastTimer;
let refreshTimer;
let live = false;
let requestVersion = 0;
let installPrompt;
let sidebar;
const themeKey = 'exam-desk:theme';

export function h(tag, options = {}, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(options)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') element.className = value;
    else if (key === 'data') Object.assign(element.dataset, value);
    else if (key.startsWith('on')) element.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key in element && !key.includes('-')) element[key] = value;
    else element.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat(Infinity)) {
    if (child !== null && child !== undefined && child !== false) element.append(child);
  }
  return element;
}

export async function api(path, { method = 'GET', body, type = 'application/json' } = {}) {
  const response = await fetch('/api' + path, {
    method,
    ...(body !== undefined && { headers: { 'Content-Type': type }, body: type === 'application/json' ? JSON.stringify(body) : body }),
  });
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error), { status: response.status, details: data.details });
  return data;
}

export function errorText(error) {
  if (!error.details) return error.message;
  if (Array.isArray(error.details)) {
    return [error.message, ...error.details.slice(0, 8).map((item) => item.source
      ? `${item.source} · ${item.message}` : `${item.building ?? ''} ${item.room ?? ''}`)].join('\n');
  }
  if ('totalDeficit' in error.details) {
    return `${error.message} Total deficit: ${error.details.totalDeficit}. Accessible deficit: ${error.details.accessibleDeficit}.`;
  }
  return error.message;
}

export function notify(message) {
  const toast = document.querySelector('#toast');
  toast.textContent = message;
  toast.classList.add('shown');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('shown'), 4500);
}

export const button = (label, callback, variant = 'secondary', options = {}) =>
  h('button', { type: 'button', class: `button ${variant}`, onclick: callback, ...options }, label);
export const link = (label, url, variant = 'secondary') => h('a', { class: `button ${variant}`, href: url }, label);

function installButton() {
  return button('Install app', async () => {
    const prompt = installPrompt;
    installPrompt = null;
    updateInstallButtons();
    await prompt?.prompt();
  }, 'small install-app', { hidden: !installPrompt });
}

function updateInstallButtons() {
  for (const control of document.querySelectorAll('.install-app')) control.hidden = !installPrompt;
}
export const status = (value) => h('span', { class: `status s-${value.toLowerCase()}` },
  value[0] + value.slice(1).toLowerCase());

export function date(value) {
  return new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'medium', timeStyle: 'short', timeZone: state.user?.timezone ?? 'UTC',
  }).format(Number(value));
}

export function header(title, description, actions) {
  return h('div', { class: 'page-heading' }, h('div', {}, h('h1', {}, title), h('p', {}, description)), actions);
}

export function field(label, attrs = {}) {
  return h('label', { class: 'field' }, h('span', {}, label), h('input', attrs));
}

export function check(label, attrs) {
  return h('label', { class: 'check' }, h('input', { type: 'checkbox', ...attrs }), h('span', {}, label));
}

export function entries(form) {
  return Object.fromEntries(new FormData(form));
}

export function empty(title, description) {
  return h('div', { class: 'empty' }, h('strong', {}, title), h('p', {}, description));
}

export function table(headings, rows) {
  return h('div', { class: 'table-wrap' }, h('table', {}, h('thead', {}, h('tr', {},
    headings.map((heading) => h('th', { scope: 'col' }, heading)))), h('tbody', {}, rows.map((row) =>
    h('tr', {}, row.map((value) => h('td', {}, value ?? '—')))))));
}

export function openEditor(title, description, fields, save, label = 'Save') {
  const message = h('div', { class: 'form-error', role: 'alert', hidden: true });
  const submit = h('button', { class: 'button primary', type: 'submit' }, label);
  const close = button('Cancel', () => editor.close());
  const form = h('form', { class: 'editor-form' }, fields, message, h('div', { class: 'actions form-actions' }, close, submit));
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    message.hidden = true;
    submit.disabled = close.disabled = true;
    try {
      await save(form);
      editor.close();
      await refresh();
    } catch (error) {
      message.textContent = errorText(error);
      message.hidden = false;
    } finally {
      submit.disabled = close.disabled = false;
    }
  });
  editor.replaceChildren(h('div', { class: 'editor-heading' }, h('h2', { id: 'editor-title' }, title), h('p', {}, description)), form);
  editor.showModal();
}

export function seatGrid(rows, columns, display) {
  const grid = h('div', { class: 'seat-grid', 'aria-label': 'Seat layout' });
  grid.style.gridTemplateColumns = `repeat(${columns}, minmax(29px, 1fr))`;
  for (let row = 1; row <= rows; row++) {
    for (let col = 1; col <= columns; col++) grid.append(display(row, col));
  }
  return h('div', { class: 'grid-scroll' }, grid);
}

async function navigate(tab) {
  state.tab = tab;
  state.hall = null;
  sidebar.setActive(tab);
  await refresh();
}

const icons = {
  exams: 'M5 4h14v16H5zM8 2v4m8-4v4M5 9h14m-10 4h2m3 0h2m-7 4h2',
  halls: 'M3 20h18M5 20V8l7-4 7 4v12M9 20v-6h6v6m-6-9h6',
  staff: 'M16 20v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2m16 0v-2a4 4 0 0 0-3-4M10 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm6-7a4 4 0 0 1 0 7',
  seat: 'M6 13V5h12v8M4 13h16v4H4zM6 17v3m12-3v3',
  rail: 'm14 6-6 6 6 6',
  chevron: 'm6 10 6 6 6-6',
  moon: 'M20 15.1A8.5 8.5 0 0 1 8.9 4 8.5 8.5 0 1 0 20 15.1Z',
  sun: 'M12 2v2m0 16v2M2 12h2m16 0h2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4m0-14.2-1.4 1.4M6.3 17.7l-1.4 1.4M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z',
};
function icon(key) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute('d', icons[key]);
  svg.append(path);
  return svg;
}
function brand() {
  return h('div', { class: 'brand' }, h('span', { class: 'brand-mark' }, icon('seat')), h('span', { class: 'brand-label' }, 'Exam desk'));
}

function updateThemeToggle(control) {
  const dark = document.documentElement.dataset.theme === 'dark';
  const label = dark ? 'Switch to light theme' : 'Switch to dark theme';
  control.setAttribute('aria-label', label);
  control.title = label;
  control.replaceChildren(icon(dark ? 'sun' : 'moon'));
}

function applyTheme(theme) {
  const root = document.documentElement;
  root.dataset.theme = theme;
  const background = getComputedStyle(root).getPropertyValue('--swiss-white').trim();
  if (background) document.querySelector('meta[name="theme-color"]').content = background;
  for (const control of document.querySelectorAll('.theme-toggle')) updateThemeToggle(control);
}

function themeToggle(placement = '') {
  const control = h('button', { type: 'button', class: `button theme-toggle ${placement}`, onclick: () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    try {
      localStorage.setItem(themeKey, next);
    } catch {
      // The active tab can still switch themes when storage is unavailable.
    }
  } });
  updateThemeToggle(control);
  return control;
}

function layout() {
  sidebar?.destroy();
  const user = state.user;
  if (!user) return signIn();
  const label = { admin: 'Exam controller', student: 'Student', invigilator: 'Invigilator' }[user.role];
  sidebar = createSidebar({ user, label, icon, brand, onNavigate: navigate,
    onPlan: async () => {
      try {
        const [overview] = await Promise.all([api('/admin/overview'), navigate('exams')]);
        if (state.user === user && state.tab === 'exams' && !editor.open) planEditor(overview);
      } catch (error) {
        notify(errorText(error));
      }
    },
    onReports: async () => {
      await navigate('exams');
      const reports = document.querySelector('#exam-reports');
      if (reports) reports.focus();
      else notify('Create or select an exam session to view reports.');
    },
  });
  app.replaceChildren(h('div', { class: 'shell' },
    sidebar.element,
    h('div', { class: 'body' }, h('div', { class: 'topbar' }, h('span', {}, label + ' workspace'),
      h('div', { class: 'actions' }, installButton(), themeToggle(),
      button('Sign out', async () => {
        try {
          await api('/logout', { method: 'POST', body: {} });
          reset();
        } catch (error) {
          if (error.status === 401) reset();
          else notify(error.message);
        }
      }, 'plain'))),
      h('main', { id: 'workspace', tabindex: -1 }, h('p', { class: 'muted' }, 'Loading workspace…')))));
  sidebar.mount();
  sidebar.setActive(state.tab);
}

function signIn() {
  const notice = h('p', { class: 'form-error', hidden: true, role: 'alert' });
  const submit = h('button', { class: 'button primary', type: 'submit' }, 'Sign in');
  const form = h('form', { class: 'login-form' },
    field('Campus code', { name: 'campus', required: true, placeholder: 'Campus code', autocapitalize: 'none' }),
    field('Username or registration number', { name: 'username', required: true, autocomplete: 'username' }),
    field('Password', { name: 'password', type: 'password', required: true, autocomplete: 'current-password' }), notice, submit);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    notice.hidden = true;
    submit.disabled = true;
    try {
      await api('/login', { method: 'POST', body: entries(form) });
      start(await api('/me'));
    } catch (error) {
      notice.textContent = error.message;
      notice.hidden = false;
    } finally {
      submit.disabled = false;
    }
  });
  app.replaceChildren(h('main', { id: 'workspace', class: 'signin' },
    themeToggle('signin-theme'),
    h('div', { class: 'signin-art' }, brand(), h('div', { class: 'signin-copy' },
      h('h1', {}, 'Campus exams,', h('br'), 'in one place.'),
      h('p', {}, 'Find your exam seat, manage hall assignments, or check in students.')),
    h('div', { class: 'seat-motif', 'aria-hidden': 'true' }, Array.from({ length: 40 }, (_, index) =>
      h('span', { class: [6, 9, 20, 27, 33].includes(index) ? 'lit' : '' })))),
    h('div', { class: 'signin-panel' }, h('div', { class: 'signin-content' }, h('h2', {}, 'Sign in to Exam desk'),
      h('p', {}, 'Use the campus credentials provided by your exam office.'), form, installButton()))));
}

function reset() {
  requestVersion++;
  stream?.close();
  clearInterval(clock);
  clearTimeout(refreshTimer);
  if (editor.open) editor.close();
  Object.assign(state, { user: null, tab: 'exams', exam: null, hall: null, previousSeat: null, rosterFilter: '', invigilatorSnapshot: null });
  live = false;
  layout();
}

export async function refresh({ quiet = false } = {}) {
  if (!state.user || (quiet && (editor.open || document.activeElement?.matches('input, select, textarea')))) return;
  const version = ++requestVersion;
  const main = document.querySelector('#workspace');
  try {
    const render = { admin: renderAdmin, student: renderStudent, invigilator: renderInvigilator }[state.user.role];
    const content = await render();
    if (version === requestVersion) main.replaceChildren(...[content].flat(Infinity).filter(Boolean));
  } catch (error) {
    if (version !== requestVersion) return;
    if (error.status === 401) reset();
    else if (!quiet) main.replaceChildren(header('Workspace unavailable', error.message), button('Try again', () => refresh()));
  }
}

function start(user) {
  state.user = user;
  layout();
  refresh();
  if (typeof EventSource === 'function') {
    stream = new EventSource('/api/events');
    stream.onopen = () => { live = true; };
    stream.onerror = () => { live = false; };
    stream.addEventListener('refresh', () => {
      clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => refresh({ quiet: true }), 250);
    });
  }
  let ticks = 0;
  clock = setInterval(() => {
    syncAttendance();
    ticks++;
    if (!live || ticks % 3 === 0) refresh({ quiet: true });
  }, 10_000);
  syncAttendance();
}

window.addEventListener('online', () => { syncAttendance(); refresh({ quiet: true }); });
window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();
  installPrompt = event;
  updateInstallButtons();
});
window.addEventListener('appinstalled', () => {
  installPrompt = null;
  updateInstallButtons();
});
let initialTheme = 'light';
try {
  if (localStorage.getItem(themeKey) === 'dark') initialTheme = 'dark';
} catch {
  // Use the default theme when the browser blocks storage.
}
applyTheme(initialTheme);
signIn();
api('/me').then(start).catch(() => {});
