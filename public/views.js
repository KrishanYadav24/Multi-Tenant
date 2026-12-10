import { api, button, date, empty, entries, errorText, field, h, header, link, notify, openEditor, refresh, seatGrid, state, status, table } from './app.js';

const rolePath = (role, exam) => `/${role}/exams${exam ? '/' + exam : ''}`;
const coord = (row, col) => `${row}:${col}`;
const floorName = (floor) => floor === 0 ? 'Ground floor' : `Floor ${floor}`;
let syncing = false;
let scanner;

function selector(exams, current) {
  return h('label', { class: 'session-selector' }, h('span', {}, 'Exam session'),
    h('select', { onchange: (event) => { state.exam = event.target.value; refresh(); } },
      exams.map((exam) => h('option', { value: exam.id, selected: exam.id === current.id }, exam.title))));
}

export async function renderStudent() {
  const role = 'student';
  const exams = await api(rolePath(role));
  const title = header('My exam seat', 'View your published assignment and download your hall ticket.');
  if (!exams.length) {
    state.previousSeat = null;
    return [title, h('section', { class: 'panel' }, empty('No published assignment', 'Your seat will appear when the exam office publishes it.'))];
  }
  const current = exams.find((item) => item.id === state.exam) ?? exams[0];
  const data = await api(rolePath(role, current.id));
  const { seat, exam } = data;
  const key = `${seat.hall_id}:${seat.row_no}:${seat.col_no}`;
  const previous = state.previousSeat?.exam === exam.id ? state.previousSeat : null;
  const changed = Boolean(previous && (previous.key !== key || previous.changed));
  state.previousSeat = { exam: exam.id, key, changed };
  const blocked = new Set(data.blocked.map((item) => coord(item.row_no, item.col_no)));
  return [
    title, selector(exams, current),
    changed ? h('div', { class: 'seat-notice', role: 'status' }, h('span', {}, 'Your seat assignment changed. Use the updated hall ticket.'),
      button('Dismiss', (event) => {
        state.previousSeat.changed = false;
        event.target.closest('.seat-notice').remove();
      }, 'small')) : null,
    h('div', { class: 'student-layout' },
      h('section', { class: 'panel student-ticket' },
        h('p', { class: 'ticket-title' }, exam.title),
        h('h2', {}, `Hall ${seat.room}`),
        h('p', {}, `${seat.building} · ${floorName(seat.floor)}`),
        h('div', { class: 'seat-details' },
          h('div', {}, h('span', {}, 'Row'), h('strong', {}, String(seat.row_no))),
          h('div', {}, h('span', {}, 'Seat'), h('strong', {}, String(seat.col_no)))),
        h('p', {}, `Report by ${date(exam.reporting_at)} (${state.user.timezone})`),
        link('Download seat slip', '/api' + rolePath(role, exam.id) + '/slip.pdf', 'primary')),
      h('section', { class: 'panel student-grid' },
        h('div', { class: 'panel-heading' }, h('div', {}, h('h2', {}, 'Hall layout'), h('p', {}, 'Your seat is marked in green.'))),
        h('div', { class: 'chart-body' }, h('div', { class: 'front-label' }, 'Front of hall'),
          seatGrid(seat.rows, seat.columns, (row, col) => {
            const yours = row === seat.row_no && col === seat.col_no;
            return h('span', { class: `seat ${yours ? 'yours' : blocked.has(coord(row, col)) ? 'blocked' : ''}`,
              title: `Row ${row}, seat ${col}${yours ? ' (your seat)' : ''}` }, String(col));
          })))),
  ].filter(Boolean);
}

function queueKey(user = state.user) {
  return `exam-desk:attendance:${user.tenant}:${user.username}`;
}

function queued(user = state.user) {
  try {
    return JSON.parse(localStorage.getItem(queueKey(user)) ?? '[]');
  } catch {
    return [];
  }
}

function writeQueue(items, user = state.user) {
  localStorage.setItem(queueKey(user), JSON.stringify(items));
}

function attendancePath(exam) {
  return rolePath('invigilator', exam) + '/attendance';
}

