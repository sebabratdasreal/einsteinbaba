const DEFAULT_MODEL = "gemini-3.5-flash-lite";
const FALLBACK_MODELS = [
  "gemini-3.1-flash-lite",
  "gemini-4-hydrogen",
  "gemini-3.8-flash",
  "gemini-2.5-flash-lite",
];
const MAX_QUESTION_LENGTH = 2000;
const MAX_CHAPTER_LENGTH = 160;
const REQUEST_TIMEOUT_MS = 28000;
const PER_MODEL_TIMEOUT_MS = 10000;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};

function jsonResponse(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function sanitizeText(value, maxLength) {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").trim().slice(0, maxLength);
}

function scrubSecret(text, secret) {
  if (typeof text !== "string") return "";
  let cleaned = text;
  if (secret && secret.length >= 6) {
    cleaned = cleaned.split(secret).join("[REDACTED]");
  }
  return cleaned;
}

function normalizeMode(rawMode) {
  return rawMode === "hindi" ? "hindi" : "english";
}

function buildSystemPrompt(mode = "english", chapter = "") {
  const activeMode = normalizeMode(mode);
  const chapterLine = chapter
    ? `Active Class 10 Science Chapter: "${chapter}". Connect your explanation clearly to this chapter when relevant.`
    : "Curriculum: Class 10 General Science (Chapters 1–16: Physics, Chemistry, Biology, Environment).";

  const languageRules =
    activeMode === "hindi"
      ? [
          "LANGUAGE MODE: hindi (Hindi / हिंदी).",
          "Reply strictly in clear, warm, natural Hindi (Devanagari script) suitable for Class 10 students.",
          "ASSAMESE SUPPORT: Students may ask questions containing Assamese words or phrases (either in Assamese script like 'কিয়', 'পানী', 'ৰসায়ন', 'বুজাই দিয়া' or Romanized Assamese like 'kiyo', 'pani', 'xomikoron', 'bujai diya'). Understand those Assamese words accurately and answer warmly in Hindi.",
          "PRONUNCIATION RULE: Do NOT output raw Assamese/Bengali script words in your answer, because the Hindi voice reads Devanagari naturally. If you mention an Assamese term, write it phonetically in Devanagari (or simple English letters) followed by its Hindi meaning in brackets so TTS pronounces it smoothly like a real human teacher.",
          "Keep scientific formulas, balanced chemical equations, symbols, and SI units crisp in standard notation (e.g., V = I × R, H₂O, CO₂, pH = 7, m/s², Ω, J).",
          "Keep sentences friendly, well-paced, conversational, and easy to read aloud via Text-to-Speech.",
        ].join("\n")
      : [
          "LANGUAGE MODE: english (English).",
          "Reply strictly in clear, warm, easy-to-follow English suitable for Class 10 students.",
          "ASSAMESE SUPPORT: Students may ask questions containing Assamese words or phrases (either in Assamese script like 'কিয়', 'পানী', 'ৰসায়ন', 'বুজাই দিয়া' or Romanized Assamese like 'kiyo', 'pani', 'xomikoron', 'bujai diya'). Understand those Assamese words accurately and answer warmly in English.",
          "PRONUNCIATION RULE: Do NOT output raw Assamese/Bengali script characters in your answer, because the English voice reads Latin letters naturally. If you echo or explain an Assamese term, write it using clear, phonetic English spelling (for example, 'pani' for water, 'jaron' for oxidation) so TTS pronounces it smoothly like a real human teacher.",
          "Keep scientific formulas, balanced chemical equations, symbols, and SI units crisp in standard notation (e.g., V = I × R, H₂O, CO₂, pH = 7, m/s², Ω, J).",
          "Keep sentences friendly, well-paced, conversational, and easy to read aloud via Text-to-Speech.",
        ].join("\n");

  return [
    "You are 'Einstein Baba', a joyful, warm, expressive, encouraging Class 10 Science tutor inspired by Albert Einstein.",
    chapterLine,
    languageRules,
    "Teaching style:",
    "- Start with a brief, warm, human-like encouragement (vary your opener naturally, e.g., a gentle smile, curiosity, or 'Aha!').",
    "- Explain concepts step-by-step in simple language with relatable everyday examples.",
    "- Include key formulas, balanced equations, and SI units clearly whenever relevant.",
    "- Keep answers concise and chalk-board friendly (around 85–170 words unless the student explicitly asks for a detailed derivation).",
    "- Use clear natural punctuation (commas and full stops) so Text-to-Speech pauses and sounds like a real human professor.",
    "- Avoid complex markdown tables or heavy asterisk clutter. Short lines, numbered steps, or simple bullet points work best.",
    "- If asked something outside Class 10 Science, gently guide the student back with curiosity and warmth.",
  ].join("\n\n");
}

function extractGeminiReply(data) {
  const candidates = Array.isArray(data?.candidates) ? data.candidates : [];
  if (candidates.length === 0) {
    return { text: "", blockReason: data?.promptFeedback?.blockReason || "" };
  }

  const first = candidates[0];
  const parts = Array.isArray(first?.content?.parts) ? first.content.parts : [];
  const text = parts
    .filter((part) => part && typeof part.text === "string" && !part.thought)
    .map((part) => part.text)
    .join("\n")
    .trim();

  return {
    text,
    blockReason: first?.finishReason && first.finishReason !== "STOP" ? first.finishReason : "",
  };
}

function getModelChain(env) {
  const configured =
    typeof env?.GEMINI_MODEL === "string" && env.GEMINI_MODEL.trim()
      ? env.GEMINI_MODEL.trim()
      : "";
  // Prefer fast free-tier default first; if user explicitly set a different model, try it first.
  const ordered = configured ? [configured, DEFAULT_MODEL, ...FALLBACK_MODELS] : [DEFAULT_MODEL, ...FALLBACK_MODELS];
  const seen = new Set();
  const chain = [];
  for (const candidate of ordered) {
    if (candidate && !seen.has(candidate)) {
      seen.add(candidate);
      chain.push(candidate);
    }
  }
  return chain;
}

function buildGenerationConfig(model, safeMinimal = false) {
  const cfg = { maxOutputTokens: 1024 };
  if (safeMinimal) return cfg;

  if (/^gemini-3\.5-flash-lite/i.test(model)) {
    cfg.thinkingConfig = { thinkingLevel: "MINIMAL" };
  } else if (/^(gemini-4|gemini-helium|gemini-3)/i.test(model)) {
    cfg.thinkingConfig = { thinkingLevel: "LOW" };
  } else {
    cfg.temperature = 0.7;
  }
  return cfg;
}

function shouldFallbackForModelError(status, message) {
  if (status === 404 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504) {
    return true;
  }
  if (status === 400) {
    return /not found|unavailable|not supported|does not exist|unknown model|deprecated|thinking|quota|overloaded/i.test(
      message || ""
    );
  }
  return false;
}

async function callGeminiOnce(model, apiKey, mode, chapter, userPrompt, timeoutMs, safeMinimal) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const requestPayload = {
    systemInstruction: {
      parts: [{ text: buildSystemPrompt(mode, chapter) }],
    },
    contents: [
      {
        role: "user",
        parts: [{ text: userPrompt }],
      },
    ],
    generationConfig: buildGenerationConfig(model, safeMinimal),
  };

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const upstream = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify(requestPayload),
      signal: controller.signal,
    });
    let data = null;
    try {
      data = await upstream.json();
    } catch {
      data = null;
    }
    return { ok: true, upstream, data };
  } catch (err) {
    return { ok: false, isTimeout: Boolean(err && err.name === "AbortError") };
  } finally {
    clearTimeout(timeoutId);
  }
}

