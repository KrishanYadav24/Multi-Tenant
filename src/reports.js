import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import { createHmac } from 'node:crypto';

export function pdf(build) {
  return new Promise((resolve, reject) => {
    const document = new PDFDocument({ margin: 48, size: 'A4' });
    const chunks = [];
    document.on('data', (chunk) => chunks.push(chunk));
    document.on('end', () => resolve(Buffer.concat(chunks)));
    document.on('error', reject);
    try {
      build(document);
    } catch (error) {
      reject(error);
    } finally {
      document.end();
    }
  });
}

export function csv(rows) {
  return rows.map((row) => row.map((value) => {
    const text = String(value ?? '');
    const safe = /^[\s\uFEFF]*[=+\-@]|^[\t\r\n]/.test(text) ? "'" + text : text;
    return '"' + safe.replaceAll('"', '""') + '"';
  }).join(',')).join('\r\n') + '\r\n';
}

export function examDate(value, zone) {
  return new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: zone }).format(Number(value));
}

export async function seatSlip(data, user) {
  const { seat, exam } = data;
  const qr = await QRCode.toBuffer(data.ticket);
  return pdf((doc) => {
    doc.fontSize(11).fillColor('#166658').text(user.campus.toUpperCase());
    doc.moveDown().fontSize(28).fillColor('#132c24').text('Exam seat slip');
    doc.moveDown(0.5).fontSize(15).text(exam.title);
    doc.moveDown().fontSize(11).text(`${seat.name}  /  ${data.registration}`);
    doc.text(`Reporting: ${examDate(exam.reporting_at, user.timezone)} (${user.timezone})`);
    doc.moveDown().fontSize(20).text(`Hall ${seat.room}`);
    doc.fontSize(11).text(`${seat.building}, floor ${seat.floor}, row ${seat.row_no}, seat ${seat.col_no}`);
    doc.moveDown().image(qr, { width: 120 });
    doc.moveDown().text('Present this code and your university ID to the invigilator.');
  });
}

export async function auditRows(tx, user, id) {
  return tx.all(`SELECT id, exam_id, actor, event, detail, occurred_at FROM audit WHERE tenant_id = ?
    ${id ? 'AND exam_id = ?' : ''} ORDER BY occurred_at, id`, ...[user.tenant, ...(id ? [id] : [])]);
}

export function auditReport(rows, user) {
  return pdf((doc) => {
    doc.fontSize(22).text('Exam operations audit');
    doc.fontSize(11).text(user.campus);
    for (const row of rows) {
      const details = JSON.parse(row.detail);
      const seats = details.seats;
      if (seats) details.seats = `${seats.length} seat records in CSV export`;
      doc.moveDown().fontSize(11).text(`${examDate(row.occurred_at, user.timezone)}   ${row.event}`);
      doc.fontSize(9).text(`${row.actor}  |  ${row.exam_id ?? 'Campus'}  |  ${JSON.stringify(details)}`);
    }
  });
}

export function attendanceReport(data, user) {
  const rooms = new Map(data.halls.map((hall) => [hall.id, hall]));
  const rows = data.people.map((person) => {
    const hall = rooms.get(person.hall_id);
    return [person.reg_no, person.name, person.course_code, hall.building, hall.room, person.row_no, person.col_no,
      person.status ?? 'UNMARKED', person.barcode, person.marked_at ? new Date(Number(person.marked_at)).toISOString() : '',
      person.staff_code];
  });
  const content = csv([['Registration', 'Name', 'Course', 'Building', 'Hall', 'Row', 'Seat', 'Status', 'Booklet', 'Marked UTC', 'Verified by'], ...rows]);
  const key = process.env.REPORT_SIGNING_KEY;
  const signature = key ? createHmac('sha256', key).update(content).digest('hex') : undefined;
  return { content, signature };
}

export function seatingReport({ halls, people, duties }) {
  const rooms = new Map(halls.map((hall) => [hall.id, hall]));
  const staff = Map.groupBy(duties, (person) => person.hall_id);
  return csv([
    ['Candidate ID', 'Candidate', 'Course', 'Building', 'Hall', 'Floor', 'Row', 'Seat', 'Invigilators'],
    ...people.map((person) => {
      const hall = rooms.get(person.hall_id);
      const invigilators = (staff.get(hall.id) ?? []).map(({ staff_code, name }) => `${staff_code} ${name}`).join(', ');
      return [person.reg_no, person.name, person.course_code, hall.building, hall.room, hall.floor,
        person.row_no, person.col_no, invigilators];
    }),
  ]);
}
