# MR SOLVER Student Communication Agent: Backend (Express + MongoDB)

WhatsApp (official Cloud API), Email (SMTP) and SMS (Twilio or any HTTP gateway), with consent enforcement,
scheduling, retries, duplicate-send prevention, webhook delivery tracking and audit logs.

## 1. Run locally
```bash
cp .env.example .env      # fill in MONGO_URI, JWT_SECRET (32+ chars), ADMIN_EMAIL, ADMIN_PASSWORD
npm install
npm start                 # API on http://localhost:5000, first admin is created automatically
```
Health check: `GET /api/health`. Login: `POST /api/auth/login {email,password}` returns a JWT; send it as `Authorization: Bearer <token>`.

## 2. Provider setup (nothing sends until configured; unconfigured channels are refused at approval time)
**WhatsApp:** Meta Business account, verified business, a WhatsApp Business number, then create a permanent System User token.
Set `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN`.
In the Meta app set the webhook to `https://YOUR-DOMAIN/api/webhooks/whatsapp`, with the same verify token, and subscribe to `messages`.
Announcements to students need an **approved template**. Send `waTemplate: {name, language, params}` when creating the campaign
(`params` default `["student_name","message"]` maps to template variables {{1}}, {{2}}). Without a template, free text only reaches students who messaged you in the last 24 hours.
A document/image attachment becomes the template's HEADER (create the template with a document or image header).

**Email:** For hosted deployments, use Resend's HTTP API by setting `RESEND_API_KEY` and `EMAIL_FROM` in the backend host's environment. Verify the sender domain with Resend first. The HTTP API works on hosts that restrict outbound SMTP. Local development can continue to use `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER` and `SMTP_PASS` with `EMAIL_FROM`; Resend is preferred when both providers are configured. Each recipient gets an individual email with a signed unsubscribe link (needs `PUBLIC_BASE_URL`).
SMTP gives no delivery webhooks, so email stops at **Sent** (accepted by your SMTP server) unless you add your provider's webhook.
Admin account notifications use the same SMTP settings and go to `ADMIN_NOTIFICATION_EMAIL` (defaults to `armansana999@gmail.com`). They are sent when an account email or password changes, or an admin creates a staff/admin account. Notifications include account/action details only; passwords are never emailed.

**SMS:** `SMS_PROVIDER=twilio` (set `TWILIO_*`) or `http` for a local gateway: set `SMS_HTTP_URL`, `SMS_HTTP_BODY` (JSON or form template
with `{{to}} {{message}} {{sender}} {{key}}`), `SMS_HTTP_AUTH_HEADER`, `SMS_HTTP_OK_REGEX` and `SMS_HTTP_ID_PATH` to match your gateway's docs.
Optional delivery reports: have the gateway POST `{id,status,error}` to `/api/webhooks/sms?secret=SMS_WEBHOOK_SECRET`.

**AI:** Supports Gemini (`AI_PROVIDER=gemini`, `GEMINI_API_KEY`, optional `GEMINI_MODEL`), Groq, and Anthropic (`ANTHROPIC_API_KEY`, optional `AI_MODEL`). Transient provider errors are retried up to three times. Output is a draft only.

## 3. Message flow (matches your spec)
1. `POST /api/ai/generate` or write your own text. Responses are drafts and are logged in the audit log.
2. `POST /api/uploads` (jpg/png/pdf/docx, content-checked) returns an attachment id.
3. `POST /api/campaigns` creates a **Draft** and one recipient per eligible student (active + consent + a contact for that channel). Response shows `eligible` and `excluded`.
4. `POST /api/campaigns/:id/approve` with optional `{schedule: ISO date}`. This is the only way anything gets sent.
5. The worker sends each recipient individually, records the real provider message id, and retries temporary failures (backoff, `MAX_ATTEMPTS`).
6. Webhooks move status Sent to Delivered to Read, or to Failed. Nothing is marked Delivered by the app itself.
7. `GET /api/history`, `GET /api/summary`, `POST /api/campaigns/:id/retry-failed`, `POST /api/campaigns/:id/cancel`.

## 4. API summary (all `/api/*` except login and webhooks need a Bearer token)
| Area | Endpoints |
|---|---|
| Auth | `POST /auth/login`, `GET /auth/me`, `POST /auth/password`, `POST /auth/email`, admin: `GET/POST /auth/users`, `PATCH /auth/users/:id` |
| Students | `GET/POST /students`, `GET/PUT/DELETE /students/:id`, `GET /students/meta`, `/students/duplicates`, `/students/export`, `POST /students/import` (csv/xlsx, field `file`) |
| AI | `POST /ai/generate`, `POST /ai/transform` (rewrite, grammar, shorter, longer, tone, translate) |
| Uploads | `POST /uploads`, `GET /uploads/:id/file` |
| Campaigns | `GET/POST /campaigns`, `GET/PUT/DELETE /campaigns/:id`, `/approve`, `/cancel`, `/retry-failed`, `GET /campaigns/:id/recipients` |
| Reports | `GET /summary`, `GET /history` (filters: campaign, channel, status, student, course, from, to, q), admin: `GET /audit` |
| Settings | `GET/PUT /settings` (institute details; integration status as booleans only) |
| Public | `GET/POST /webhooks/whatsapp`, `POST /webhooks/sms`, `GET /public/unsubscribe` |

## 5. Deploy on a Linux VPS
```bash
sudo apt install -y nodejs npm nginx && sudo npm i -g pm2
cd /srv/mrsolver-backend && npm ci --omit=dev && cp .env.example .env   # edit .env
pm2 start server.js --name mrsolver && pm2 save && pm2 startup
```
Put Nginx in front with HTTPS (`certbot --nginx`), proxy `/` to `127.0.0.1:5000`, and set `client_max_body_size 20m;`.
Use MongoDB Atlas or a MongoDB with auth enabled, and schedule `mongodump` plus a copy of `uploads/` for backups.
Run **one** instance only (the built-in worker is not multi-instance coordinated beyond atomic claiming).

## 6. Security built in
bcrypt hashes, short-lived JWT, login rate limit, global API rate limit, Helmet, strict CORS, role checks (admin/staff),
signed WhatsApp webhooks, magic-byte file checks, files stored with random names and served only to logged-in admins,
CSV export formula-injection guard, consent re-checked at send time, opt-out via WhatsApp STOP and email unsubscribe,
secrets only in `.env`, audit log of logins, AI generations, approvals and exports.

## 7. Known limits
Not yet tested against live Meta/SMS accounts (they need your credentials). Email delivery receipts need provider webhooks.
Single worker process. Excel import supports `.xlsx` (save older `.xls` as CSV/xlsx first).
