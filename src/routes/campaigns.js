import { Router } from 'express';
import { Campaign, Recipient, Student, Attachment, CHANNELS } from '../models.js';
import { configured } from '../services/sender.js';
import { requireRole } from '../middleware/auth.js';
import { ah, httpErr, audit, personalize, paging } from '../utils.js';

const r = Router();

function audienceFilter(a = {}) {
  const q = {};
  if (Array.isArray(a.studentIds) && a.studentIds.length) q._id = { $in: a.studentIds };
  else { if (a.course) q.course = a.course; if (a.batch) q.batch = a.batch; if (a.section) q.section = a.section; }
  return q;
}
const contact = (s, ch) => (ch === 'email' ? s.email : ch === 'sms' ? s.phone : (s.whatsapp || s.phone));

async function buildRecipients(c) {
  await Recipient.deleteMany({ campaign: c._id });
  const f = audienceFilter(c.audience);
  const total = await Student.countDocuments(f);
  const students = await Student.find({ ...f, status: 'active', consent: true });
  const docs = students.map(s => ({ s, to: contact(s, c.channel) })).filter(x => x.to)
    .map(({ s, to }) => ({ campaign: c._id, student: s._id, channel: c.channel, to, body: personalize(c.message, s), status: 'Draft' }));
  if (docs.length) await Recipient.insertMany(docs);
  return { eligible: docs.length, excluded: total - docs.length };
}

function fields(b) {
  const o = {};
  if (typeof b.title !== 'string' || !b.title.trim()) throw httpErr(400, 'Title is required');
  if (typeof b.message !== 'string' || !b.message.trim()) throw httpErr(400, 'Message is required');
  if (!CHANNELS.includes(b.channel)) throw httpErr(400, 'Channel must be whatsapp, email or sms');
  Object.assign(o, { title: b.title.trim(), message: b.message, channel: b.channel, subject: b.subject || undefined, audience: b.audience || {}, attachment: b.attachmentId || undefined, aiAuditId: b.aiAuditId || undefined });
  if (b.channel === 'whatsapp') {
    const submittedName = typeof b.waTemplate?.name === 'string' ? b.waTemplate.name.trim() : '';
    const name = submittedName || process.env.WHATSAPP_TEMPLATE_NAME?.trim();
    if (name) {
      const submittedLanguage = typeof b.waTemplate?.language === 'string' ? b.waTemplate.language.trim() : '';
      const params = Array.isArray(b.waTemplate?.params)
        ? b.waTemplate.params
        : (process.env.WHATSAPP_TEMPLATE_PARAMS || 'student_name,message')
          .split(',')
          .map(param => param.trim())
          .filter(Boolean);
      o.waTemplate = {
        name,
        language: submittedLanguage || process.env.WHATSAPP_TEMPLATE_LANGUAGE?.trim() || 'en',
        params
      };
    }
  }
  return o;
}

async function counts(ids) {
  const a = await Recipient.aggregate([{ $match: { campaign: { $in: ids } } }, { $group: { _id: { c: '$campaign', s: '$status' }, n: { $sum: 1 } } }]);
  const m = {}; for (const x of a) (m[x._id.c] ??= {})[x._id.s] = x.n;
  return m;
}

r.get('/', ah(async (req, res) => {
  const f = {}; if (req.query.status) f.status = req.query.status; if (req.query.channel) f.channel = req.query.channel;
  const { limit, page, skip } = paging(req.query);
  const [items, total] = await Promise.all([Campaign.find(f).sort('-createdAt').skip(skip).limit(limit).lean(), Campaign.countDocuments(f)]);
  const m = await counts(items.map(i => i._id));
  res.json({ items: items.map(i => ({ ...i, counts: m[i._id] || {} })), total, page, pages: Math.ceil(total / limit) });
}));

r.get('/:id', ah(async (req, res) => {
  const c = await Campaign.findById(req.params.id).populate('attachment', 'originalName mime size').lean();
  if (!c) throw httpErr(404, 'Campaign not found');
  res.json({ ...c, counts: (await counts([c._id]))[c._id] || {} });
}));

r.get('/:id/recipients', ah(async (req, res) => {
  const f = { campaign: req.params.id }; if (req.query.status) f.status = req.query.status;
  const { limit, page, skip } = paging(req.query);
  const [items, total] = await Promise.all([Recipient.find(f).populate('student', 'name sid course batch').sort('status').skip(skip).limit(limit), Recipient.countDocuments(f)]);
  res.json({ items, total, page, pages: Math.ceil(total / limit) });
}));

