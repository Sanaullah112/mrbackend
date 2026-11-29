import { Router } from 'express';
import { Student, Campaign, Recipient, AuditLog, Setting } from '../models.js';
import { configured } from '../services/sender.js';
import { requireRole } from '../middleware/auth.js';
import { ah, paging, escRe, audit } from '../utils.js';

const r = Router();

r.get('/summary', ah(async (_req, res) => {
  const [total, active, consented, byStatus, byChannel, camp, recentCampaigns, recentActivity] = await Promise.all([
    Student.countDocuments(), Student.countDocuments({ status: 'active' }), Student.countDocuments({ consent: true }),
    Recipient.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
    Recipient.aggregate([{ $match: { status: { $in: ['Sent', 'Delivered', 'Read', 'Failed'] } } }, { $group: { _id: { c: '$channel', s: '$status' }, n: { $sum: 1 } } }]),
    Campaign.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
    Campaign.find().sort('-createdAt').limit(5).lean(),
    Recipient.find({ status: { $in: ['Sent', 'Delivered', 'Read', 'Failed'] } }).sort('-updatedAt').limit(10).populate('student', 'name').populate('campaign', 'title').lean()
  ]);
  const m = o => Object.fromEntries(o.map(x => [x._id, x.n]));
  res.json({ students: { total, active, inactive: total - active, consented }, messages: m(byStatus), byChannel, campaigns: m(camp), recentCampaigns, recentActivity });
}));

// Searchable message history (one row per recipient)
r.get('/history', ah(async (req, res) => {
  const { campaign, channel, status, student, course, from, to, q } = req.query;
  const f = {};
  if (campaign) f.campaign = campaign; if (channel) f.channel = channel; if (status) f.status = status; if (student) f.student = student;
  if (from || to) { f.createdAt = {}; if (from) f.createdAt.$gte = new Date(from); if (to) f.createdAt.$lte = new Date(to); }
  if (course) f.student = { $in: await Student.find({ course }).distinct('_id') };
  if (q) f.$or = [{ to: new RegExp(escRe(q), 'i') }, { providerMessageId: q }, { student: { $in: await Student.find({ name: new RegExp(escRe(q), 'i') }).distinct('_id') } }];
  const { limit, page, skip } = paging(req.query);
  const [items, total] = await Promise.all([
    Recipient.find(f).sort('-createdAt').skip(skip).limit(limit).populate('student', 'name sid course').populate('campaign', 'title').lean(),
    Recipient.countDocuments(f)]);
  res.json({ items, total, page, pages: Math.ceil(total / limit) });
}));

r.get('/audit', requireRole('admin'), ah(async (req, res) => {
  const f = {}; if (req.query.action) f.action = req.query.action;
  const { limit, page, skip } = paging(req.query);
  res.json({ items: await AuditLog.find(f).sort('-createdAt').skip(skip).limit(limit).lean(), page });
}));

// Settings: only booleans about integrations. Secrets never leave the server.
r.get('/settings', ah(async (_req, res) => {
  const s = await Setting.findOne({ key: 'institute' });
  res.json({ institute: s?.value || { name: 'MR SOLVER LEARNING HUB & SOFTWARE HOUSE', contact: '' }, integrations: Object.fromEntries(Object.entries(configured).map(([k, f]) => [k, f()])) });
}));
r.put('/settings', requireRole('admin'), ah(async (req, res) => {
  const v = { name: String(req.body.name || '').slice(0, 120), contact: String(req.body.contact || '').slice(0, 300) };
  await Setting.findOneAndUpdate({ key: 'institute' }, { value: v }, { upsert: true });
  await audit(req, 'settings_updated', v);
  res.json(v);
}));
export default r;
