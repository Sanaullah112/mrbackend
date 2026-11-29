import { AuditLog } from './models.js';

export function httpErr(status, message, extra = {}) { return Object.assign(new Error(message), { status, ...extra }); }
export const ah = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// 03001234567 -> 923001234567 ; +92 300 1234567 -> 923001234567 ; other countries keep their digits
export function normalizePhone(v) {
  if (!v) return '';
  let d = String(v).replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.startsWith('0')) d = '92' + d.slice(1);
  return d;
}
export function personalize(text, s) {
  const m = { student_name: s.name, guardian_name: s.guardian || '', course: s.course || '', batch: s.batch || '', section: s.section || '' };
  return String(text || '').replace(/\{\{\s*(\w+)\s*\}\}/g, (a, k) => (k in m ? m[k] : a));
}
export async function audit(req, action, meta = {}) {
  try {
    return await AuditLog.create({ actor: req?.user?.id, actorEmail: req?.user?.email, action, meta, ip: req?.ip });
  } catch (e) { console.error('audit failed:', e.message); return null; }
}
export const toBool = v => ['true', '1', 'yes', 'y'].includes(String(v).trim().toLowerCase());
export const paging = q => {
  const limit = Math.min(Math.max(parseInt(q.limit) || 25, 1), 200);
  const page = Math.max(parseInt(q.page) || 1, 1);
  return { limit, page, skip: (page - 1) * limit };
};
export const escRe = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