async function mark(exam, input) {
  try {
    await api(attendancePath(exam), { method: 'POST', body: input });
    notify(`Marked ${input.status.toLowerCase()}.`);
  } catch (error) {
    if (error.status || navigator.onLine && !(error instanceof TypeError)) throw error;
    try {
      const items = queued();
      if (items.length >= 250) throw new Error('Queue full.');
      writeQueue([...items, { exam, input, id: globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}` }]);
      notify('Attendance saved on this device and queued for sync.');
    } catch {
      throw new Error('Attendance could not be queued on this device. Reconnect and try again.');
    }
  }
}

export async function syncAttendance() {
  const user = state.user;
  if (syncing || user?.role !== 'invigilator' || !navigator.onLine) return;
  syncing = true;
  let changes = 0;
  try {
    for (const item of queued(user)) {
      if (item.error || state.user !== user) continue;
      try {
        await api(attendancePath(item.exam), { method: 'POST', body: item.input });
        writeQueue(queued(user).filter((entry) => entry.id !== item.id), user);
        changes++;
      } catch (error) {
        if (!error.status || error.status === 401 || error.status >= 500) break;
        const revised = queued(user).map((entry) => entry.id === item.id ? { ...entry, error: errorText(error) } : entry);
        writeQueue(revised, user);
        changes++;
      }
    }
    if (changes && state.user === user) refresh({ quiet: true });
  } finally {
    syncing = false;
  }
}

function queueStatus() {
  const items = queued();
  if (!items.length) return null;
  return h('section', { class: 'panel queue-panel' },
    h('strong', {}, `${items.length} attendance update${items.length === 1 ? '' : 's'} saved on this device`),
    h('p', {}, 'Pending updates sync when the connection returns. Review any rejected updates.'),
    items.filter((item) => item.error).map((item) => h('div', { class: 'queue-error' },
      h('span', {}, `${item.input.registration} · ${item.error}`),
      button('Retry', () => {
        writeQueue(queued().map((entry) => entry.id === item.id ? { ...entry, error: undefined } : entry));
        syncAttendance();
        refresh();
      }, 'small'),
      button('Discard', () => {
        writeQueue(queued().filter((entry) => entry.id !== item.id));
        refresh();
      }, 'small'))));
}

function scannerLibrary() {
  scanner ??= new Promise((resolve, reject) => {
    const script = h('script', { src: '/scanner.js', onload: () => resolve(window.ZXingBrowser),
      onerror: () => { scanner = undefined; reject(new Error('Scanner could not load.')); } });
    document.head.append(script);
  });
  return scanner;
}

function scanButton(target, label) {
  const video = h('video', { class: 'scan-video', muted: true, playsInline: true, hidden: true });
  const message = h('p', { class: 'muted', role: 'status', hidden: true });
  let driver;
  let running = false;
  const activate = button(label, async () => {
    if (running) {
      driver?.stop();
      running = false;
      video.hidden = true;
      activate.textContent = label;
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      message.textContent = 'Camera access requires HTTPS or localhost. You can enter or scan the code into the field.';
      message.hidden = false;
      return;
    }
    const parent = activate.closest('dialog');
    activate.disabled = true;
    message.hidden = true;
    try {
      const lib = await scannerLibrary();
      if (!parent.open) return;
      running = true;
      video.hidden = false;
      activate.textContent = 'Stop camera';
      parent.addEventListener('close', () => { running = false; driver?.stop(); }, { once: true });
      const reader = new lib.BrowserMultiFormatReader();
      driver = await reader.decodeFromConstraints({ video: { facingMode: { ideal: 'environment' } }, audio: false }, video,
        (result, _error, controls) => {
          if (!result || !running) return;
          controls.stop();
          running = false;
          video.hidden = true;
          activate.textContent = label;
          const input = parent.querySelector(`input[name="${target}"]`);
          input.value = result.getText();
          input.focus();
        });
      if (!running) driver.stop();
    } catch {
      running = false;
      video.hidden = true;
      activate.textContent = label;
      message.textContent = 'Camera unavailable. Check permissions or enter the code in the field.';
      message.hidden = false;
    } finally {
      activate.disabled = false;
    }
  }, 'small');
  return h('div', { class: 'scan' }, activate, video, message);
}

function attendanceEditor(exam, person) {
  const select = h('select', { name: 'status' },
    h('option', { value: 'PRESENT', selected: person?.status !== 'ABSENT' }, 'Present'),
    h('option', { value: 'ABSENT', selected: person?.status === 'ABSENT' }, 'Absent'));
  const barcode = field('Booklet barcode (optional)', { name: 'barcode', value: person?.barcode ?? '', maxlength: 100, autocomplete: 'off' });
  const scan = scanButton('barcode', 'Scan booklet');
  function update() {
    barcode.hidden = scan.hidden = select.value === 'ABSENT';
  }
  select.addEventListener('change', update);
  update();
  openEditor('Record attendance', 'Scan the student’s hall ticket or enter their registration number.', [
    field('Registration or ticket code', { name: 'registration', value: person?.reg_no ?? '', maxlength: 100, required: true, autocomplete: 'off' }),
    scanButton('registration', 'Scan hall ticket'),
    h('label', { class: 'field' }, h('span', {}, 'Attendance'), select),
    barcode, scan,
  ], async (form) => {
    const input = entries(form);
    if (input.status === 'ABSENT') delete input.barcode;
    await mark(exam, input);
  }, 'Save attendance');
}

function roster(exam, people) {
  const list = h('div', {}, '');
  const apply = (query) => {
    const lower = query.trim().toLowerCase();
    const filtered = people.filter((person) =>
      [person.reg_no, person.name, person.course_code].some((value) => value.toLowerCase().includes(lower)));
    list.replaceChildren(filtered.length ? table(['Student', 'Seat', 'Attendance', 'Booklet', ''],
      filtered.map((person) => [
        h('div', { class: 'person' }, h('strong', {}, person.name), h('small', {}, `${person.reg_no} · ${person.course_code}`)),
        `R${person.row_no} / S${person.col_no}`,
        person.status ? status(person.status) : 'Unmarked',
        person.barcode || '—',
        h('div', { class: 'actions row-actions' },
          button('Present', async (event) => {
            event.target.disabled = true;
            try { await mark(exam.id, { registration: person.reg_no, status: 'PRESENT', barcode: person.barcode }); refresh(); }
            catch (error) { notify(errorText(error)); event.target.disabled = false; }
          }, 'small', { 'aria-label': `Mark ${person.name} present` }),
          button('Absent', async (event) => {
            if (person.barcode) return attendanceEditor(exam.id, { ...person, status: 'ABSENT' });
            event.target.disabled = true;
            try { await mark(exam.id, { registration: person.reg_no, status: 'ABSENT' }); refresh(); }
            catch (error) { notify(errorText(error)); event.target.disabled = false; }
          }, 'small', { 'aria-label': `Mark ${person.name} absent` }),
          button('Edit', () => attendanceEditor(exam.id, person), 'small', { 'aria-label': `Edit attendance for ${person.name}` })),
      ])) : empty('No matching students', 'Try a name, registration number, or course code.'));
  };
  const search = field('Search roster', { type: 'search', placeholder: 'Name, registration, or course', value: state.rosterFilter ?? '',
    oninput: (event) => { state.rosterFilter = event.target.value; apply(state.rosterFilter); } });
  apply(state.rosterFilter ?? '');
  return h('section', { class: 'panel roster' }, h('div', { class: 'panel-heading' }, h('h2', {}, 'Hall roster'), search), list);
}

export async function renderInvigilator() {
  const role = 'invigilator';
  const snapshot = state.invigilatorSnapshot ??= { exams: null, sheets: new Map() };
  try {
    snapshot.exams = await api(rolePath(role));
  } catch (error) {
    if (!(error instanceof TypeError) || !snapshot.exams) throw error;
  }
  const exams = snapshot.exams;
  const title = header('My invigilation duties', 'Open your assigned hall sheet to verify students and record booklets.');
  if (!exams.length) return [title, queueStatus(), h('section', { class: 'panel' },
    empty('No published duties', 'Published invigilation duties will appear here.'))].filter(Boolean);
  const current = exams.find((item) => item.id === state.exam) ?? exams[0];
  if (Date.now() < Number(current.reveal_at)) return [title, selector(exams, current), queueStatus(),
    h('section', { class: 'panel' }, empty('Hall assignment is under embargo', `The hall sheet opens ${date(current.reveal_at)} (${state.user.timezone}).`))].filter(Boolean);
  try {
    snapshot.sheets.set(current.id, await api(rolePath(role, current.id)));
  } catch (error) {
    if (!(error instanceof TypeError) || !snapshot.sheets.has(current.id)) throw error;
  }
  const { exam, hall, people } = snapshot.sheets.get(current.id);
  const present = people.filter((person) => person.status === 'PRESENT').length;
  const marked = people.filter((person) => person.status).length;
  return [title, selector(exams, current), queueStatus(),
    h('section', { class: 'panel exam-banner' }, h('div', {}, h('h2', {}, `Hall ${hall.room}`),
      h('p', {}, `${hall.building} · ${floorName(hall.floor)} · ${present} present · ${marked} of ${people.length} marked`)),
    button('Scan or mark attendance', () => attendanceEditor(exam.id), 'primary')),
    roster(exam, people)].filter(Boolean);
}
