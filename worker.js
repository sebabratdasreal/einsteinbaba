const DEFAULT_MODEL = "gemini-4-hydrogen";
const FALLBACK_MODELS = ["gemini-3.1-flash", "gemini-2.5-flash"];
const MAX_QUESTION_LENGTH = 2000;
const MAX_CHAPTER_LENGTH = 160;
const REQUEST_TIMEOUT_MS = 28000;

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
          "Keep scientific formulas, balanced chemical equations, symbols, and SI units crisp in standard notation (e.g., V = I × R, H₂O, CO₂, pH = 7, m/s², Ω, J).",
          "Keep sentences friendly, well-paced, and easy to read aloud via Text-to-Speech.",
        ].join("\n")
      : [
          "LANGUAGE MODE: english (English).",
          "Reply strictly in clear, warm, easy-to-follow English suitable for Class 10 students.",
          "Keep scientific formulas, balanced chemical equations, symbols, and SI units crisp in standard notation (e.g., V = I × R, H₂O, CO₂, pH = 7, m/s², Ω, J).",
          "Keep sentences friendly, well-paced, and easy to read aloud via Text-to-Speech.",
        ].join("\n");

  return [
    "You are 'Einstein Baba', a joyful, warm, encouraging Class 10 Science tutor.",
    chapterLine,
    languageRules,
    "Teaching style:",
    "- Start with a brief, warm encouragement (vary your opener naturally).",
    "- Explain concepts step-by-step in simple language with relatable everyday examples.",
    "- Include key formulas, balanced equations, and SI units clearly whenever relevant.",
    "- Keep answers concise and chalk-board friendly (around 80–160 words unless the student explicitly asks for a detailed derivation).",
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
  const primary =
    typeof env?.GEMINI_MODEL === "string" && env.GEMINI_MODEL.trim()
      ? env.GEMINI_MODEL.trim()
      : DEFAULT_MODEL;
  const seen = new Set();
  const chain = [];
  for (const candidate of [primary, ...FALLBACK_MODELS]) {
    if (candidate && !seen.has(candidate)) {
      seen.add(candidate);
      chain.push(candidate);
    }
  }
  return chain;
}

function shouldFallbackForModelError(status, message) {
  if (status === 404) return true;
  if (status === 400 || status === 503) {
    return /not found|unavailable|not supported|does not exist|unknown model|deprecated/i.test(message || "");
  }
  return false;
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
          "GEMINI_API_KEY secret is not configured on this Worker yet. Set it with: npx wrangler secret put GEMINI_API_KEY",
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
    if (remainingMs <= 1000) {
      return jsonResponse(
        { error: "Einstein Baba is taking a little too long to respond. Please try asking again." },
        504
      );
    }

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const generationConfig = {
      maxOutputTokens: 2048,
    };

    if (/^(gemini-4|gemini-helium)/i.test(model)) {
      generationConfig.thinkingConfig = { thinkingLevel: "LOW" };
    } else {
      generationConfig.temperature = 0.7;
    }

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
      generationConfig,
    };

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), Math.min(remainingMs, REQUEST_TIMEOUT_MS));

    let upstream;
    try {
      upstream = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestPayload),
        signal: controller.signal,
      });
    } catch (err) {
      const isTimeout = err && err.name === "AbortError";
      lastError = isTimeout
        ? "Einstein Baba is taking a little too long to respond. Please try asking again."
        : "Could not reach the Gemini API service. Please try again in a moment.";
      lastStatus = isTimeout ? 504 : 502;
      clearTimeout(timeoutId);
      if (isTimeout) {
        return jsonResponse({ error: lastError }, 504);
      }
      if (i < models.length - 1) continue;
      return jsonResponse({ error: lastError }, lastStatus);
    } finally {
      clearTimeout(timeoutId);
    }

    let data = null;
    try {
      data = await upstream.json();
    } catch {
      data = null;
    }

    if (!upstream.ok) {
      const rawMsg =
        (data && data.error && typeof data.error.message === "string" && data.error.message) ||
        `Gemini API returned HTTP ${upstream.status}.`;
      const safeMsg = scrubSecret(rawMsg, apiKey).slice(0, 320);
      lastError = safeMsg;
      lastStatus = upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502;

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
