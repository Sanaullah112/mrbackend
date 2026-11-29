import jwt from 'jsonwebtoken';
export function auth(req, res, next) {
  const h = req.headers.authorization || '';
  const t = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!t) return res.status(401).json({ error: 'Authentication required' });
  try {
    const p = jwt.verify(t, process.env.JWT_SECRET);
    req.user = { id: p.sub, email: p.email, role: p.role };
    next();
  } catch { res.status(401).json({ error: 'Invalid or expired token' }); }
}
export const requireRole = (...roles) => (req, res, next) =>
  roles.includes(req.user.role) ? next() : res.status(403).json({ error: 'You do not have permission for this action' });
