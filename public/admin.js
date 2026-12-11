import { api, button, check, date, empty, entries, field, h, header, link, notify, openEditor, refresh, seatGrid, state, status, table } from './app.js';
import { planEditor, scheduleFields, scheduleInput } from './planner.js';

const at = (exam) => `/admin/exams/${exam}`;
const post = (path, body = {}, method = 'POST') => api(path, { method, body });
const hallName = (hall) => `${hall.building} · ${hall.room}`;
const position = (row, column) => `${row}:${column}`;
const floor = (number) => Number(number) === 0 ? 'Ground floor' : `Floor ${number}`;
const location = (room, row, col) => `${room} · Row ${row}, seat ${col}`;
const checks = (name, nodes) => h('fieldset', {}, h('legend', {}, name), h('div', { class: 'checks' }, nodes));

function metric(label, number, detail) {
  return h('div', { class: 'metric' }, h('span', {}, label), h('strong', {}, String(number)), h('small', {}, detail));
}

function gridPicker(rows, columns, selected, ignored = new Set()) {
  return seatGrid(rows, columns, (row, col) => {
    const key = position(row, col);
    const disabled = ignored.has(key);
    const label = `Row ${row}, seat ${col}`;
    const box = h('button', { type: 'button', class: `seat ${disabled || selected.has(key) ? 'blocked' : ''}`,
      title: label, 'aria-label': label, 'aria-pressed': String(disabled || selected.has(key)), disabled }, String(col));
    box.addEventListener('click', () => {
      if (selected.has(key)) selected.delete(key);
      else selected.add(key);
      box.classList.toggle('blocked', selected.has(key));
      box.setAttribute('aria-pressed', String(selected.has(key)));
    });
    return box;
  });
}

function asCoordinates(keys) {
  return [...keys].map((key) => {
    const [row, column] = key.split(':').map(Number);
    return { row, column };
  });
}

function hallEditor(hall) {
  const original = hall ?? { rows: 5, columns: 6, floor: 0, active: 1, accessible: 0, blocked: [] };
  const blocked = new Set(original.blocked.map(({ row, column }) => position(row, column)));
  const rows = field('Rows', { name: 'rows', type: 'number', min: 1, max: 60, required: true, value: original.rows });
  const columns = field('Seats per row', { name: 'columns', type: 'number', min: 1, max: 60, required: true, value: original.columns });
  const area = h('div', {});
  const update = () => {
    const r = Number(rows.querySelector('input').value);
    const c = Number(columns.querySelector('input').value);
    if (r > 0 && c > 0 && r <= 60 && c <= 60) area.replaceChildren(gridPicker(r, c, blocked));
  };
  rows.addEventListener('input', update);
  columns.addEventListener('input', update);
  update();
  openEditor(hall ? 'Edit exam hall' : 'Add exam hall', 'Select any seat in the grid to mark it blocked.', [
    h('div', { class: 'form-grid' },
      field('Building', { name: 'building', required: true, maxlength: 120, value: original.building }),
      field('Room number', { name: 'room', required: true, maxlength: 48, value: original.room }),
      field('Floor', { name: 'floor', type: 'number', min: -10, max: 100, required: true, value: original.floor }),
      rows, columns),
    h('div', { class: 'checks' }, check('Wheelchair accessible', { name: 'accessible', checked: Boolean(original.accessible) }),
      check('Available for exams', { name: 'active', checked: Boolean(original.active) })),
    h('div', { class: 'panel-inset' }, h('h3', {}, 'Seat grid'), area),
  ], async (form) => {
    const data = entries(form);
    const seats = asCoordinates(blocked).filter(({ row, column }) => row <= Number(data.rows) && column <= Number(data.columns));
    await post(hall ? `/admin/halls/${hall.id}` : '/admin/halls', {
      ...data, accessible: Boolean(data.accessible), active: Boolean(data.active), blocked: seats,
    }, hall ? 'PUT' : 'POST');
    notify(hall ? 'Hall updated.' : 'Hall added.');
  });
}

