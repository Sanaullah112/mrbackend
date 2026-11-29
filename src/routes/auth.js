import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import rateLimit from 'express-rate-limit';
import { Admin } from '../models.js';
import { auth, requireRole } from '../middleware/auth.js';
import { ah, httpErr, audit } from '../utils.js';
import { sendAdminNotification } from '../services/email.js';

const r = Router();
const limiter = rateLimit({ windowMs: 15 * 60_000, max: 10, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many login attempts. Try again in 15 minutes.' } });
const pub = a => ({ id: a._id, name: a.name, email: a.email, role: a.role });
const strong = p => typeof p === 'string' && p.length >= 10;
const notifyAdmin = async (subject, body) => {
  try { await sendAdminNotification({ subject, body }); }
  catch (e) { console.error('Admin notification email failed:', e.message); }
};

r.post('/login', limiter, ah(async (req, res) => {
  const { email, password } = req.body || {};
  if (typeof email !== 'string' || typeof password !== 'string') throw httpErr(400, 'Email and password are required');
  const a = await Admin.findOne({ email: email.toLowerCase().trim() });
  const ok = a && a.active && await bcrypt.compare(password, a.passwordHash);
  if (!ok) { await audit({ ip: req.ip }, 'login_failed', { email }); throw httpErr(401, 'Invalid email or password'); }
  const token = jwt.sign({ email: a.email, role: a.role }, process.env.JWT_SECRET, { subject: String(a._id), expiresIn: '8h' });
  await audit({ user: { id: a._id, email: a.email }, ip: req.ip }, 'login');
  res.json({ token, user: pub(a) });
}));

r.get('/me', auth, ah(async (req, res) => {
  const a = await Admin.findById(req.user.id);
  if (!a || !a.active) throw httpErr(401, 'Account disabled');
  res.json({ user: pub(a) });
}));

r.post('/password', auth, ah(async (req, res) => {
  const { current, next } = req.body || {};
  if (!strong(next)) throw httpErr(400, 'New password must be at least 10 characters');
  const a = await Admin.findById(req.user.id);
  if (!a || !a.active) throw httpErr(401, 'Account disabled');
  if (!(await bcrypt.compare(String(current), a.passwordHash))) throw httpErr(401, 'Current password is incorrect');
  a.passwordHash = await bcrypt.hash(next, 12); await a.save();
  await audit(req, 'password_changed');
  await notifyAdmin('Admin account password changed', `An account password was changed.\nAccount: ${a.email}\nChanged by: ${req.user.email}\n\nFor security, no password was included in this notification.`);
  res.json({ ok: true });
}));

r.post('/email', auth, ah(async (req, res) => {
  const { current, email } = req.body || {};
  const nextEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (!/^\S+@\S+\.\S+$/.test(nextEmail)) throw httpErr(400, 'A valid email is required');
  const a = await Admin.findById(req.user.id);
  if (!a || !a.active) throw httpErr(401, 'Account disabled');
  if (!(await bcrypt.compare(String(current), a.passwordHash))) throw httpErr(401, 'Current password is incorrect');
  if (await Admin.exists({ email: nextEmail, _id: { $ne: a._id } })) throw httpErr(409, 'A user with this email already exists');
  const previousEmail = a.email;
  a.email = nextEmail;
  await a.save();
  await audit(req, 'email_changed', { previousEmail, email: nextEmail });
  const token = jwt.sign({ email: a.email, role: a.role }, process.env.JWT_SECRET, { subject: String(a._id), expiresIn: '8h' });
  await notifyAdmin('Admin account email changed', `An account email address was changed.\nPrevious email: ${previousEmail}\nNew email: ${a.email}\nChanged by: ${req.user.email}`);
  res.json({ token, user: pub(a) });
}));

r.get('/users', auth, requireRole('admin'), ah(async (_req, res) => res.json((await Admin.find().sort('name')).map(pub))));
r.post('/users', auth, requireRole('admin'), ah(async (req, res) => {
  const { name, email, password, role = 'staff' } = req.body || {};
  if (!name || !/^\S+@\S+\.\S+$/.test(email || '') || !strong(password) || !['admin', 'staff'].includes(role)) throw httpErr(400, 'Name, valid email, role and a 10+ character password are required');
  if (await Admin.exists({ email: email.toLowerCase() })) throw httpErr(409, 'A user with this email already exists');
  const a = await Admin.create({ name, email, role, passwordHash: await bcrypt.hash(password, 12) });
  await audit(req, 'user_created', { email, role });
  await notifyAdmin('New admin system account created', `A new account was created.\nName: ${a.name}\nEmail: ${a.email}\nRole: ${a.role}\nCreated by: ${req.user.email}\n\nFor security, no password was included in this notification.`);
  res.status(201).json(pub(a));
}));
r.patch('/users/:id', auth, requireRole('admin'), ah(async (req, res) => {
  if (req.params.id === req.user.id) throw httpErr(400, 'You cannot change your own role or status here');
  const upd = {};
  if (typeof req.body.active === 'boolean') upd.active = req.body.active;
  if (['admin', 'staff'].includes(req.body.role)) upd.role = req.body.role;
  const a = await Admin.findByIdAndUpdate(req.params.id, upd, { new: true });
  if (!a) throw httpErr(404, 'User not found');
  await audit(req, 'user_updated', { id: a._id, ...upd });
  res.json(pub(a));
}));
export default r;
