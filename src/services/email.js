import nodemailer from 'nodemailer';
import jwt from 'jsonwebtoken';
import { readFile } from 'node:fs/promises';
import { httpErr } from '../utils.js';

export const emailConfigured = () => !!(
  process.env.EMAIL_FROM &&
  (process.env.RESEND_API_KEY || process.env.SMTP_HOST)
);
let tx;
const transport = () => tx ??= nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: +(process.env.SMTP_PORT || 465),
  secure: process.env.SMTP_SECURE !== 'false',
  auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
  pool: true, maxConnections: 3,
  connectionTimeout: 30000,
  greetingTimeout: 30000,
  socketTimeout: 60000,
  tls: { rejectUnauthorized: false }
});
const h = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function deliver(message) {
  if (!process.env.RESEND_API_KEY) return transport().sendMail(message);

  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      from: message.from, 
      to: [message.to],
      subject: message.subject,
      text: message.text,
      html: message.html,
      headers: message.headers,
      attachments: await Promise.all((message.attachments || []).map(async attachment => ({
        filename: attachment.filename,
        content_type: attachment.contentType,
        content: (await readFile(attachment.path)).toString('base64')
      })))
    })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
    throw httpErr(response.status, `Email: ${result.message || result.name || response.statusText}`, { retryable });
  }
  if (!result.id) throw httpErr(502, 'Email provider returned no message id', { retryable: true });
  return { messageId: result.id };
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
    const c = e.responseCode;
    // Reset the cached transport on connection errors so the next attempt creates a fresh one
    if (!c || e.code === 'ECONNECTION' || e.code === 'ETIMEDOUT' || e.code === 'ESOCKET') tx = null;
    throw httpErr(c || 0, `Email: ${e.message}`, { retryable: !c || (c >= 400 && c < 500) });
  }
}

export async function sendAdminNotification({ subject, body }) {
  if (!emailConfigured()) throw new Error('SMTP email is not configured');
  const to = process.env.ADMIN_NOTIFICATION_EMAIL || 'armansana999@gmail.com';
  const text = String(body);
  const info = await deliver({
    from: process.env.EMAIL_FROM,
    to,
    subject,
    text,
    html: `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.6">${h(text).replace(/\n/g, '<br>')}</div>`
  });
  if (info.rejected?.length) throw new Error(`Notification email rejected for ${info.rejected.join(', ')}`);
}