function hallsView(halls) {
  return [
    header('Exam halls', 'Manage rooms, accessibility, and individual seats.', button('Add hall', () => hallEditor(), 'primary')),
    h('section', { class: 'panel' }, halls.length ?
      table(['Hall', 'Floor', 'Usable seats', 'Accessibility', 'Status', ''],
        halls.map((hall) => [hallName(hall), floor(hall.floor), String(hall.rows * hall.columns - hall.blocked.length),
          hall.accessible ? 'Accessible' : 'Standard', status(hall.active ? 'ACTIVE' : 'INACTIVE'),
          button('Edit hall', () => hallEditor(hall), 'small')]))
      : empty('No exam halls', 'Add a hall to start configuring seat layouts.')),
  ];
}

function staffView(staff, courses) {
  const add = () => openEditor('Add invigilator', 'Courses selected here are excluded from this invigilator’s hall assignments.', [
    h('div', { class: 'form-grid' },
      field('Staff code', { name: 'staffCode', required: true }),
      field('Name', { name: 'name', required: true }),
      field('Department', { name: 'department', required: true }),
      field('Maximum duties', { name: 'maxDuties', type: 'number', min: 1, max: 200, value: 4, required: true })),
    field('Initial password', { name: 'password', type: 'password', minlength: 12, maxlength: 72, required: true, autocomplete: 'new-password' }),
    courses.length ? checks('Own courses', courses.map((course) =>
      check(`${course.code} · ${course.title}`, { name: 'courses', value: course.code }))) : null,
  ], async (form) => {
    await post('/admin/staff', { ...entries(form), courses: new FormData(form).getAll('courses') });
    notify('Invigilator added.');
  });
  const setPassword = (person) => openEditor('Set invigilator password', `Set a sign-in password for ${person.name}.`, [
    field('New password', { name: 'password', type: 'password', minlength: 12, maxlength: 72, required: true, autocomplete: 'new-password' }),
  ], async (form) => {
    await post(`/admin/staff/${encodeURIComponent(person.staff_code)}/password`, entries(form), 'PUT');
    notify('Invigilator password set.');
  });
  return [
    header('Invigilators', 'Manage staff eligibility and duty limits.', button('Add invigilator', add, 'primary')),
    h('section', { class: 'panel' }, staff.length ? table(['Staff code', 'Name', 'Department', 'Maximum duties', 'Account'],
      staff.map((person) => [person.staff_code, person.name, person.department, String(person.max_duties),
        button('Set password', () => setPassword(person), 'small', { 'aria-label': `Set password for ${person.name}` })]))
      : empty('No invigilators', 'Add eligible staff before publishing a seating plan.')),
  ];
}

function hallChecks(halls, selected = new Set()) {
  return checks('Available halls and reserves', halls.filter((hall) => hall.active).map((hall) =>
    check(`${hallName(hall)} · ${hall.rows * hall.columns - hall.blocked.length} usable`,
      { name: 'hallIds', value: hall.id, checked: selected.has(hall.id) })));
}

function examEditor(halls) {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  openEditor('Create exam session', `Enter dates and times in this device’s time zone (${zone}). Select reserve halls for emergency moves.`, [
    scheduleFields(),
    field('Duty reveal (minutes before reporting)', { name: 'revealMinutes', type: 'number', min: 0, max: 120, value: 15, required: true }),
    hallChecks(halls),
  ], async (form) => {
    const formData = new FormData(form);
    const data = entries(form);
    const result = await post('/admin/exams', { ...scheduleInput(data), revealMinutes: data.revealMinutes,
      hallIds: formData.getAll('hallIds') });
    state.exam = result.id;
    state.hall = null;
    notify('Exam session created.');
  }, 'Create session');
}

