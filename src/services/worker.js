import { Campaign, Recipient, Student, Attachment } from '../models.js';
import { dispatch } from './sender.js';

const BATCH = 50;
const delay = ms => new Promise(r => setTimeout(r, ms));
let running = false;

export function startWorker() {
  console.log('Message worker started');
  setInterval(tick, 10_000);
  tick();
}

async function tick() {
  if (running) return;
  running = true;
  try { await promoteScheduled(); await processQueue(); await finalize(); }
  catch (e) { console.error('worker error:', e); }
  finally { running = false; }
}

async function promoteScheduled() {
  const due = await Campaign.find({ status: 'Scheduled', scheduledAt: { $lte: new Date() } });
  for (const c of due) {
    await Campaign.updateOne({ _id: c._id, status: 'Scheduled' }, { status: 'Queued' });
    await Recipient.updateMany({ campaign: c._id, status: 'Scheduled' }, { status: 'Queued', nextAttemptAt: new Date() });
  }
}

async function processQueue() {
  const maxAttempts = +(process.env.MAX_ATTEMPTS || 4);
  const gap = +(process.env.SEND_DELAY_MS || 100);
  const cache = new Map();
  for (let i = 0; i < BATCH; i++) {
    const now = new Date();
    // Atomic claim: a recipient with a provider id is never claimed again (duplicate-send prevention)
    const r = await Recipient.findOneAndUpdate(
      { status: 'Queued', providerMessageId: null, nextAttemptAt: { $lte: now }, $or: [{ lockedAt: null }, { lockedAt: { $lt: new Date(now - 5 * 60_000) } }] },
      { lockedAt: now }, { new: true });
    if (!r) break;

    let c = cache.get(String(r.campaign));
    if (!c) { c = await Campaign.findById(r.campaign); cache.set(String(r.campaign), c); }
    if (!c || c.status !== 'Queued') { await Recipient.updateOne({ _id: r._id }, { status: 'Cancelled', lockedAt: null, error: 'Campaign not active' }); continue; }

    const s = await Student.findById(r.student);
    if (!s || s.status !== 'active' || !s.consent) {
      await Recipient.updateOne({ _id: r._id }, { status: 'Cancelled', lockedAt: null, error: 'Student inactive or consent withdrawn' });
      continue;
    }
    try {
      const att = c.attachment ? await Attachment.findById(c.attachment) : null;
      const id = await dispatch({ recipient: r, campaign: c, student: s, attachment: att });
      await Recipient.updateOne({ _id: r._id }, { status: 'Sent', providerMessageId: id, sentAt: new Date(), lockedAt: null, error: null, $inc: { attempts: 1 } });
    } catch (e) {
      const attempts = r.attempts + 1;
      if (e.retryable && attempts < maxAttempts) {
        await Recipient.updateOne({ _id: r._id }, { attempts, lockedAt: null, error: e.message, nextAttemptAt: new Date(Date.now() + 60_000 * 2 ** attempts) });
      } else {
        await Recipient.updateOne({ _id: r._id }, { status: 'Failed', attempts, lockedAt: null, error: e.message });
      }
    }
    await delay(gap);
  }
}

async function finalize() {
  const open = await Campaign.find({ status: 'Queued' }, '_id');
  for (const c of open) {
    const left = await Recipient.countDocuments({ campaign: c._id, status: 'Queued' });
    if (!left) await Campaign.updateOne({ _id: c._id, status: 'Queued' }, { status: 'Completed' });
  }
}
