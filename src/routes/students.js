import { Router } from 'express';
import multer from 'multer';
import { parse } from 'csv-parse/sync';
import ExcelJS from 'exceljs';
import { Student } from '../models.js';
import { requireRole } from '../middleware/auth.js';
import { ah, httpErr, audit, normalizePhone, toBool, paging, escRe } from '../utils.js';

const r = Router();
const up = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });
const FIELDS = ['sid', 'name', 'guardian', 'phone', 'whatsapp', 'email', 'course', 'batch', 'section', 'admissionDate'];

function clean(b, partial = false) {
  const o = {};
  for (const f of FIELDS) if (b[f] !== undefined && b[f] !== null) o[f] = String(b[f]).trim();
  if (o.phone !== undefined) o.phone = normalizePhone(o.phone);
  if (o.whatsapp !== undefined) o.whatsapp = normalizePhone(o.whatsapp);
  if (o.email && !/^\S+@\S+\.\S+$/.test(o.email)) throw httpErr(400, `Invalid email: ${o.email}`);
  if (o.admissionDate === '') delete o.admissionDate;
  if (o.sid === '') delete o.sid;
  if (b.status !== undefined) {
    const s = String(b.status).toLowerCase();
    if (!['active', 'inactive'].includes(s)) throw httpErr(400, 'Status must be active or inactive');
    o.status = s;
  }
  if (b.consent !== undefined) { o.consent = typeof b.consent === 'boolean' ? b.consent : toBool(b.consent); if (o.consent) { o.consentAt = new Date(); o.consentSource = 'admin'; } }
  if (!partial && !o.name) throw httpErr(400, 'Student name is required');
  if (!partial && !o.phone && !o.whatsapp && !o.email) throw httpErr(400, 'Provide at least a phone, WhatsApp number or email');
  return o;
}
const dupes = async (o, exceptId) => {
  const nums = [o.phone, o.whatsapp].filter(Boolean);
  if (!nums.length) return [];
  const q = { $or: [{ phone: { $in: nums } }, { whatsapp: { $in: nums } }] };
  if (exceptId) q._id = { $ne: exceptId };
  return Student.find(q, 'sid name phone whatsapp course').limit(5);
};

r.get('/', ah(async (req, res) => {
  const { q, course, batch, section, status, consent } = req.query;
  const f = {};
  if (q) { const re = new RegExp(escRe(q), 'i'); f.$or = [{ name: re }, { sid: re }, { phone: new RegExp(escRe(normalizePhone(q) || q)) }, { whatsapp: new RegExp(escRe(normalizePhone(q) || q)) }]; }
  if (course) f.course = course; if (batch) f.batch = batch; if (section) f.section = section;
  if (status) f.status = status; if (consent !== undefined && consent !== '') f.consent = toBool(consent);
  const { limit, page, skip } = paging(req.query);
  const [items, total] = await Promise.all([Student.find(f).sort('name').skip(skip).limit(limit), Student.countDocuments(f)]);
  res.json({ items, total, page, pages: Math.ceil(total / limit) });
}));

r.get('/meta', ah(async (_req, res) => res.json({
  courses: (await Student.distinct('course')).filter(Boolean).sort(),
  batches: (await Student.distinct('batch')).filter(Boolean).sort(),
  sections: (await Student.distinct('section')).filter(Boolean).sort()
})));

r.get('/duplicates', ah(async (_req, res) => {
  const a = await Student.aggregate([
    { $match: { $or: [{ phone: { $nin: ['', null] } }] } },
    { $group: { _id: '$phone', n: { $sum: 1 }, students: { $push: { id: '$_id', name: '$name', sid: '$sid' } } } },
    { $match: { n: { $gt: 1 } } }, { $limit: 500 }]);
  res.json(a);
}));

const CSV_COLS = ['sid', 'name', 'guardian', 'phone', 'whatsapp', 'email', 'course', 'batch', 'section', 'admissionDate', 'consent', 'status'];
r.get('/export', ah(async (req, res) => {
  const list = await Student.find().sort('name').lean();
  const cell = v => { let s = v instanceof Date ? v.toISOString().slice(0, 10) : typeof v === 'boolean' ? (v ? 'yes' : 'no') : String(v ?? ''); if (/^[=+\-@]/.test(s)) s = "'" + s; return `"${s.replace(/"/g, '""')}"`; };
  const csv = [CSV_COLS.join(','), ...list.map(s => CSV_COLS.map(c => cell(s[c])).join(','))].join('\r\n');
  await audit(req, 'students_exported', { count: list.length });
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="students.csv"' }).send('\ufeff' + csv);
}));