function rosterEditor(exam) {
  openEditor('Import exam roster', 'Upload a UTF-8 CSV or JSON file. Invalid rows are shown here and the roster stays unchanged.', [
    h('a', { href: '/roster-example.csv', download: 'roster-example.csv', class: 'text-link' }, 'Download CSV template'),
    field('Roster file', { name: 'file', type: 'file', accept: '.csv,.json,text/csv,application/json', required: true }),
  ], async (form) => {
    const file = new FormData(form).get('file');
    const text = await file.text();
    const isCsv = file.name.toLowerCase().endsWith('.csv');
    const result = await (isCsv
      ? api(at(exam.id) + '/roster', { method: 'POST', body: text, type: 'text/csv' })
      : post(at(exam.id) + '/roster', JSON.parse(text)));
    notify(`Imported ${result.enrollments} enrollments, ${result.students} students, and ${result.courses} courses.`);
  }, 'Import roster');
}

function actionEditor(exam, action, dutyRatio = 30) {
  const options = {
    generate: ['Generate seating', 'Keep students from the same course or cohort apart in every neighboring seat, including in front, behind, and diagonally.', 'Generate seating'],
    publish: ['Publish seating', 'Release student seat slips and assign eligible invigilators. Duty halls remain hidden until their release window.', 'Publish seating'],
    complete: ['Complete session', 'Close student lookup and invigilator attendance for this exam. Reports remain available.', 'Complete session'],
    recalculate: ['Recalculate seating', 'Apply the separation rule to all eight neighboring seats. Students with recorded attendance keep their seats. Other assignments and invigilator duties may change.', 'Recalculate seating'],
  };
  const [title, description, label] = options[action];
  const fields = action === 'publish' ? [field('Students per invigilator', { name: 'ratio', type: 'number',
    required: true, min: 1, max: 300, value: dutyRatio })] : [];
  openEditor(title, description, fields, async (form) => {
    const result = await post(at(exam.id) + '/' + action, entries(form));
    const message = action === 'generate' ? `Generated ${result.assigned} seat assignments.`
      : action === 'recalculate' ? `Seating checked. ${result.moved} students moved.` : `Exam ${result.state.toLowerCase()}.`;
    notify(message);
  }, label);
}

function restrictEditor(data, hall, close) {
  const selected = new Set();
  const usable = new Set(data.seats.filter((seat) => seat.hall_id === hall.id).map((seat) => position(seat.row_no, seat.col_no)));
  const ignored = new Set();
  for (let r = 1; r <= hall.rows; r++) {
    for (let c = 1; c <= hall.columns; c++) if (!usable.has(position(r, c))) ignored.add(position(r, c));
  }
  openEditor(close ? 'Close exam hall' : 'Block seats', close
    ? `Close ${hallName(hall)} for this session. Only displaced students will move. If reseating or duty scheduling fails, the hall stays open.`
    : 'Select unavailable seats. Only students seated in those positions will move.',
  close ? [] : [gridPicker(hall.rows, hall.columns, selected, ignored)], async () => {
    const result = await post(at(data.exam.id) + `/restrict/${hall.id}`, close ? { close: true } : { blocked: asCoordinates(selected) });
    notify(`${close ? 'Hall closed.' : 'Seats blocked.'} ${result.moved} students moved.`);
  }, close ? 'Close hall' : 'Block selected seats');
}

function overrideEditor(data, hall) {
  openEditor('Move a student', 'Choose a free seat in this hall. The exam’s adjacency and accessibility rules still apply.', [
    field('Registration number', { name: 'regNo', required: true }),
    h('div', { class: 'form-grid' },
      field('Row', { name: 'row', type: 'number', required: true, min: 1, max: hall.rows }),
      field('Seat', { name: 'column', type: 'number', required: true, min: 1, max: hall.columns })),
  ], async (form) => {
    await post(at(data.exam.id) + '/override', { ...entries(form), hallId: hall.id });
    notify('Seat assignment updated.');
  }, 'Move student');
}

function seatColor(key) {
  let result = 0;
  for (const char of key) result = (Math.imul(31, result) + char.charCodeAt(0)) | 0;
  return 'course-' + ((result >>> 0) % 8);
}

