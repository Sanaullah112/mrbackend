import nodemailer from 'nodemailer';
import jwt from 'jsonwebtoken';
import { readFile } from 'node:fs/promises';
import { httpErr } from '../utils.js';

// Provider order: Brevo API, then Resend API (both over HTTPS), then SMTP.
// EMAIL_PROVIDER=brevo|resend|smtp forces one.
function provider() {
  const forced = (process.env.EMAIL_PROVIDER || '').toLowerCase();
  if (forced) return forced;
  if (process.env.BREVO_API_KEY) return 'brevo';
  if (process.env.RESEND_API_KEY) return 'resend';
  return 'smtp';
}
export const emailConfigured = () => {
  if (!process.env.EMAIL_FROM) return false;
  const p = provider();
  return (p === 'brevo' && !!process.env.BREVO_API_KEY) || (p === 'resend' && !!process.env.RESEND_API_KEY) || (p === 'smtp' && !!process.env.SMTP_HOST);
};

let tx;
function transport() {
  if (tx) return tx;
  const port = +(process.env.SMTP_PORT || 465);
  const secure = process.env.SMTP_SECURE ? process.env.SMTP_SECURE === 'true' : port === 465;
  tx = nodemailer.createTransport({
    host: process.env.SMTP_HOST, port, secure,
    auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
    pool: !process.env.VERCEL, maxConnections: 3,
    connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 30000
  });
  return tx;
}

const h = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function parseFrom(from) {
  const m = String(from).match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  return m ? { name: m[1].trim(), email: m[2].trim() } : { name: '', email: String(from).trim() };
}

async function postJson(url, headers, body, label) {
  let res;
  try {
    res = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(20000), headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  } catch (e) {
    throw httpErr(503, `Email: could not reach ${label} (${e.name === 'TimeoutError' ? 'timed out' : e.message})`, { retryable: true });
  }
  const j = await res.json().catch(() => ({}));
  if (!res.ok) {
    const retryable = res.status === 408 || res.status === 429 || res.status >= 500;
    throw httpErr(res.status, `Email (${label}): ${j.message || j.name || res.statusText}`, { retryable });
  }
  return j;
}

async function files(message) {
  return Promise.all((message.attachments || []).map(async a => ({ name: a.filename, type: a.contentType, content: (await readFile(a.path)).toString('base64') })));
}

async function deliver(message) {
  const p = provider();

  if (p === 'brevo') {
    const from = parseFrom(message.from);
    const att = await files(message);
    const j = await postJson('https://api.brevo.com/v3/smtp/email', { 'api-key': process.env.BREVO_API_KEY }, {
      sender: from.name ? { name: from.name, email: from.email } : { email: from.email },
      to: [{ email: message.to }],
      subject: message.subject, textContent: message.text, htmlContent: message.html,
      headers: message.headers,
      ...(att.length ? { attachment: att.map(a => ({ name: a.name, content: a.content })) } : {})
    }, 'Brevo');
    if (!j.messageId) throw httpErr(502, 'Brevo returned no message id', { retryable: true });
    return { messageId: j.messageId };
  }

  if (p === 'resend') {
    const att = await files(message);
    const j = await postJson('https://api.resend.com/emails', { Authorization: `Bearer ${process.env.RESEND_API_KEY}` }, {
      from: message.from, to: [message.to], subject: message.subject, text: message.text, html: message.html,
      headers: message.headers,
      attachments: att.map(a => ({ filename: a.name, content_type: a.type, content: a.content }))
    }, 'Resend');
    if (!j.id) throw httpErr(502, 'Resend returned no message id', { retryable: true });
    return { messageId: j.id };
  }

  return transport().sendMail(message); // SMTP: blocked on Render free services
}

export function unsubscribeUrl(studentId) {
  const t = jwt.sign({ sid: String(studentId), p: 'unsub' }, process.env.JWT_SECRET, { expiresIn: '365d' });
  return `${(process.env.PUBLIC_BASE_URL || '').replace(/\/$/, '')}/api/public/unsubscribe?t=${t}`;
}

export async function sendEmail({ to, subject, body, student, attachment }) {
  const unsub = unsubscribeUrl(student._id);
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.6">${h(body).replace(/\n/g, '<br>')}
  <hr style="border:0;border-top:1px solid #ddd;margin:24px 0"><p style="font-size:12px;color:#777">You are receiving this because you agreed to receive communication from MR SOLVER LEARNING HUB. <a href="${unsub}">Unsubscribe</a></p></div>`;
  try {
    const info = await deliver({
      from: process.env.EMAIL_FROM, to, subject, text: `${body}\n\n---\nUnsubscribe: ${unsub}`, html,
      headers: { 'List-Unsubscribe': `<${unsub}>` },
      attachments: attachment ? [{ filename: attachment.originalName, path: attachment.path, contentType: attachment.mime }] : []
    });
    if (info.rejected?.length) throw httpErr(422, `Email rejected for ${info.rejected.join(', ')}`, { retryable: false });
    return info.messageId;
  } catch (e) {
    if (e.status) throw e;
    if (e.code === 'ENOENT') throw httpErr(422, 'Email: the attachment file is missing on the server', { retryable: false });
    const c = e.responseCode;
    if (!c || ['ECONNECTION', 'ETIMEDOUT', 'ESOCKET'].includes(e.code)) tx = null;
    throw httpErr(c || 0, `Email: ${e.message}`, { retryable: !c || (c >= 400 && c < 500) });
  }
}

export async function sendAdminNotification({ subject, body }) {
  if (!emailConfigured()) throw new Error('Email is not configured');
  const to = process.env.ADMIN_NOTIFICATION_EMAIL;
  if (!to) throw new Error('ADMIN_NOTIFICATION_EMAIL is not set');
  const text = String(body);
  const info = await deliver({
    from: process.env.EMAIL_FROM, to, subject, text,
    html: `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.6">${h(text).replace(/\n/g, '<br>')}</div>`
  });
  if (info.rejected?.length) throw new Error(`Notification email rejected for ${info.rejected.join(', ')}`);
}