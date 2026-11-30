import nodemailer from 'nodemailer';
import jwt from 'jsonwebtoken';
import { readFile } from 'node:fs/promises';
import { httpErr } from '../utils.js';

const useResend = () => !!process.env.RESEND_API_KEY;
export const emailConfigured = () => !!(
  process.env.EMAIL_FROM && (useResend() || process.env.SMTP_HOST)
);

let tx;
function transport() {
  if (tx) return tx;
  const port = +(process.env.SMTP_PORT || 465);
  // 465 = implicit TLS, 587 = STARTTLS. An explicit SMTP_SECURE always wins.
  const secure = process.env.SMTP_SECURE ? process.env.SMTP_SECURE === 'true' : port === 465;
  tx = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure,
    auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
    pool: !process.env.VERCEL, // pooled connections do not survive serverless freezes
    maxConnections: 3,
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 30000
  });
  return tx;
}

const h = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function deliver(message) {
  if (!useResend()) return transport().sendMail(message);

  const attachments = await Promise.all((message.attachments || []).map(async a => ({
    filename: a.filename,
    content_type: a.contentType,
    content: (await readFile(a.path)).toString('base64')
  })));

  let response;
  try {
    response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      signal: AbortSignal.timeout(20000),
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
        attachments
      })
    });
  } catch (e) {
    const why = e.name === 'TimeoutError' ? 'timed out' : e.message;
    throw httpErr(503, `Email: could not reach Resend (${why})`, { retryable: true });
  }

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
    if (e.code === 'ENOENT') throw httpErr(422, 'Email: the attachment file is missing on the server', { retryable: false });
    const c = e.responseCode;
    // Drop the cached SMTP transport on connection errors so the next attempt starts fresh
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
    from: process.env.EMAIL_FROM,
    to,
    subject,
    text,
    html: `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.6">${h(text).replace(/\n/g, '<br>')}</div>`
  });
  if (info.rejected?.length) throw new Error(`Notification email rejected for ${info.rejected.join(', ')}`);
}