function chartView(data, hall) {
  const people = data.people.filter((person) => person.hall_id === hall.id);
  const seatKeys = new Set(data.seats.filter((seat) => seat.hall_id === hall.id).map((seat) => position(seat.row_no, seat.col_no)));
  const index = new Map(people.map((person) => [position(person.row_no, person.col_no), person]));
  const present = people.filter((person) => person.status === 'PRESENT').length;
  const marked = people.filter((person) => person.status).length;
  const editable = ['ALLOCATED', 'PUBLISHED'].includes(data.exam.state) && !hall.closed;
  const labels = [...new Set(people.map((person) => person.course_code))];
  const duties = data.duties.filter((duty) => duty.hall_id === hall.id);
  return h('section', { class: 'panel chart' },
    h('div', { class: 'panel-heading' }, h('div', {}, h('h2', {}, 'Seating chart'),
      h('p', {}, `${hallName(hall)} · ${floor(hall.floor)}`)), hall.closed ? status('CLOSED') : null),
    h('div', { class: 'hall-tabs', 'aria-label': 'Select an exam hall' }, data.halls.map((room) =>
      button(room.room, () => { state.hall = room.id; refresh(); }, room.id === hall.id ? 'selected' : 'small',
        { 'aria-pressed': String(room.id === hall.id), title: hallName(room) }))),
    h('div', { class: 'chart-body' }, h('div', { class: 'front-label' }, 'Front of hall'),
      seatGrid(hall.rows, hall.columns, (row, column) => {
        const key = position(row, column);
        const person = index.get(key);
        const label = location(hall.room, row, column);
        return h('span', { class: `seat ${person ? seatColor(person.course_code) : seatKeys.has(key) ? '' : 'blocked'}`,
          title: person ? `${label} · ${person.reg_no} · ${person.course_code}` : label,
          'aria-label': person ? `${label}, ${person.reg_no}, ${person.course_code}` : label }, String(column));
      }),
      h('div', { class: 'legend' },
        h('span', {}, h('i', { class: 'seat blocked' }), 'Unavailable'),
        labels.map((course) => h('span', {}, h('i', { class: `seat ${seatColor(course)}` }), course)))),
    editable ? h('div', { class: 'actions chart-actions' }, button('Move student', () => overrideEditor(data, hall), 'small'),
      button('Block seats', () => restrictEditor(data, hall, false), 'small'),
      button('Close hall', () => restrictEditor(data, hall, true), 'danger')) : null,
    h('div', { class: 'panel-heading occupancy' }, h('div', {}, h('h3', {}, 'Hall attendance'),
      h('p', {}, `${present} present · ${marked} marked of ${people.length} seated`,
        duties.length ? ` · ${duties.map((person) => person.name).join(', ')}` : '')),
      h('progress', { value: marked, max: Math.max(people.length, 1), 'aria-label': 'Attendance marked' })),
    people.length ? table(['Registration', 'Student', 'Course', 'Seat', 'Attendance'],
      people.map((person) => [person.reg_no, person.name, person.course_code, `R${person.row_no} / S${person.col_no}`,
        person.status ? status(person.status) : 'Unmarked'])) : null);
}

