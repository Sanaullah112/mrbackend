import { Router } from "express";
import { aiConfigured, aiProvider } from "../services/ai.js";
import { ah, httpErr, audit } from "../utils.js";

const r = Router();
const LANGS = ["en", "ur", "ar", "hi", "pa", "sd", "ps"];
const AI_REQUEST_TIMEOUT_MS =
  Number(process.env.AI_REQUEST_TIMEOUT_MS) || 20000;

const MAX_AI_ATTEMPTS = Number(process.env.AI_MAX_RETRIES || 1) + 1;
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

// import { httpErr } from '../utils.js';

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryDelay(res, attempt) {
  const retryAfter = res.headers.get("retry-after");
  const seconds = Number(retryAfter);
  const requestedDelay = Number.isFinite(seconds)
    ? seconds * 1000
    : Date.parse(retryAfter) - Date.now();
  return Number.isFinite(requestedDelay) && requestedDelay > 0
    ? Math.min(requestedDelay, 5000)
    : Math.min(500 * 2 ** attempt, 2000);
}

async function post(url, headers, body, name, timeoutMs) {
  const controller = timeoutMs ? new AbortController() : null;
  const deadline = timeoutMs ? Date.now() + timeoutMs : Infinity;
  const timeout = controller
    ? setTimeout(() => controller.abort(), timeoutMs)
    : null;
  try {
    for (let attempt = 0; attempt < MAX_AI_ATTEMPTS; attempt++) {
      if (controller?.signal.aborted)
        throw httpErr(
          504,
          `${name} did not respond within ${timeoutMs / 1000} seconds. Try again.`,
        );

      let res;
      try {
        res = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify(body),
          ...(controller ? { signal: controller.signal } : {}),
        });
      } catch (e) {
        if (controller?.signal.aborted)
          throw httpErr(
            504,
            `${name} did not respond within ${timeoutMs / 1000} seconds. Try again.`,
          );
        if (attempt < MAX_AI_ATTEMPTS - 1) {
          const delay = Math.min(500 * 2 ** attempt, 2000);
          if (!timeoutMs || Date.now() + delay < deadline) {
            await wait(delay);
            continue;
          }
        }
        throw httpErr(502, `${name} is unreachable: ${e.message}`);
      }

      const j = await res.json().catch(() => ({}));
      if (controller?.signal.aborted)
        throw httpErr(
          504,
          `${name} did not respond within ${timeoutMs / 1000} seconds. Try again.`,
        );
      if (res.ok) return j;

      const msg = j.error?.message || j.error?.type || res.statusText;
      if (RETRYABLE_STATUSES.has(res.status) && attempt < MAX_AI_ATTEMPTS - 1) {
        const delay = retryDelay(res, attempt);
        if (!timeoutMs || Date.now() + delay < deadline) {
          await wait(delay);
          continue;
        }
      }
      if (RETRYABLE_STATUSES.has(res.status))
        throw httpErr(
          503,
          `${name} is temporarily unavailable: ${msg}. Please try again shortly.`,
        );
      throw httpErr(502, `AI request failed (${name}): ${msg}`);
    }
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function ask(system, user, max, { timeoutMs, maxOutputTokens } = {}) {
  const p = aiProvider();
  if (!aiConfigured())
    throw httpErr(
      503,
      "AI is not configured. Set AI_PROVIDER and the matching API key in the backend .env",
    );

  if (p === "gemini") {
    const model = process.env.GEMINI_MODEL || "gemini-2.5-flash";
    const j = await post(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      { "x-goog-api-key": process.env.GEMINI_API_KEY },
      {
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: "user", parts: [{ text: user }] }],
        generationConfig: {
          maxOutputTokens: maxOutputTokens ?? Math.max(max, 8192),
        },
      },
      "Gemini",
      timeoutMs,
    );
    const text = (j.candidates?.[0]?.content?.parts || [])
      .map((x) => x.text || "")
      .join("");
    if (!text)
      throw httpErr(
        502,
        "Gemini returned no text (the answer may have been blocked). Try rewording the instruction.",
      );
    return text;
  }

  if (p === "groq") {
    const j = await post(
      "https://api.groq.com/openai/v1/chat/completions",
      {
        Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
      },
      {
        model: process.env.GROQ_MODEL || "llama-3.3-70b-versatile",

        temperature: 0.7,
        max_tokens: max,

        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      },
      "Groq",
      timeoutMs,
    );

    const result = j.choices?.[0]?.message?.content;

    if (!result) {
      throw httpErr(502, "Groq returned an empty response.");
    }

    return result;
  }
  const j = await post(
    "https://api.anthropic.com/v1/messages",
    {
      "x-api-key": process.env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    {
      model: process.env.AI_MODEL || "claude-sonnet-5-5",
      max_tokens: max,
      system,
      messages: [{ role: "user", content: user }],
    },
    "Anthropic",
    timeoutMs,
  );
  return (j.content || [])
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("");
}

