import { api, button, check, entries, field, h, notify, openEditor, state } from './app.js';

const grid = (...children) => h('div', { class: 'form-grid' }, children);
const section = (title, ...children) => h('fieldset', { class: 'planner-section' }, h('legend', {}, title), children);
const rowField = (label, key, attributes) => field(label, { ...attributes, data: { planField: key } });

export function scheduleFields() {
  return [
    field('Session title', { name: 'title', required: true, maxlength: 120, placeholder: 'e.g. End-semester exams' }),
    grid(
      field('Starts', { name: 'startsAt', type: 'datetime-local', required: true }),
      field('Ends', { name: 'endsAt', type: 'datetime-local', required: true }),
      field('Reporting time (optional)', { name: 'reportingAt', type: 'datetime-local' }),
    ),
  ];
}

export function scheduleInput(values) {
  const result = { title: values.title };
  for (const key of ['startsAt', 'endsAt', 'reportingAt']) {
    if (values[key]) result[key] = new Date(values[key]).toISOString();
  }
  return result;
}

function dynamicRows(singular, addLabel, fields, initial, removableLast) {
  const rows = h('div', { class: 'planner-rows' });
  let sequence = 0;
  const add = () => {
    const remove = button('Remove', () => {
      row.remove();
      toggleRemove();
      addRow.focus();
    }, 'small', { 'aria-label': `Remove ${singular.toLowerCase()} ${sequence + 1}` });
    const row = h('fieldset', { class: 'planner-row' }, h('legend', {}, `${singular} ${++sequence}`),
      grid(...fields()), h('div', { class: 'actions' }, remove));
    rows.append(row);
    toggleRemove();
    row.querySelector('input').focus();
  };
  const addRow = button(addLabel, add, 'small');
  function toggleRemove() {
    for (const control of rows.querySelectorAll('button')) control.disabled = !removableLast && rows.children.length === 1;
  }
  if (initial) add();
  return { nodes: [rows, addRow],
    read: () => [...rows.children].map((row) => Object.fromEntries([...row.querySelectorAll('input')]
      .map((input) => [input.dataset.planField, input.value]))) };
}

export function planEditor(overview) {
  const active = overview.halls.filter((hall) => hall.active);
  const newCount = field('Number of new halls', { name: 'newHallCount', type: 'number', min: 0, max: 100, required: true, value: active.length ? 0 : 1 });
  const newFields = h('div', { class: 'planner-fields' }, grid(
    field('Building', { name: 'building', required: true, maxlength: 120, value: 'Main Building' }),
    field('Room name prefix', { name: 'prefix', required: true, maxlength: 40, value: 'Hall' }),
    field('Rows per hall', { name: 'rows', type: 'number', min: 1, max: 60, required: true, value: 6 }),
    field('Seats per row', { name: 'columns', type: 'number', min: 1, max: 60, required: true, value: 8 }),
    field('Floor', { name: 'floor', type: 'number', min: -10, max: 100, required: true, value: 0 }),
  ), check('Wheelchair accessible', { name: 'hallAccessible' }));
  function showNewFields() {
    newFields.hidden = Number(newCount.querySelector('input').value) < 1;
    for (const input of newFields.querySelectorAll('input')) input.disabled = newFields.hidden;
  }
  newCount.addEventListener('input', showNewFields);
  showNewFields();

  const courses = dynamicRows('Course', 'Add course', () => [
    rowField('Course code', 'code', { required: true, maxlength: 48 }),
    rowField('Course title (optional)', 'title', { maxlength: 120 }),
    rowField('Students', 'students', { type: 'number', min: 1, max: 20000, required: true }),
    rowField('Accessible places', 'accessible', { type: 'number', min: 0, max: 20000, value: 0, required: true }),
  ], true, false);
  const staff = dynamicRows('Invigilator', 'Add invigilator', () => [
    rowField('Staff code', 'staffCode', { required: true, maxlength: 48 }),
    rowField('Full name', 'name', { required: true, maxlength: 120 }),
    rowField('Department (optional)', 'department', { maxlength: 120 }),
    rowField('Courses taught (optional)', 'courses', { placeholder: 'CS101, MA102' }),
  ], !overview.staff.length, true);

  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const requestId = globalThis.crypto?.randomUUID?.();
  openEditor('Plan exam seating', `Enter exam times in this device’s time zone (${zone}). You can review the seating before publishing.`, [
    h('div', { class: 'planning-form' },
      section('Exam session', scheduleFields()),
      section('Exam halls',
        active.length ? h('div', { class: 'checks' }, active.map((hall) => check(
          `${hall.building} · ${hall.room} · ${hall.rows * hall.columns - hall.blocked.length} usable seats`,
          { name: 'hallIds', value: hall.id }))) : null,
        newCount, newFields),
      section('Courses', h('p', { class: 'muted' }, 'The planner keeps students from the same course or cohort apart on all eight sides. Course totals generate candidate IDs. Use a roster import for individual student access.'), courses.nodes),
      section('Invigilators',
        overview.staff.length ? h('div', { class: 'checks' }, overview.staff.map((person) =>
          check(`${person.staff_code} · ${person.name}`, { name: 'staffCodes', value: person.staff_code }))) : null,
        staff.nodes, field('Students per invigilator', { name: 'ratio', type: 'number', min: 1, max: 300, value: 30, required: true }),
        h('p', { class: 'muted' }, 'Set sign-in passwords for new staff in the Invigilators workspace.')),
    ),
  ], async (form) => {
    const fields = entries(form);
    const formData = new FormData(form);
    const result = await api('/admin/plans', { method: 'POST', body: {
      ...scheduleInput(fields), requestId, hallIds: formData.getAll('hallIds'),
      hallTemplate: { count: fields.newHallCount, building: fields.building, prefix: fields.prefix,
        rows: fields.rows, columns: fields.columns, floor: fields.floor, accessible: Boolean(fields.hallAccessible) },
      courses: courses.read(), staffCodes: formData.getAll('staffCodes'), ratio: fields.ratio,
      newStaff: staff.read().map((person) => ({ ...person, courses: person.courses.split(/[,\s]+/).filter(Boolean) })),
    } });
    state.exam = result.id;
    state.hall = null;
    notify(result.reused ? 'Plan already created. Review it before publishing.' : `Planned ${result.assigned} seats and ${result.duties} invigilator duties.`);
  }, 'Generate plan');
}
