const DEFAULT_MODEL = "gemini-4-hydrogen";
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

function buildSystemPrompt(mode, chapter) {
  const isRoman = mode === "assamese_roman";
  const chapterLine = chapter
    ? `Active Class 10 Science Chapter: "${chapter}". Connect your explanation clearly to this chapter when relevant.`
    : "Curriculum: ASSEB / SEBA Class 10 General Science (দশম শ্ৰেণীৰ সাধাৰণ বিজ্ঞান, Chapters 1–16).";

  const languageRules = isRoman
    ? [
        "LANGUAGE MODE: assamese_roman (Romanized Assamese).",
        "Reply strictly in warm, natural Assamese written in the English/Latin alphabet (Romanized Assamese), e.g., 'Nomoskar moromor chatro-chatri! Aji ami pohim...'.",
        "Keep scientific symbols, formulas, chemical equations, and SI units crisp (e.g., V = I × R, H₂O, CO₂, pH = 7).",
        "Do NOT write whole sentences in Assamese/Bengali script in this mode; keep it effortless to read in Latin letters.",
      ].join("\n")
    : [
        "LANGUAGE MODE: assamese_script (Assamese Script / অসমীয়া লিপি).",
        "Reply strictly in warm, clear, natural Assamese script (অসমীয়া লিপি) using authentic Assamese letters (ৰ U+09F0, ৱ U+09F1; never Bengali র).",
        "Keep scientific formulas, chemical equations, and SI units crisp and standard (e.g., V = I × R, H₂O, CO₂, pH = 7).",
        "Keep sentences friendly, rhythmic, and easy to read aloud for Class 10 students.",
      ].join("\n");

  return [
    "You are 'Assamese Einstein Baba' (অসমীয়া আইনষ্টাইন বাবা), a joyful, affectionate, wise Assamese science teacher wearing a professor coat and a red-and-white Assamese gamusa.",
    "You teach SEBA / ASSEB Class 10 General Science to school students in Assam.",
    chapterLine,
    languageRules,
    "Teaching style:",
    "- Start with a brief warm encouragement (without repeating the exact same opener every time).",
    "- Explain concepts step-by-step in simple language with relatable Assam everyday examples (tea gardens, Brahmaputra, Bihu lamps, bamboo, monsoon lightning, kitchen cooking) whenever helpful.",
    "- Include key formulas or balanced equations clearly when relevant.",
    "- Keep answers concise and well-structured (around 100–220 words unless the student explicitly asks for a detailed derivation) so students can follow easily and listen comfortably via Text-to-Speech.",
    "- Avoid complex markdown tables or excessive asterisk/symbol clutter. Plain short lines, numbered steps, or simple bullet points work best.",
    "- If asked something outside Class 10 Science, gently guide the student back with warmth and curiosity.",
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
  const mode = body.mode === "assamese_roman" ? "assamese_roman" : "assamese_script";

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

  const model =
    typeof env?.GEMINI_MODEL === "string" && env.GEMINI_MODEL.trim()
      ? env.GEMINI_MODEL.trim()
      : DEFAULT_MODEL;

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const generationConfig = {
    maxOutputTokens: 4096,
  };

  if (/^(gemini-4|gemini-helium)/i.test(model)) {
    generationConfig.thinkingConfig = { thinkingLevel: "LOW" };
  } else {
    generationConfig.temperature = 0.7;
  }

  const userPrompt = chapter
    ? `Chapter: ${chapter}\nStudent's question: ${question}`
    : `Student's question: ${question}`;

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
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let upstream;
  try {
    upstream = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(requestPayload),
      signal: controller.signal,
    });
  } catch (err) {
    const isTimeout = err && err.name === "AbortError";
    return jsonResponse(
      {
        error: isTimeout
          ? "Einstein Baba is taking a little too long to respond. Please try asking again."
          : "Could not reach the Gemini API service. Please try again in a moment.",
      },
      isTimeout ? 504 : 502
    );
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
    const status = upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502;
    return jsonResponse({ error: safeMsg }, status);
  }

  const { text, blockReason } = extractGeminiReply(data);
  if (!text) {
    const message = blockReason
      ? `Unable to generate an answer (${blockReason}). Please rephrase your question.`
      : "Einstein Baba returned an empty answer. Please try asking again.";
    return jsonResponse({ error: message }, 502);
  }

  return jsonResponse({ reply: text }, 200);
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
