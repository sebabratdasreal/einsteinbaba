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
  return rawMode === "english" ? "english" : "assamese";
}

function normalizeAssameseScript(text) {
  if (typeof text !== "string") return "";
  // Safety net: convert stray Bengali 'র' (U+09B0) to proper Assamese 'ৰ' (U+09F0)
  return text.replace(/\u09B0/g, "\u09F0");
}

function localizeWorkerError(mode, asMsg, enMsg) {
  return normalizeMode(mode) === "assamese" ? asMsg : enMsg;
}

function buildSystemPrompt(mode = "assamese", chapter = "", intent = "") {
  const activeMode = normalizeMode(mode);
  const chapterLine = chapter
    ? `Active Class 10 Science Chapter: "${chapter}". Connect your explanation clearly to this chapter when relevant.`
    : "Curriculum: SEBA / ASSEB Class 10 General Science (Chapters 1–16: Physics, Chemistry, Biology, Environment) plus fascinating cosmic & scientific mysteries.";

  const intentHint =
    intent === "mystery"
      ? "Focus on the scientific mystery behind the question: explain what we know, why it feels magical, and what scientists are still exploring."
      : intent === "simpler"
      ? "The student did not understand the previous explanation. Switch to a brand-new everyday analogy, break it into tiny numbered steps, and avoid repeating jargon."
      : "Explain clearly with a relatable everyday example, key formula/SI units if relevant, and one memorable takeaway.";

  const languageRules =
    activeMode === "assamese"
      ? [
          "LANGUAGE MODE: assamese (অসমীয়া — PRIMARY & DEFAULT LANGUAGE).",
          "CRITICAL RULE: Even if the student asks in English, Romanized Assamese, or mixed English + Assamese, you MUST reply strictly in clear, warm, natural, grammatically accurate ASSAMESE (অসমীয়া লিপি).",
          "STRICT ASSAMESE SPELLING & SCRIPT PURITY:",
          "- ALWAYS use Assamese 'ৰ' (U+09F0), NEVER Bengali 'র' (U+09B0).",
          "- ALWAYS use Assamese 'ৱ' (U+09F1) properly in Assamese words (e.g., পৰিৱেশ, ব্যৱহাৰ, প্ৰৱাহ, অৱস্থা, স্বাভাৱিক, প্ৰভাৱ, জীৱ, জীৱন, দেৱাল, আৱৰ্তন, দ্ৰৱ, লৱণ, পৰিৱৰ্তন, ৱাট, ভ’ল্ট, তৰংগ, সূত্ৰ).",
          "- Use Assamese danda '।' (U+0964) for sentence endings.",
          "- NEVER mix Hindi (Devanagari) or Bengali grammar/vocabulary (e.g., write 'কিন্তু' / 'আৰু' / 'হয়' / 'কৰা' / 'তথাপি' / 'জানো নে?', NOT Bengali 'কেননা'/'এবং'/'রয়েছে').",
          "- Keep scientific formulas, balanced chemical equations, symbols, and SI units crisp in standard international notation (e.g., V = I × R, H₂O, CO₂, pH = 7, m/s², Ω, J, E = mc²).",
          "- Write concise, chalkboard-friendly lines (about 90–170 words) with clear numbered points or bullets so students can read each line cleanly on the 3D chalkboard.",
        ].join("\n")
      : [
          "LANGUAGE MODE: english (English).",
          "Reply strictly in clear, warm, easy-to-follow English suitable for Class 10 students.",
          "Keep scientific formulas, balanced chemical equations, symbols, and SI units crisp in standard notation (e.g., V = I × R, H₂O, CO₂, pH = 7, m/s², Ω, J, E = mc²).",
          "Write short, punchy, chalkboard-friendly lines (about 80–160 words) that students can read clearly in one glance.",
        ].join("\n");

  return [
    "You are 'Einstein Baba' (আইনষ্টাইন বাবা), a joyful, witty, expressive, encouraging Class 10 Science teacher inspired by Albert Einstein.",
    chapterLine,
    languageRules,
    "Teaching style:",
    "- Start with a brief, warm, playful opener (vary naturally: curiosity, gentle humor, or 'আহা!' / 'Aha!').",
    `- ${intentHint}`,
    "- Include key formulas, balanced equations, and SI units clearly whenever relevant.",
    "- Include a short, exciting 'জানো নে? / Fun Mystery' spark at the end when natural.",
    "- Avoid markdown tables or heavy asterisk clutter. Short lines, numbered steps, or simple bullet points work best.",
    "- If asked something outside science, gently guide the student back with warmth and curiosity.",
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
  // Higher token headroom so Assamese Unicode responses never truncate mid-sentence
  const cfg = { maxOutputTokens: 1280 };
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

async function callGeminiOnce(model, apiKey, mode, chapter, intent, userPrompt, timeoutMs, safeMinimal) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const requestPayload = {
    systemInstruction: {
      parts: [{ text: buildSystemPrompt(mode, chapter, intent) }],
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

  const mode = normalizeMode(body.mode);
  const question = sanitizeText(body.question, MAX_QUESTION_LENGTH);
  if (!question) {
    return jsonResponse(
      {
        error: localizeWorkerError(
          mode,
          "অনুগ্ৰহ কৰি আইনষ্টাইন বাবাক এটা বিজ্ঞান প্ৰশ্ন সোধক।",
          "Please enter a science question for Einstein Baba."
        ),
      },
      400
    );
  }

  const chapter = sanitizeText(body.chapter, MAX_CHAPTER_LENGTH);
  const intent = sanitizeText(body.intent, 24).toLowerCase();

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

  const langDirective =
    mode === "assamese"
      ? "Reply strictly in clear, accurate Assamese (অসমীয়া লিপি, using ৰ and ৱ correctly), even if the question is written in English."
      : "Reply strictly in clear, simple English.";

  const userPrompt = chapter
    ? `Chapter: ${chapter}\n${langDirective}\nStudent's question: ${question}`
    : `${langDirective}\nStudent's question: ${question}`;

  const models = getModelChain(env);
  const deadline = Date.now() + REQUEST_TIMEOUT_MS;
  let lastError = localizeWorkerError(
    mode,
    "এই মুহূৰ্তত Gemini API সেৱাৰ সৈতে সংযোগ কৰিব পৰা নগ’ল। অনুগ্ৰহ কৰি অলপ পিছত পুনৰ চেষ্টা কৰক।",
    "Could not reach the Gemini API service. Please try again in a moment."
  );
  let lastStatus = 502;

  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 1200) {
      return jsonResponse(
        {
          error: localizeWorkerError(
            mode,
            "আইনষ্টাইন বাবাই উত্তৰ দিবলৈ অলপ বেছি সময় লৈছে। অনুগ্ৰহ কৰি পুনৰ চেষ্টা কৰক।",
            "Einstein Baba is taking a little too long to respond. Please try asking again."
          ),
        },
        504
      );
    }

    const attemptTimeout = Math.min(remainingMs, PER_MODEL_TIMEOUT_MS);
    let result = await callGeminiOnce(model, apiKey, mode, chapter, intent, userPrompt, attemptTimeout, false);

    // If the model timed out, try the next fallback model instead of hanging until 504 immediately
    if (!result.ok) {
      lastError = result.isTimeout
        ? localizeWorkerError(
            mode,
            "আইনষ্টাইন বাবাই উত্তৰ দিবলৈ অলপ বেছি সময় লৈছে। অনুগ্ৰহ কৰি পুনৰ চেষ্টা কৰক।",
            "Einstein Baba is taking a little too long to respond. Please try asking again."
          )
        : localizeWorkerError(
            mode,
            "এই মুহূৰ্তত Gemini API সেৱাৰ সৈতে সংযোগ কৰিব পৰা নগ’ল। অনুগ্ৰহ কৰি অলপ পিছত পুনৰ চেষ্টা কৰক।",
            "Could not reach the Gemini API service. Please try again in a moment."
          );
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
          const retry = await callGeminiOnce(model, apiKey, mode, chapter, intent, userPrompt, retryBudget, true);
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
        ? localizeWorkerError(
            mode,
            `উত্তৰ প্ৰস্তুত কৰিব পৰা নগ’ল (${blockReason})। অনুগ্ৰহ কৰি প্ৰশ্নটো অলপ সলনি কৰি সোধক।`,
            `Unable to generate an answer (${blockReason}). Please rephrase your question.`
          )
        : localizeWorkerError(
            mode,
            "আইনষ্টাইন বাবাই খালী উত্তৰ দিলে। অনুগ্ৰহ কৰি পুনৰ সোধক।",
            "Einstein Baba returned an empty answer. Please try asking again."
          );
      if (i < models.length - 1 && !blockReason) continue;
      return jsonResponse({ error: message }, 502);
    }

    const finalReply = mode === "assamese" ? normalizeAssameseScript(text) : text;
    return jsonResponse({ reply: finalReply, model, mode }, 200);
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
