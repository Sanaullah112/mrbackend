import fs from 'fs/promises';
import { httpErr } from '../utils.js';

const base = () => `https://graph.facebook.com/${process.env.WHATSAPP_API_VERSION || 'v21.0'}/${process.env.WHATSAPP_PHONE_NUMBER_ID}`;
const authH = () => ({ Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}` });
export const whatsappConfigured = () => !!(process.env.WHATSAPP_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID);

async function call(path, init) {
  let res;
  try { res = await fetch(`${base()}${path}`, init); }
  catch (e) { throw httpErr(0, `WhatsApp network error: ${e.message}`, { retryable: true }); }
  const j = await res.json().catch(() => ({}));
  if (!res.ok) {
    const er = j.error || {};
    throw httpErr(res.status, `WhatsApp: ${er.message || res.statusText} (code ${er.code ?? res.status})`,
      { retryable: res.status === 429 || res.status >= 500 });
  }
  return j;
}

// Uploads the file to WhatsApp once and reuses the media id (ids last 30 days).
async function mediaId(att) {
  const fresh = att.waMediaId && att.waMediaAt && Date.now() - att.waMediaAt < 25 * 864e5;
  if (fresh) return att.waMediaId;
  const buf = await fs.readFile(att.path);
  const fd = new FormData();
  fd.append('messaging_product', 'whatsapp');
  fd.append('type', att.mime);
  fd.append('file', new Blob([buf], { type: att.mime }), att.originalName);
  const j = await call('/media', { method: 'POST', headers: authH(), body: fd });
  att.waMediaId = j.id; att.waMediaAt = new Date();
  await att.save();
  return j.id;
}

const oneLine = s => String(s).replace(/\s*\n+\s*/g, ' ').replace(/ {2,}/g, ' ').trim();

export async function sendWhatsApp({ to, body, student, campaign, attachment }) {
  let payload;
  const isImg = attachment && attachment.mime.startsWith('image/');
  const mediaType = isImg ? 'image' : 'document';
  const t = campaign.waTemplate;
  if (t && t.name) {
    const vals = { student_name: student.name, message: oneLine(body), course: student.course || '', batch: student.batch || '' };
    const components = [];
    if (attachment) {
      const id = await mediaId(attachment);
      const media = isImg ? { id } : { id, filename: attachment.originalName };
      components.push({ type: 'header', parameters: [{ type: mediaType, [mediaType]: media }] });
    }
    if (t.params?.length) components.push({ type: 'body', parameters: t.params.map(k => ({ type: 'text', text: String(vals[k] ?? '') || '-' })) });
    payload = { messaging_product: 'whatsapp', to, type: 'template', template: { name: t.name, language: { code: t.language || 'en' }, components } };
  } else if (attachment) {
    const id = await mediaId(attachment);
    const media = isImg ? { id, caption: body.slice(0, 1024) } : { id, filename: attachment.originalName, caption: body.slice(0, 1024) };
    payload = { messaging_product: 'whatsapp', to, type: mediaType, [mediaType]: media };
  } else {
    payload = { messaging_product: 'whatsapp', to, type: 'text', text: { body, preview_url: false } };
  }
  const j = await call('/messages', { method: 'POST', headers: { ...authH(), 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  const id = j.messages?.[0]?.id;
  if (!id) throw httpErr(502, 'WhatsApp accepted the request but returned no message id', { retryable: false });
  return id;
}
