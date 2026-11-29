import mongoose from 'mongoose';
const { Schema, model } = mongoose;
const T = { timestamps: true };

export const Admin = model('Admin', new Schema({
  name: { type: String, required: true, trim: true },
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  passwordHash: { type: String, required: true },
  role: { type: String, enum: ['admin', 'staff'], default: 'staff' },
  active: { type: Boolean, default: true }
}, T));

const studentSchema = new Schema({
  sid: { type: String, trim: true },
  name: { type: String, required: true, trim: true },
  guardian: { type: String, trim: true },
  phone: { type: String, index: true },
  whatsapp: { type: String, index: true },
  email: { type: String, lowercase: true, trim: true },
  course: { type: String, trim: true },
  batch: { type: String, trim: true },
  section: { type: String, trim: true },
  admissionDate: Date,
  consent: { type: Boolean, default: false },
  consentAt: Date,
  consentSource: String,
  status: { type: String, enum: ['active', 'inactive'], default: 'active' }
}, T);
studentSchema.index({ sid: 1 }, { unique: true, partialFilterExpression: { sid: { $type: 'string' } } });
studentSchema.index({ course: 1, batch: 1, section: 1 });
studentSchema.index({ name: 1 });
export const Student = model('Student', studentSchema);

export const Attachment = model('Attachment', new Schema({
  originalName: String, storedName: String, path: String, mime: String, size: Number,
  waMediaId: String, waMediaAt: Date,
  uploadedBy: { type: Schema.Types.ObjectId, ref: 'Admin' }
}, T));

export const CHANNELS = ['whatsapp', 'email', 'sms'];
export const Campaign = model('Campaign', new Schema({
  title: { type: String, required: true, trim: true },
  subject: String,
  message: { type: String, required: true },
  channel: { type: String, enum: CHANNELS, required: true },
  audience: { type: Schema.Types.Mixed, default: {} },
  attachment: { type: Schema.Types.ObjectId, ref: 'Attachment' },
  waTemplate: { name: String, language: { type: String, default: 'en' }, params: { type: [String], default: ['student_name', 'message'] } },
  status: { type: String, enum: ['Draft', 'Scheduled', 'Queued', 'Completed', 'Cancelled'], default: 'Draft', index: true },
  scheduledAt: Date,
  aiAuditId: { type: Schema.Types.ObjectId, ref: 'AuditLog' },
  createdBy: { type: Schema.Types.ObjectId, ref: 'Admin' },
  approvedBy: { type: Schema.Types.ObjectId, ref: 'Admin' },
  approvedAt: Date
}, T));

export const RECIPIENT_STATUS = ['Draft', 'Scheduled', 'Queued', 'Sent', 'Delivered', 'Read', 'Failed', 'Cancelled'];
const recipientSchema = new Schema({
  campaign: { type: Schema.Types.ObjectId, ref: 'Campaign', required: true },
  student: { type: Schema.Types.ObjectId, ref: 'Student', required: true },
  channel: { type: String, enum: CHANNELS, required: true },
  to: String,
  body: String,
  status: { type: String, enum: RECIPIENT_STATUS, default: 'Draft' },
  providerMessageId: { type: String, default: null },
  error: String,
  attempts: { type: Number, default: 0 },
  nextAttemptAt: Date,
  lockedAt: { type: Date, default: null },
  sentAt: Date, deliveredAt: Date, readAt: Date
}, T);
recipientSchema.index({ campaign: 1, student: 1 }, { unique: true });
recipientSchema.index({ providerMessageId: 1 });
recipientSchema.index({ status: 1, nextAttemptAt: 1 });
recipientSchema.index({ createdAt: -1 });
export const Recipient = model('Recipient', recipientSchema);

const auditSchema = new Schema({
  actor: { type: Schema.Types.ObjectId, ref: 'Admin' }, actorEmail: String,
  action: { type: String, index: true }, meta: Schema.Types.Mixed, ip: String
}, T);
auditSchema.index({ createdAt: -1 });
export const AuditLog = model('AuditLog', auditSchema);

export const Setting = model('Setting', new Schema({ key: { type: String, unique: true }, value: Schema.Types.Mixed }, T));
