import { Router } from 'express';
import multer from 'multer';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs/promises';
import { Attachment } from '../models.js';
import { ah, httpErr, audit } from '../utils.js';

const r = Router();
const DIR = path.resolve(process.env.UPLOAD_DIR || './uploads');
await fs.mkdir(DIR, { recursive: true });

const TYPES = {
  '.jpg': { mime: 'image/jpeg', magic: [0xff, 0xd8, 0xff] },
  '.jpeg': { mime: 'image/jpeg', magic: [0xff, 0xd8, 0xff] },
  '.png': { mime: 'image/png', magic: [0x89, 0x50, 0x4e, 0x47] },
  '.pdf': { mime: 'application/pdf', magic: [0x25, 0x50, 0x44, 0x46] },
  '.docx': { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', magic: [0x50, 0x4b, 0x03, 0x04] }
};
const up = multer({
  storage: multer.diskStorage({
    destination: DIR,
    filename: (_q, f, cb) => cb(null, crypto.randomBytes(16).toString('hex') + path.extname(f.originalname).toLowerCase())
  }),
  limits: { fileSize: (+process.env.MAX_UPLOAD_MB || 15) * 1024 * 1024, files: 1 },
  fileFilter: (_q, f, cb) => TYPES[path.extname(f.originalname).toLowerCase()] ? cb(null, true) : cb(httpErr(400, 'Allowed files: JPG, PNG, PDF, DOCX'))
});

r.post('/', up.single('file'), ah(async (req, res) => {
  if (!req.file) throw httpErr(400, 'No file uploaded');
  const t = TYPES[path.extname(req.file.originalname).toLowerCase()];
  const fh = await fs.open(req.file.path, 'r'); const head = Buffer.alloc(4); await fh.read(head, 0, 4, 0); await fh.close();
  if (!t.magic.every((b, i) => head[i] === b)) { await fs.unlink(req.file.path); throw httpErr(400, 'File content does not match its extension'); }
  const a = await Attachment.create({ originalName: path.basename(req.file.originalname).slice(0, 120), storedName: req.file.filename, path: req.file.path, mime: t.mime, size: req.file.size, uploadedBy: req.user.id });
  await audit(req, 'file_uploaded', { id: a._id, name: a.originalName });
  res.status(201).json({ id: a._id, name: a.originalName, mime: a.mime, size: a.size });
}));

// Authenticated preview/download of the original file
r.get('/:id/file', ah(async (req, res) => {
  const a = await Attachment.findById(req.params.id);
  if (!a) throw httpErr(404, 'File not found');
  res.set({ 'Content-Type': a.mime, 'Content-Disposition': `inline; filename="${encodeURIComponent(a.originalName)}"`, 'X-Content-Type-Options': 'nosniff' });
  res.sendFile(a.path);
}));
export default r;