function examView(overview, data) {
  const { exam, halls, people } = data;
  const hall = halls.find((room) => room.id === state.hall) ?? halls.find((room) => people.some((person) => person.hall_id === room.id)) ?? halls[0];
  const record = overview.exams.find((item) => item.id === exam.id);
  const lead = h('section', { class: 'panel exam-banner' }, h('div', {},
    h('div', { class: 'exam-title' }, h('h2', {}, exam.title), status(exam.state)),
    h('p', {}, `Starts ${date(exam.starts_at)} · Campus time`)),
    h('div', { class: 'actions' },
      exam.state === 'DRAFT' ? button('Import roster', () => rosterEditor(exam)) : null,
      exam.state === 'DRAFT' ? button('Generate seating', () => actionEditor(exam, 'generate'), 'primary') : null,
      exam.state === 'ALLOCATED' ? button('Publish seating', () => actionEditor(exam, 'publish', data.dutyRatio ?? 30), 'primary',
        { disabled: data.separationConflicts > 0 }) : null,
      exam.state === 'PUBLISHED' ? button('Complete session', () => actionEditor(exam, 'complete')) : null));
  const marks = people.filter((person) => person.status).length;
  const canRecalculate = ['ALLOCATED', 'PUBLISHED'].includes(exam.state);
  return [
    lead,
    data.separationConflicts ? h('div', { class: 'seat-notice', role: 'status' },
      h('span', {}, `${data.separationConflicts} neighboring seat ${data.separationConflicts === 1 ? 'pair shares' : 'pairs share'} a course or cohort.`),
      canRecalculate ? button('Recalculate seating', () => actionEditor(exam, 'recalculate')) : null) : null,
    h('div', { class: 'metrics' }, metric('Enrolled students', record?.enrolled ?? 0, `${people.length} seats assigned`),
      metric('Selected halls', halls.filter((room) => !room.closed).length, `${data.seats.length} usable seats`),
      metric('Attendance marked', marks, `${people.filter((person) => person.status === 'PRESENT').length} students present`)),
    exam.state === 'DRAFT' ? h('section', { class: 'panel panel-heading' }, h('div', {}, h('h2', {}, 'Hall selection'),
      h('p', {}, halls.map(hallName).join(' · ') || 'Select at least one hall.')),
    button('Edit halls', () => openEditor('Select exam halls', 'Reserve halls provide alternative seating during an emergency.',
      [hallChecks(overview.halls, new Set(halls.map((room) => room.id)))], async (form) => {
        await post(at(exam.id) + '/halls', { hallIds: new FormData(form).getAll('hallIds') }, 'PUT');
        notify('Hall selection saved.');
      }))) : hall ? chartView(data, hall) : null,
    h('section', { class: 'panel panel-heading', id: 'exam-reports', tabindex: -1, 'aria-label': 'Exam reports' }, h('div', {}, h('h2', {}, 'Reports'),
      h('p', {}, 'Download attendance and audit history for this exam.')),
    h('div', { class: 'actions' }, exam.state !== 'DRAFT' ? link('Seating CSV', '/api' + at(exam.id) + '/seating.csv', 'small') : null,
      link('Attendance CSV', '/api' + at(exam.id) + '/attendance.csv', 'small'),
      link('Audit CSV', `/api/admin/reports/audit.csv?exam=${exam.id}`, 'small'),
      link('Audit PDF', `/api/admin/reports/audit.pdf?exam=${exam.id}`, 'small'))),
  ];
}

export async function renderAdmin() {
  const view = state.tab;
  const overview = await api('/admin/overview');
  if (view === 'halls') return hallsView(overview.halls);
  if (view === 'staff') return staffView(overview.staff, overview.courses);
  const exams = overview.exams;
  const newExam = button('New roster session', () => examEditor(overview.halls), 'secondary',
    { disabled: !overview.halls.some((hall) => hall.active) });
  const title = header('Exam sessions', 'Plan seating, publish assignments, and track attendance.',
    h('div', { class: 'actions' }, newExam, button('Plan exam seating', () => planEditor(overview), 'primary')));
  if (!exams.length) return [title, h('section', { class: 'panel' }, empty('No exam sessions yet',
    'Start a seating plan from course totals or create a roster session for named students.'))];
  const selected = exams.find((exam) => exam.id === state.exam) ?? exams[0];
  const selector = h('label', { class: 'session-selector' }, h('span', {}, 'Exam session'),
    h('select', { onchange: (event) => { state.exam = event.target.value; state.hall = null; refresh(); } },
      exams.map((exam) => h('option', { value: exam.id, selected: exam.id === selected.id }, exam.title))));
  return [title, selector, ...examView(overview, await api(at(selected.id)))];
}
