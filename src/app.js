import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import path from 'path';
import fs from 'fs';
import { auth } from './middleware/auth.js';
import authRoutes from './routes/auth.js';
import studentRoutes from './routes/students.js';
import uploadRoutes from './routes/uploads.js';
import aiRoutes from './routes/ai.js';
import campaignRoutes from './routes/campaigns.js';
import reportRoutes from './routes/reports.js';
import webhooks, { unsubscribe } from './routes/webhooks.js';

const app = express();
app.set('trust proxy', 1);
app.use(helmet());
const origins = (process.env.CORS_ORIGIN || '').split(',').map(s => s.trim()).filter(Boolean);
app.use(cors({ origin: origins.length ? origins : false }));
app.use(express.json({ limit: '1mb', verify: (req, _res, buf) => { req.rawBody = buf; } }));
app.use('/api', rateLimit({ windowMs: 60_000, max: 300, standardHeaders: true, legacyHeaders: false }));

app.get('/api/health', (_req, res) => res.json({ ok: true }));
app.use('/api/webhooks', webhooks);               // public: provider callbacks (verified by signature/secret)
app.get('/api/public/unsubscribe', unsubscribe);  // public: signed unsubscribe link

app.use('/api/auth', authRoutes);
app.use('/api/students', auth, studentRoutes);
app.use('/api/uploads', auth, uploadRoutes);
app.use('/api/ai', auth, aiRoutes);
app.use('/api/campaigns', auth, campaignRoutes);
app.use('/api', auth, reportRoutes);              // /summary /history /audit /settings

// Optional: serve the built frontend from the same server
const dist = path.resolve(process.env.FRONTEND_DIST || '../frontend/dist');
if (fs.existsSync(path.join(dist, 'index.html'))) {
  app.use(express.static(dist));
  app.get(/^\/(?!api).*/, (_req, res) => res.sendFile(path.join(dist, 'index.html')));
}

app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));
app.use((err, _req, res, _next) => {
  if (err.name === 'ValidationError') return res.status(400).json({ error: Object.values(err.errors).map(e => e.message).join(', ') });
  if (err.name === 'CastError') return res.status(400).json({ error: 'Invalid id' });
  if (err.code === 11000) return res.status(409).json({ error: 'Duplicate value' });
  if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'File is too large' });
  const status = err.status >= 400 && err.status < 600 ? err.status : 500;
  if (status === 500) console.error(err);
  res.status(status).json({ error: status === 500 ? 'Internal server error' : err.message, ...(err.duplicates ? { duplicates: err.duplicates } : {}) });
});
export default app;