const RULES = `You write announcements for MR SOLVER LEARNING HUB & SOFTWARE HOUSE (tagline: Where Skills Meet Success).
Hard rules:
- Use ONLY facts in the FACTS section. Never invent dates, fees, timings, course details, discounts or promises.
- If a needed detail is missing, put a visible placeholder such as [DATE] or [FEE] and list it in "needs_info".
- Use {{student_name}} where the student's name belongs. Never include any other student's details.
- Be professional, clear and respectful.`;

function parseJson(t) {
  const a = t.indexOf("{"),
    b = t.lastIndexOf("}");
  if (a < 0 || b < 0)
    throw httpErr(502, "AI returned an unreadable response. Try again.");
  try {
    return JSON.parse(t.slice(a, b + 1));
  } catch {
    throw httpErr(502, "AI returned invalid JSON. Try again.");
  }
}

export async function generate({ instruction, facts, languages, tone }) {
  const user = `INSTRUCTION: ${instruction}\nFACTS: ${facts || "(none provided)"}\nTONE: ${tone}\nLANGUAGES (codes): ${languages.join(", ")}
Return ONLY JSON of this shape, with one entry per language code (en = English, ur = Urdu in Urdu script):
{"versions":{"<code>":{"announcement":"full announcement with a heading and a call to action","whatsapp":"short WhatsApp message, light emojis allowed","email_subject":"","email_body":"detailed email","sms":"plain text, max 160 characters (70 for Urdu)"}},"needs_info":["details the admin must supply or confirm"]}`;
  return parseJson(
    await ask(RULES, user, 3500, {
      timeoutMs: AI_REQUEST_TIMEOUT_MS,
      maxOutputTokens: 3500,
    }),
  );
}

const ACTIONS = {
  rewrite: "Rewrite the text with fresh wording, keeping every fact unchanged.",
  grammar: "Fix grammar, spelling and punctuation only.",
  shorter: "Make the text noticeably shorter without losing any fact.",
  longer:
    "Expand the text slightly with clearer wording. Do NOT add new facts.",
  tone: "Change the tone as requested, keeping every fact unchanged.",
  translate:
    "Translate the text into the requested language, keeping {{placeholders}} unchanged.",
};
export async function transform({ text, action, target, maxChars }) {
  if (!ACTIONS[action]) throw httpErr(400, "Unknown action");
  const out = await ask(
    `${RULES}\nReturn ONLY the resulting text, no commentary.`,
    `${ACTIONS[action]}${target ? `\nTarget: ${target}` : ""}${maxChars ? `\nMaximum ${maxChars} characters.` : ""}\n\nTEXT:\n${text}`,
    1500,
    {
      timeoutMs: AI_REQUEST_TIMEOUT_MS,
      maxOutputTokens: 1500,
    },
  );
  return out.trim();
}

// Generate the drafts consumed by the AI Message Generator page.
r.post(
  "/generate",
  ah(async (req, res) => {
    const { instruction, facts = "", languages, tone } = req.body || {};
    if (typeof instruction !== "string" || !instruction.trim())
      throw httpErr(400, "Instruction is required");
    if (typeof facts !== "string") throw httpErr(400, "Facts must be text");
    if (
      !Array.isArray(languages) ||
      languages.length < 1 ||
      languages.length > 3 ||
      languages.some((language) => !LANGS.includes(language)) ||
      new Set(languages).size !== languages.length
    )
      throw httpErr(400, "Choose 1 to 3 supported languages");
    if (typeof tone !== "string" || !tone.trim())
      throw httpErr(400, "Tone is required");

    const result = await generate({
      instruction: instruction.trim(),
      facts,
      languages,
      tone: tone.trim(),
    });
    const a = await audit(req, "ai_generate", {
      instruction,
      facts,
      languages,
      tone,
      result,
    });
    res.json({ ...result, auditId: a?._id });
  }),
);

// Another route for generating announcements. This is a separate endpoint because it has a different input/output structure and is more complex than the transform route.
r.post(
  "/transform",
  ah(async (req, res) => {
    const { text, action, target, maxChars } = req.body || {};
    if (typeof text !== "string" || !text.trim())
      throw httpErr(400, "Text is required");
    const result = await transform({
      text: text.slice(0, 6000),
      action,
      target: target && String(target).slice(0, 60),
      maxChars: +maxChars || undefined,
    });
    const a = await audit(req, "ai_transform", {
      action,
      target,
      input: text,
      result,
    });
    res.json({ text: result, auditId: a?._id });
  }),
);
export default r;
