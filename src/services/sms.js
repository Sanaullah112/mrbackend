import crypto from 'crypto';
import { httpErr } from '../utils.js';

export const smsConfigured = () => (process.env.SMS_PROVIDER === 'twilio'
  ? !!(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM)
  : !!process.env.SMS_HTTP_URL);

const dig = (o, p) => p.split('.').reduce((a, k) => (a == null ? a : a[k]), o);

async function req(url, init) {
  let res;
  try { res = await fetch(url, init); } catch (e) { throw httpErr(0, `SMS network error: ${e.message}`, { retryable: true }); }
  const text = await res.text();
  return { res, text };
}

export async function sendSms({ to, body }) {
  if (process.env.SMS_PROVIDER === 'twilio') {
    const { TWILIO_ACCOUNT_SID: sid, TWILIO_AUTH_TOKEN: tok, TWILIO_FROM: from } = process.env;
    const { res, text } = await req(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: 'POST',
      headers: { Authorization: 'Basic ' + Buffer.from(`${sid}:${tok}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ To: '+' + to, From: from, Body: body })
    });
    const j = JSON.parse(text || '{}');
    if (!res.ok) throw httpErr(res.status, `SMS (Twilio): ${j.message || res.statusText}`, { retryable: res.status === 429 || res.status >= 500 });
    return j.sid;
  }
  const ct = process.env.SMS_HTTP_CONTENT_TYPE || 'application/json';
  const isJson = ct.includes('json');
  const vals = { to, message: body, sender: process.env.SMS_HTTP_SENDER || '', key: process.env.SMS_HTTP_KEY || '' };
  const enc = v => (isJson ? JSON.stringify(v).slice(1, -1) : encodeURIComponent(v));
  const tpl = process.env.SMS_HTTP_BODY || '{"to":"{{to}}","message":"{{message}}","sender":"{{sender}}","key":"{{key}}"}';
  const payload = tpl.replace(/\{\{(\w+)\}\}/g, (_, k) => enc(vals[k] ?? ''));
  const headers = { 'Content-Type': ct };
  const ah = process.env.SMS_HTTP_AUTH_HEADER;
  if (ah?.includes(':')) { const i = ah.indexOf(':'); headers[ah.slice(0, i).trim()] = ah.slice(i + 1).trim(); }
  const method = (process.env.SMS_HTTP_METHOD || 'POST').toUpperCase();
  const url = method === 'GET' ? `${process.env.SMS_HTTP_URL}${process.env.SMS_HTTP_URL.includes('?') ? '&' : '?'}${payload}` : process.env.SMS_HTTP_URL;
  const { res, text } = await req(url, { method, headers, body: method === 'GET' ? undefined : payload });
  if (!res.ok) throw httpErr(res.status, `SMS gateway ${res.status}: ${text.slice(0, 200)}`, { retryable: res.status === 429 || res.status >= 500 });
  if (process.env.SMS_HTTP_OK_REGEX && !new RegExp(process.env.SMS_HTTP_OK_REGEX, 'i').test(text))
    throw httpErr(422, `SMS gateway rejected: ${text.slice(0, 200)}`, { retryable: false });
  let id; try { id = process.env.SMS_HTTP_ID_PATH ? dig(JSON.parse(text), process.env.SMS_HTTP_ID_PATH) : null; } catch { id = null; }
  return id ? String(id) : `local:${crypto.randomUUID()}`; // gateway gave no id; local reference only
}