const ALIAS = { studentid: 'sid', id: 'sid', sid: 'sid', fullname: 'name', name: 'name', studentname: 'name', guardian: 'guardian', guardianname: 'guardian', fathername: 'guardian', phone: 'phone', phonenumber: 'phone', mobile: 'phone', whatsapp: 'whatsapp', whatsappnumber: 'whatsapp', email: 'email', emailaddress: 'email', course: 'course', coursename: 'course', batch: 'batch', section: 'section', admissiondate: 'admissionDate', admission: 'admissionDate', consent: 'consent', communicationconsent: 'consent', status: 'status', accountstatus: 'status' };
async function readRows(file) {
  const name = file.originalname.toLowerCase();
  if (name.endsWith('.csv')) return parse(file.buffer, { columns: true, skip_empty_lines: true, bom: true, trim: true, relax_column_count: true });
  if (name.endsWith('.xlsx')) {
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(file.buffer);
    const ws = wb.worksheets[0]; if (!ws) return [];
    const val = v => v == null ? '' : v instanceof Date ? v.toISOString().slice(0, 10) : typeof v === 'object' ? String(v.text ?? v.result ?? '') : String(v);
    const rows = []; let head = null;
    ws.eachRow(row => {
      const cells = Array.from({ length: ws.columnCount }, (_, i) => val(row.getCell(i + 1).value));
      if (!head) head = cells; else { const o = {}; head.forEach((h, i) => { o[h] = cells[i]; }); rows.push(o); }
    });
    return rows;
  }
  throw httpErr(400, 'Upload a .csv or .xlsx file');
}

r.post('/import', up.single('file'), ah(async (req, res) => {
  if (!req.file) throw httpErr(400, 'No file uploaded');
  const rows = await readRows(req.file);
  if (rows.length > 20000) throw httpErr(400, 'Too many rows (max 20,000 per import)');
  const existing = new Set();
  (await Student.find({}, 'phone whatsapp').lean()).forEach(s => { if (s.phone) existing.add(s.phone); if (s.whatsapp) existing.add(s.whatsapp); });
  const out = { created: 0, skippedDuplicates: 0, errors: [] }, docs = [];
  rows.forEach((raw, i) => {
    try {
      const m = {}; for (const [k, v] of Object.entries(raw)) { const key = ALIAS[String(k).toLowerCase().replace(/[^a-z0-9]/g, '')]; if (key) m[key] = v; }
      const o = clean(m);
      const nums = [o.phone, o.whatsapp].filter(Boolean);
      if (nums.some(n => existing.has(n))) { out.skippedDuplicates++; return; }
      nums.forEach(n => existing.add(n));
      docs.push(o);
    } catch (e) { out.errors.push({ row: i + 2, error: e.message }); }
  });
  try { const ins = await Student.insertMany(docs, { ordered: false }); out.created = ins.length; }
  catch (e) { out.created = e.insertedDocs?.length ?? 0; (e.writeErrors || []).forEach(w => out.errors.push({ row: '?', error: w.errmsg?.includes('sid') ? 'Duplicate student ID' : w.errmsg })); }
  await audit(req, 'students_imported', out);
  res.json(out);
}));

r.get('/:id', ah(async (req, res) => { const s = await Student.findById(req.params.id); if (!s) throw httpErr(404, 'Student not found'); res.json(s); }));

r.post('/', ah(async (req, res) => {
  const o = clean(req.body);
  const d = await dupes(o);
  if (d.length && !req.body.allowDuplicate) throw httpErr(409, 'A student with this phone number already exists', { duplicates: d });
  const s = await Student.create(o);
  await audit(req, 'student_created', { id: s._id });
  res.status(201).json(s);
}));

r.put('/:id', ah(async (req, res) => {
  const o = clean(req.body, true);
  const d = await dupes(o, req.params.id);
  if (d.length && !req.body.allowDuplicate) throw httpErr(409, 'Another student already uses this phone number', { duplicates: d });
  const s = await Student.findByIdAndUpdate(req.params.id, o, { new: true, runValidators: true });
  if (!s) throw httpErr(404, 'Student not found');
  await audit(req, 'student_updated', { id: s._id });
  res.json(s);
}));

r.delete('/:id', requireRole('admin'), ah(async (req, res) => {
  const s = await Student.findByIdAndDelete(req.params.id);
  if (!s) throw httpErr(404, 'Student not found');
  await audit(req, 'student_deleted', { id: s._id, name: s.name });
  res.json({ ok: true });
}));
export default r;