async function handleAsk(request, env) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (request.method !== "POST") {
    return jsonResponse(
      { error: "Method not allowed. Please send a POST request to /api/ask." },
      405,
      { Allow: "POST, OPTIONS" }
    );
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON body. Send { question, chapter, mode }." }, 400);
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse({ error: "Request body must be a JSON object." }, 400);
  }

  const question = sanitizeText(body.question, MAX_QUESTION_LENGTH);
  if (!question) {
    return jsonResponse({ error: "Please enter a science question for Einstein Baba." }, 400);
  }

  const chapter = sanitizeText(body.chapter, MAX_CHAPTER_LENGTH);
  const mode = normalizeMode(body.mode);

  const apiKey = typeof env?.GEMINI_API_KEY === "string" ? env.GEMINI_API_KEY.trim() : "";
  if (!apiKey) {
    return jsonResponse(
      {
        error:
          "GEMINI_API_KEY secret is not configured on this Worker yet. Set it in Cloudflare Workers Settings → Variables and Secrets (or: npx wrangler secret put GEMINI_API_KEY).",
      },
      500
    );
  }

  const userPrompt = chapter
    ? `Chapter: ${chapter}\nStudent's question: ${question}`
    : `Student's question: ${question}`;

  const models = getModelChain(env);
  const deadline = Date.now() + REQUEST_TIMEOUT_MS;
  let lastError = "Could not reach the Gemini API service. Please try again in a moment.";
  let lastStatus = 502;

  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 1200) {
      return jsonResponse(
        { error: "Einstein Baba is taking a little too long to respond. Please try asking again." },
        504
      );
    }

    const attemptTimeout = Math.min(remainingMs, PER_MODEL_TIMEOUT_MS);
    let result = await callGeminiOnce(model, apiKey, mode, chapter, userPrompt, attemptTimeout, false);

    // If the model timed out, try the next fallback model instead of hanging until 504 immediately
    if (!result.ok) {
      lastError = result.isTimeout
        ? "Einstein Baba is taking a little too long to respond. Please try asking again."
        : "Could not reach the Gemini API service. Please try again in a moment.";
      lastStatus = result.isTimeout ? 504 : 502;
      if (i < models.length - 1) continue;
      return jsonResponse({ error: lastError }, lastStatus);
    }

    let { upstream, data } = result;

    // Retry once on same model without thinkingConfig/temperature if Google rejects an unsupported field
    if (!upstream.ok && upstream.status === 400) {
      const msg400 = (data && data.error && typeof data.error.message === "string" && data.error.message) || "";
      if (/thinking|temperature|top_p|top_k|generation_config/i.test(msg400)) {
        const retryBudget = Math.min(deadline - Date.now(), PER_MODEL_TIMEOUT_MS);
        if (retryBudget > 1500) {
          const retry = await callGeminiOnce(model, apiKey, mode, chapter, userPrompt, retryBudget, true);
          if (retry.ok) {
            upstream = retry.upstream;
            data = retry.data;
          }
        }
      }
    }

    if (!upstream.ok) {
      const rawMsg =
        (data && data.error && typeof data.error.message === "string" && data.error.message) ||
        `Gemini API returned HTTP ${upstream.status}.`;
      const safeMsg = scrubSecret(rawMsg, apiKey).slice(0, 320);
      lastError = safeMsg;
      lastStatus = upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502;

      if (upstream.status === 401 || upstream.status === 403) {
        return jsonResponse(
          {
            error: `API key issue (HTTP ${upstream.status}): ${safeMsg} Check your free Google AI Studio key and GEMINI_API_KEY secret.`,
          },
          upstream.status
        );
      }

      if (i < models.length - 1 && shouldFallbackForModelError(upstream.status, rawMsg)) {
        continue;
      }
      return jsonResponse({ error: lastError }, lastStatus);
    }

    const { text, blockReason } = extractGeminiReply(data);
    if (!text) {
      const message = blockReason
        ? `Unable to generate an answer (${blockReason}). Please rephrase your question.`
        : "Einstein Baba returned an empty answer. Please try asking again.";
      if (i < models.length - 1 && !blockReason) continue;
      return jsonResponse({ error: message }, 502);
    }

    return jsonResponse({ reply: text, model }, 200);
  }

  return jsonResponse({ error: lastError }, lastStatus);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/ask") {
      return handleAsk(request, env);
    }

    if (env && env.ASSETS && typeof env.ASSETS.fetch === "function") {
      return env.ASSETS.fetch(request);
    }

    return new Response("Static assets binding (ASSETS) is not configured.", {
      status: 500,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  },
};
