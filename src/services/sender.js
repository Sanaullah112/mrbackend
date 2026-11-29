import { sendWhatsApp, whatsappConfigured } from './whatsapp.js';
import { sendEmail, emailConfigured } from './email.js';
import { sendSms, smsConfigured } from './sms.js';
import { aiConfigured } from './ai.js';
import { personalize } from '../utils.js';

export const configured = {
  whatsapp: whatsappConfigured, email: emailConfigured, sms: smsConfigured,
  ai: aiConfigured
};

// Returns the provider's message id. Throws an error with .retryable on failure.
export function dispatch({ recipient, campaign, student, attachment }) {
  const args = { to: recipient.to, body: recipient.body, student, campaign, attachment };
  if (campaign.channel === 'whatsapp') return sendWhatsApp(args);
  if (campaign.channel === 'email') return sendEmail({ ...args, subject: personalize(campaign.subject || campaign.title, student) });
  return sendSms(args);
}