// Create a DRAFT. Nothing is sent until /approve is called by a signed-in admin.
r.post('/', ah(async (req, res) => {
  const o = fields(req.body);
  if (o.attachment && !(await Attachment.exists({ _id: o.attachment }))) throw httpErr(400, 'Attachment not found');
  const c = await Campaign.create({ ...o, createdBy: req.user.id });
  const stats = await buildRecipients(c);
  await audit(req, 'campaign_created', { id: c._id, channel: c.channel, ...stats });
  res.status(201).json({ campaign: c, ...stats });
}));

r.put('/:id', ah(async (req, res) => {
  const c = await Campaign.findById(req.params.id);
  if (!c) throw httpErr(404, 'Campaign not found');
  if (c.status !== 'Draft') throw httpErr(409, 'Only drafts can be edited');
  c.set({ waTemplate: undefined, subject: undefined, attachment: undefined, ...fields(req.body) });
  await c.save();
  const stats = await buildRecipients(c);
  res.json({ campaign: c, ...stats });
}));

r.post('/:id/approve', ah(async (req, res) => {
  const c = await Campaign.findById(req.params.id);
  if (!c) throw httpErr(404, 'Campaign not found');
  if (c.status !== 'Draft') throw httpErr(409, 'Only draft campaigns can be approved (duplicate-send protection)');
  if (!configured[c.channel]()) throw httpErr(400, `${c.channel} is not configured on the server. Add its credentials to .env first.`);
  const n = await Recipient.countDocuments({ campaign: c._id, status: 'Draft' });
  if (!n) throw httpErr(400, 'No eligible recipients (students need active status, consent and a contact for this channel)');
  let when = null;
  if (req.body?.schedule) {
    when = new Date(req.body.schedule);
    if (isNaN(when) || when <= new Date(Date.now() + 30_000)) throw httpErr(400, 'Schedule must be a future date and time');
  }
  c.approvedBy = req.user.id; c.approvedAt = new Date(); c.scheduledAt = when; c.status = when ? 'Scheduled' : 'Queued';
  await c.save();
  await Recipient.updateMany({ campaign: c._id, status: 'Draft' }, { status: when ? 'Scheduled' : 'Queued', nextAttemptAt: when || new Date() });
  await audit(req, 'campaign_approved', { id: c._id, channel: c.channel, recipients: n, schedule: when, aiAuditId: c.aiAuditId });
  res.json({
    campaign: c, recipients: n,
    warning: c.channel === 'whatsapp' && !c.waTemplate?.name
      ? 'No WhatsApp template selected: free-text messages only deliver to students who messaged you in the last 24 hours. Use an approved template for announcements.' : undefined
  });
}));

r.post('/:id/cancel', ah(async (req, res) => {
  const c = await Campaign.findById(req.params.id);
  if (!c) throw httpErr(404, 'Campaign not found');
  if (['Completed', 'Cancelled'].includes(c.status)) throw httpErr(409, `Campaign is already ${c.status.toLowerCase()}`);
  c.status = 'Cancelled'; await c.save();
  const x = await Recipient.updateMany({ campaign: c._id, status: { $in: ['Draft', 'Scheduled', 'Queued'] } }, { status: 'Cancelled', error: 'Cancelled by admin' });
  await audit(req, 'campaign_cancelled', { id: c._id, cancelled: x.modifiedCount });
  res.json({ ok: true, cancelled: x.modifiedCount });
}));

r.post('/:id/retry-failed', ah(async (req, res) => {
  const c = await Campaign.findById(req.params.id);
  if (!c) throw httpErr(404, 'Campaign not found');
  if (c.status === 'Cancelled' || c.status === 'Draft') throw httpErr(409, 'Campaign is not in a sendable state');
  const x = await Recipient.updateMany({ campaign: c._id, status: 'Failed', providerMessageId: null }, { status: 'Queued', attempts: 0, error: null, nextAttemptAt: new Date() });
  if (x.modifiedCount) { c.status = 'Queued'; await c.save(); }
  await audit(req, 'campaign_retry_failed', { id: c._id, count: x.modifiedCount });
  res.json({ requeued: x.modifiedCount });
}));

r.delete('/:id', requireRole('admin'), ah(async (req, res) => {
  const c = await Campaign.findById(req.params.id);
  if (!c) throw httpErr(404, 'Campaign not found');
  if (!['Draft', 'Cancelled'].includes(c.status)) throw httpErr(409, 'Only draft or cancelled campaigns can be deleted. Sent history is kept.');
  await Recipient.deleteMany({ campaign: c._id }); await c.deleteOne();
  await audit(req, 'campaign_deleted', { id: c._id });
  res.json({ ok: true });
}));
export default r;
