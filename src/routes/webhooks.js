import { Router } from 'express';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { Recipient, Student } from '../models.js';
import { ah, httpErr, normalizePhone, audit } from '../utils.js';

const r = Router();
const RANK = { Queued: 0, Sent: 1, Delivered: 2, Read: 3 };

// ---- WhatsApp Cloud API ----
r.get('/whatsapp', (req, res) => {
  const ok = req.query['hub.mode'] === 'subscribe' && process.env.WHATSAPP_VERIFY_TOKEN && req.query['hub.verify_token'] === process.env.WHATSAPP_VERIFY_TOKEN;
  ok ? res.status(200).send(req.query['hub.challenge']) : res.sendStatus(403);
});

r.post('/whatsapp', ah(async (req, res) => {
  const secret = process.env.WHATSAPP_APP_SECRET;
  const sig = String(req.headers['x-hub-signature-256'] || '').replace('sha256=', '');
  if (!secret || !req.rawBody) return res.sendStatus(401);
  const exp = crypto.createHmac('sha256', secret).update(req.rawBody).digest('hex');
  if (sig.length !== exp.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(exp))) return res.sendStatus(401);
  res.sendStatus(200); // acknowledge fast, then process

  for (const en of req.body.entry || []) for (const ch of en.changes || []) {
    const v = ch.value || {};
    for (const st of v.statuses || []) {
      const rec = await Recipient.findOne({ providerMessageId: st.id });
      if (!rec) continue;
      const at = st.timestamp ? new Date(+st.timestamp * 1000) : new Date();
      if (st.status === 'delivered' && (RANK[rec.status] ?? 0) < 2) { rec.status = 'Delivered'; rec.deliveredAt = at; }
      else if (st.status === 'read' && (RANK[rec.status] ?? 0) < 3) { rec.status = 'Read'; rec.readAt = at; rec.deliveredAt ||= at; }
      else if (st.status === 'failed' && (RANK[rec.status] ?? 0) < 2) { rec.status = 'Failed'; const e = st.errors?.[0]; rec.error = e ? `WhatsApp: ${e.title || e.message} (code ${e.code})` : 'WhatsApp reported failure'; }
      else continue;
      await rec.save();
    }
    // Opt-out: student replies STOP
    for (const m of v.messages || []) {
      if (m.type === 'text' && /^\s*(stop|unsubscribe|cancel)\s*$/i.test(m.text?.body || '')) {
        const n = normalizePhone(m.from);
        const s = await Student.findOneAndUpdate({ $or: [{ whatsapp: n }, { phone: n }] }, { consent: false, consentSource: 'whatsapp-stop' });
        if (s) await audit(null, 'opt_out_whatsapp', { student: s._id });
      }
    }
  }
}));

// ---- Generic SMS delivery report: POST /api/webhooks/sms?secret=...  body {id, status: delivered|failed, error?} ----
r.post('/sms', ah(async (req, res) => {
  const s = process.env.SMS_WEBHOOK_SECRET;
  if (!s || req.query.secret !== s) throw httpErr(401, 'Unauthorized');
  const { id, status, error } = req.body || {};
  const rec = id && await Recipient.findOne({ providerMessageId: String(id), channel: 'sms' });
  if (rec) {
    if (status === 'delivered' && (RANK[rec.status] ?? 0) < 2) { rec.status = 'Delivered'; rec.deliveredAt = new Date(); }
    else if (status === 'failed' && (RANK[rec.status] ?? 0) < 2) { rec.status = 'Failed'; rec.error = String(error || 'SMS delivery failed').slice(0, 300); }
    await rec.save();
  }
  res.json({ ok: true });
}));

// ---- Email unsubscribe link (public) ----
export const unsubscribe = ah(async (req, res) => {
  let p; try { p = jwt.verify(String(req.query.t), process.env.JWT_SECRET); } catch { return res.status(400).send('This unsubscribe link is invalid or has expired.'); }
  if (p.p !== 'unsub') return res.status(400).send('Invalid link.');
  const s = await Student.findByIdAndUpdate(p.sid, { consent: false, consentSource: 'email-unsubscribe' });
  if (s) await audit(null, 'opt_out_email', { student: s._id });
  res.type('html').send('<meta name="viewport" content="width=device-width"><body style="font-family:Arial;text-align:center;padding:48px"><h2>You have been unsubscribed</h2><p>You will no longer receive announcements from MR SOLVER LEARNING HUB.</p></body>');
});
export default r;
