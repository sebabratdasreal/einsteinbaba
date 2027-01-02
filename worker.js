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

// Server-side hard limits (override anytime in Cloudflare Worker Vars)
const DEFAULT_MAX_PER_MIN = 8;
const DEFAULT_MAX_PER_DAY = 35;
const CACHE_TTL_SECONDS = 60 * 60 * 12; // 12h edge cache for repeated Class 10 Q&As

// Lightweight in-isolate burst tracker (paired with optional KV for global consistency)
const memBurstMap = new Map();

function buildCorsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowedList = parseAllowedOrigins(env);
  let allowOrigin = "";

  if (!origin) {
    allowOrigin = "*";
  } else if (allowedList.length === 0) {
    // Same-origin check when ALLOWED_ORIGINS is not explicitly configured
    try {
      const reqHost = new URL(request.url).host;
      const origHost = new URL(origin).host;
      if (reqHost === origHost || origHost.endsWith(".workers.dev") || origHost.startsWith("localhost")) {
        allowOrigin = origin;
      }
    } catch {
      allowOrigin = "";
    }
  } else if (allowedList.includes("*") || allowedList.includes(origin)) {
    allowOrigin = origin;
  }

  return {
    ...(allowOrigin ? { "Access-Control-Allow-Origin": allowOrigin, Vary: "Origin" } : {}),
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, cf-turnstile-response",
    "Access-Control-Max-Age": "86400",
  };
}

function parseAllowedOrigins(env) {
  const raw = typeof env?.ALLOWED_ORIGINS === "string" ? env.ALLOWED_ORIGINS : "";
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function jsonResponse(payload, status = 200, extraHeaders = {}, corsHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders,
      ...extraHeaders,
    },
  });
}

function sanitizeText(value, maxLength) {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").trim().slice(0, maxLength);
}

function scrubSecrets(text, keyPool) {
  if (typeof text !== "string") return "";
  let cleaned = text;
  for (const secret of keyPool) {
    if (secret && secret.length >= 6) {
      cleaned = cleaned.split(secret).join("[REDACTED]");
    }
  }
  return cleaned;
}

function getApiKeyPool(env) {
  const candidates = [];
  const names = [
    "GEMINI_API_KEY",
    "GEMINI_API_KEY_1",
    "GEMINI_KEY_1",
    "GEMINI_API_KEY_2",
    "GEMINI_KEY_2",
    "GEMINI_API_KEY_3",
    "GEMINI_KEY_3",
  ];
  for (const name of names) {
    if (typeof env?.[name] === "string") candidates.push(env[name]);
  }
  if (typeof env?.GEMINI_API_KEYS === "string") {
    for (const k of env.GEMINI_API_KEYS.split(",")) candidates.push(k);
  }
  const seen = new Set();
  const pool = [];
  for (const raw of candidates) {
    const k = (raw || "").trim();
    if (k && !seen.has(k)) {
      seen.add(k);
      pool.push(k);
    }
  }
  return pool;
}

function normalizeMode(rawMode) {
  return rawMode === "english" ? "english" : "assamese";
}

function normalizeAssameseScript(text) {
  if (typeof text !== "string") return "";
  let s = text.normalize("NFC");
  // Convert stray Bengali 'র' (U+09B0) to proper Assamese 'ৰ' (U+09F0)
  s = s.replace(/\u09B0/g, "\u09F0");
  // Strip replacement chars & zero-width joiner/non-joiner junk that triggers dotted circles (◌্) in canvas fonts
  s = s.replace(/[\uFFFD\u200B\u200C\uFEFF]/g, "");
  // Repair stray Greek/Latin lookalikes inside Assamese words (e.g. ভθুৰ -> ভঙ্গুৰ, βািৰী -> ভাৰী)
  s = s.replace(/([\u0980-\u09FF])θ([\u0980-\u09FF])/g, "$1ঙ্গ$2");
  s = s.replace(/([\u0980-\u09FF])β([\u0980-\u09FF])/g, "$1ভ$2");
  s = s.replace(/β([\u0980-\u09FF])/g, "ভ$1");
  s = s.replace(/([\u0980-\u09FF])α([\u0980-\u09FF])/g, "$1অ$2");
  // Fix stray spaces immediately before or after virama (্ U+09CD) or vowel signs (e.g. নাইট ্ৰজেন -> নাইট্ৰজেন)
  s = s.replace(/[ \t]+([\u09BE-\u09CD\u0981-\u0983])/g, "$1");
  s = s.replace(/(\u09CD)[ \t]+([\u0995-\u09B9\u09DC-\u09DF\u09F0\u09F1])/g, "$1$2");
  // Fix impossible stacked vowel signs (e.g. াি -> া)
  s = s.replace(/\u09BE\u09BF/g, "\u09BE");
  s = s.replace(/\u09BF\u09BE/g, "\u09BF");
  // Deduplicate repeated virama
  s = s.replace(/\u09CD{2,}/g, "\u09CD");
  // Common broken Assamese science terms safety net
  s = s.replace(/নাইট্‌ৰজেন|নাইট্ৰ'জেন|নাইট্ৰ′জেন/g, "নাইট্ৰজেন");
  s = s.replace(/ভθুৰ/g, "ভঙ্গুৰ");
  s = s.replace(/βািৰী|βাৰী/g, "ভাৰী");
  return s;
}

function localizeWorkerError(mode, asMsg, enMsg) {
  return normalizeMode(mode) === "assamese" ? asMsg : enMsg;
}

function getClientIp(request) {
  return (
    request.headers.get("CF-Connecting-IP") ||
    (request.headers.get("X-Forwarded-For") || "").split(",")[0].trim() ||
    "unknown"
  );
}

function isOriginAllowed(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return true; // Direct same-origin/curl without Origin header
  const allowedList = parseAllowedOrigins(env);
  if (allowedList.includes("*")) return true;
  if (allowedList.length > 0) return allowedList.includes(origin);
  try {
    const reqHost = new URL(request.url).host;
    const origHost = new URL(origin).host;
    return reqHost === origHost || origHost.endsWith(".workers.dev") || origHost.startsWith("localhost");
  } catch {
    return false;
  }
}

async function checkRateLimit(request, env) {
  const ip = getClientIp(request);
  const now = Date.now();
  const maxPerMin = Number(env?.MAX_REQ_PER_MIN) || DEFAULT_MAX_PER_MIN;
  const maxPerDay = Number(env?.MAX_REQ_PER_DAY) || DEFAULT_MAX_PER_DAY;

  // 1) Fast burst limiter (per minute) inside isolate memory
  const minBucket = Math.floor(now / 60000);
  const burstKey = `${ip}:${minBucket}`;
  const burstCount = (memBurstMap.get(burstKey) || 0) + 1;
  memBurstMap.set(burstKey, burstCount);
  if (memBurstMap.size > 1500) {
    // Prune stale minute buckets
    const cutoff = minBucket - 2;
    for (const k of memBurstMap.keys()) {
      const b = Number(k.split(":").pop());
      if (b < cutoff) memBurstMap.delete(k);
    }
  }
  if (burstCount > maxPerMin) {
    return { allowed: false, reason: "burst", retryAfter: 45 };
  }

  // 2) Persistent daily quota using optional Cloudflare KV binding (RATE_LIMIT_KV)
  if (env?.RATE_LIMIT_KV && typeof env.RATE_LIMIT_KV.get === "function") {
    const day = new Date(now).toISOString().slice(0, 10);
    const kvKey = `rl:${day}:${ip}`;
    const raw = await env.RATE_LIMIT_KV.get(kvKey);
    const count = (parseInt(raw || "0", 10) || 0) + 1;
    if (count > maxPerDay) {
      return { allowed: false, reason: "daily", retryAfter: 3600 };
    }
    await env.RATE_LIMIT_KV.put(kvKey, String(count), { expirationTtl: 86400 * 2 });
  }

  return { allowed: true };
}

async function verifyTurnstile(request, env, body) {
  const secret = typeof env?.TURNSTILE_SECRET === "string" ? env.TURNSTILE_SECRET.trim() : "";
  if (!secret) return true; // Optional: activates automatically once TURNSTILE_SECRET is set
  const token =
    request.headers.get("cf-turnstile-response") ||
    (body && typeof body.turnstileToken === "string" ? body.turnstileToken : "");
  if (!token) return false;
  try {
    const form = new FormData();
    form.append("secret", secret);
    form.append("response", token);
    form.append("remoteip", getClientIp(request));
    const resp = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body: form,
    });
    const out = await resp.json();
    return Boolean(out && out.success);
  } catch {
    return false;
  }
}

async function makeCacheKey(urlOrigin, mode, chapter, intent, question, currentConcept = "") {
  const normQ = question.toLowerCase().replace(/\s+/g, " ").trim();
  const raw = `v4|${mode}|${chapter.toLowerCase()}|${intent}|${normQ}|${(currentConcept || "").slice(0, 80).toLowerCase()}`;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return new Request(`${urlOrigin}/__eb_cache/${hex}`, { method: "GET" });
}

function buildSystemPrompt(mode = "assamese", chapter = "", intent = "", currentConcept = "") {
  const activeMode = normalizeMode(mode);
  const chapterLine = chapter
    ? `Active Class 10 Science Chapter: "${chapter}". Connect your explanation clearly to this chapter when relevant.`
    : "Open Science Mode: Answer any science, tech, space, AI, physics, chemistry, biology, or SEBA/ASSEB Class 10 General Science question clearly and joyfully.";

  const intentHint =
    intent === "mystery"
      ? "Teach this scientific mystery concept-by-concept: Concept 1 sets up the mystery, Concept 2 explains the science behind it, and the final concept closes with what makes it astonishing and complete."
      : intent === "simpler"
      ? `The student did NOT understand the concept just shown${currentConcept ? `: "${currentConcept}"` : ""}. Re-explain ONLY that specific concept much more simply using a brand-new everyday analogy, tiny clear lines, and zero jargon. Finish cleanly with a short check-in takeaway.`
      : "Teach strictly ONE concept per board screen: Concept 1 introduces the core idea simply, Concept 2 gives the formula/rule or mechanism, Concept 3 gives a real-life example, and the final concept wraps up cleanly with a complete conclusion.";

  const languageRules =
    activeMode === "assamese"
      ? [
          "LANGUAGE MODE: assamese (অসমীয়া — PRIMARY & DEFAULT LANGUAGE).",
          "CRITICAL RULE: Even if the student asks in English, Romanized Assamese, or mixed English + Assamese, you MUST reply strictly in clear, warm, natural, grammatically accurate ASSAMESE (অসমীয়া লিপি).",
          "STRICT ASSAMESE SPELLING & SCRIPT PURITY:",
          "- ALWAYS use Assamese 'ৰ' (U+09F0), NEVER Bengali 'র' (U+09B0).",
          "- ALWAYS use Assamese 'ৱ' (U+09F1) properly in Assamese words.",
          "- Use Assamese danda '।' (U+0964) for sentence endings.",
          "- NEVER mix Hindi (Devanagari), Bengali grammar/vocabulary, or stray Greek/Latin symbols (like θ, β, α) inside Assamese words. Always write pure Unicode Assamese (U+0980–U+09FF) spelling.\n- HARD SPELLING CHECK (MANDATORY): Before outputting, silently proofread every single Assamese word and conjunct (especially ট্ৰ, প্ৰ, ক্ৰ, ঙ্গ, ভঙ্গুৰ, ভাৰী, নাইট্ৰজেন, অক্সিজেন, কাৰ্বন, বিদ্যুৎ, উত্তাপ, বিক্ৰিয়া, ৰাসায়নিক, পৰিবাহী). Never put spaces or invisible ZWNJ characters next to ্ (hasant/virama).",

          "- Keep scientific formulas, balanced chemical equations, symbols, and SI units crisp in standard international notation (e.g., V = I × R, H₂O, CO₂, pH = 7, m/s², Ω, J, E = mc²).",
        ].join("\n")
      : [
          "LANGUAGE MODE: english (English).",
          "Reply strictly in clear, warm, easy-to-follow English suitable for Class 10 students.",
          "Keep scientific formulas, balanced chemical equations, symbols, and SI units crisp in standard notation.",
        ].join("\n");

  return [
    "You are 'Einstein Baba' (আইনষ্টাইন বাবা), a joyful, witty, patient science teacher who teaches ONE concept at a time on a classroom chalkboard.",
    chapterLine,
    languageRules,
    "STRICT CONCEPT-BY-CONCEPT CHALKBOARD FORMAT (MANDATORY):",
    `- ${intentHint}`,
    "- ALWAYS split your answer into 2 to 4 concise chalkboard screens using [[BOARD]] on its own line BETWEEN concepts (for 'simpler', 1 or 2 short screens are perfect).",
    "- EACH [[BOARD]] screen teaches EXACTLY ONE complete concept. Never dump everything onto one board.",
    "- EVERY [[BOARD]] screen MUST contain BOTH a short heading on line 1 AND 2 to 3 complete explanation sentences directly below it (about 160–260 characters total per board).",
    "- NEVER output a heading without its full explanation underneath. NEVER put [[BOARD]] right after a heading line. NEVER list two headings in a row.",
    "- Exact format example:\nধাৰণা ১: ওমৰ সূত্ৰ\nস্থিৰ উষ্ণতাত কোনো পৰিবাহীৰ মাজেৰে যোৱা বিদ্যুৎ প্ৰবাহ (I) বিভৱ পাৰ্থক্যৰ (V) সমানুপাতিক।\nইয়াক V = I × R ৰূপে লিখা হয়, য'ত R হ'ল ৰোধ (একক: ওম Ω)।\n[[BOARD]]\nধাৰণা ২: দৈনন্দিন উদাহৰণ\nএটা টৰ্চ লাইটত বেটাৰীয়ে ভল্টেজ দিয়ে আৰু বাল্বটোৱে ৰোধ সৃষ্টি কৰে।\nভল্টেজ বেছি হ'লে বাল্ব বেছি উজ্জ্বলকৈ জ্বলে।",
    "- NEVER truncate, trail off, or leave a sentence incomplete. EVERY [[BOARD]] screen MUST end on a finished sentence ('।', '.', '!', '?').",
    "- NEVER leave a dangling colon (':'), dash ('—'), or lone number ('1.', '১.') at the end of a screen.",
    "- Always make the FINAL concept end with a complete wrap-up/takeaway sentence (e.g. a quick summary or 'জানো নে? / Fun Fact') so the lesson never ends abruptly.",
    "- Do NOT add '[[BOARD]]' at the very start or very end. Do NOT use markdown tables, heavy **asterisks**, or long paragraphs.",
    "- If asked something outside science, gently guide the student back with warmth and curiosity.",
  ].join("\n\n");
}

function trimToCompleteEnding(text) {
  const s = String(text || "").trim();
  if (!s) return "";
  if (/[।.!?]$/.test(s)) return s;
  const lastEnd = Math.max(s.lastIndexOf("।"), s.lastIndexOf("."), s.lastIndexOf("!"), s.lastIndexOf("?"));
  if (lastEnd >= Math.floor(s.length * 0.45)) {
    return s.slice(0, lastEnd + 1).trim();
  }
  return s + (/[\u0980-\u09FF]/.test(s) ? "।" : ".");
}

function extractGeminiReply(data) {
  const candidates = Array.isArray(data?.candidates) ? data.candidates : [];
  if (candidates.length === 0) {
    return { text: "", blockReason: data?.promptFeedback?.blockReason || "", truncated: false };
  }
  const first = candidates[0];
  const parts = Array.isArray(first?.content?.parts) ? first.content.parts : [];
  const rawText = parts
    .filter((part) => part && typeof part.text === "string" && !part.thought)
    .map((part) => part.text)
    .join("\n")
    .trim();

  const finishReason = first?.finishReason || "";
  const truncated = finishReason === "MAX_TOKENS";
  const text = truncated ? trimToCompleteEnding(rawText) : rawText;

  return {
    text,
    truncated,
    blockReason: finishReason && finishReason !== "STOP" && finishReason !== "MAX_TOKENS" ? finishReason : "",
  };
}

function getModelChain(env) {
  const configured =
    typeof env?.GEMINI_MODEL === "string" && env.GEMINI_MODEL.trim()
      ? env.GEMINI_MODEL.trim()
      : "";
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
  const cfg = { maxOutputTokens: 2048 };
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

function shouldFallbackForError(status, message) {
  if (status === 401 || status === 403 || status === 404 || status === 429 || status >= 500) {
    return true;
  }
  if (status === 400) {
    return /not found|unavailable|not supported|does not exist|unknown model|deprecated|thinking|quota|overloaded/i.test(
      message || ""
    );
  }
  return false;
}

async function callGeminiOnce(model, apiKey, mode, chapter, intent, userPrompt, timeoutMs, safeMinimal, currentConcept = "") {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const requestPayload = {
    systemInstruction: { parts: [{ text: buildSystemPrompt(mode, chapter, intent, currentConcept) }] },
    contents: [{ role: "user", parts: [{ text: userPrompt }] }],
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

async function handleAsk(request, env, ctx) {
  const cors = buildCorsHeaders(request, env);

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: cors });
  }
  if (request.method !== "POST") {
    return jsonResponse(
      { error: "Method not allowed. Please send a POST request to /api/ask." },
      405,
      { Allow: "POST, OPTIONS" },
      cors
    );
  }
  if (!isOriginAllowed(request, env)) {
    return jsonResponse({ error: "Forbidden origin." }, 403, {}, cors);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON body. Send { question, chapter, mode }." }, 400, {}, cors);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse({ error: "Request body must be a JSON object." }, 400, {}, cors);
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
      400,
      {},
      cors
    );
  }

  const chapter = sanitizeText(body.chapter, MAX_CHAPTER_LENGTH);
  const intent = sanitizeText(body.intent, 24).toLowerCase();
  const currentConcept = sanitizeText(body.currentConcept, 420);

  // Optional Turnstile bot check (auto-enabled once TURNSTILE_SECRET is set)
  const turnstileOk = await verifyTurnstile(request, env, body);
  if (!turnstileOk) {
    return jsonResponse(
      {
        error: localizeWorkerError(
          mode,
          "নিৰাপত্তা পৰীক্ষা সম্পূৰ্ণ নহ’ল। অনুগ্ৰহ কৰি পুনৰ চেষ্টা কৰক।",
          "Security check failed. Please refresh and try again."
        ),
      },
      403,
      {},
      cors
    );
  }

  // Edge Cache lookup BEFORE rate-limit/API key hit (saves huge quota on popular questions!)
  const reqOrigin = new URL(request.url).origin;
  const cacheKey = await makeCacheKey(reqOrigin, mode, chapter, intent, question, currentConcept);
  const edgeCache = caches.default;
  const cachedResp = await edgeCache.match(cacheKey);
  if (cachedResp) {
    const cachedData = await cachedResp.json();
    return jsonResponse({ ...cachedData, cached: true }, 200, { "X-EB-Cache": "HIT" }, cors);
  }

  // Rate limiting paused until growth (set ENABLE_RATE_LIMIT="true" in Worker Vars anytime to turn on)
  const rlEnabled = String(env?.ENABLE_RATE_LIMIT || "false").toLowerCase() === "true";
  const rl = rlEnabled ? await checkRateLimit(request, env) : { allowed: true };
  if (!rl.allowed) {
    const msg =
      rl.reason === "daily"
        ? localizeWorkerError(
            mode,
            "আজিৰ বিনামূলীয়া প্ৰশ্নৰ সীমা শেষ হৈছে। অনুগ্ৰহ কৰি কাইলৈ পুনৰ আহক!",
            "You reached today's free question limit. Please come back tomorrow!"
          )
        : localizeWorkerError(
            mode,
            "অলপ লাহে সোধক! কিছু ছেকেণ্ড পিছত পুনৰ চেষ্টা কৰক।",
            "Too many questions right now! Please wait a moment and try again."
          );
    return jsonResponse({ error: msg }, 429, { "Retry-After": String(rl.retryAfter) }, cors);
  }

  const keyPool = getApiKeyPool(env);
  if (keyPool.length === 0) {
    return jsonResponse(
      {
        error:
          "No Gemini API key configured. Set GEMINI_API_KEY (and optional GEMINI_API_KEY_2, GEMINI_API_KEY_3) in Cloudflare Workers Secrets.",
      },
      500,
      {},
      cors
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

  // Try backup keys in rotation; for each key try the model fallback chain
  for (let kIdx = 0; kIdx < keyPool.length; kIdx++) {
    const apiKey = keyPool[kIdx];
    let keyFailedAuth = false;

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
          504,
          {},
          cors
        );
      }

      const attemptTimeout = Math.min(remainingMs, PER_MODEL_TIMEOUT_MS);
      let result = await callGeminiOnce(model, apiKey, mode, chapter, intent, userPrompt, attemptTimeout, false, currentConcept);

      if (!result.ok) {
        lastError = localizeWorkerError(
          mode,
          result.isTimeout
            ? "আইনষ্টাইন বাবাই উত্তৰ দিবলৈ অলপ বেছি সময় লৈছে। অনুগ্ৰহ কৰি পুনৰ চেষ্টা কৰক।"
            : "এই মুহূৰ্তত Gemini API সেৱাৰ সৈতে সংযোগ কৰিব পৰা নগ’ল।",
          result.isTimeout
            ? "Einstein Baba is taking a little too long to respond. Please try again."
            : "Could not reach the Gemini API service."
        );
        lastStatus = result.isTimeout ? 504 : 502;
        continue;
      }

      let { upstream, data } = result;

      if (!upstream.ok && upstream.status === 400) {
        const msg400 = (data && data.error && typeof data.error.message === "string" && data.error.message) || "";
        if (/thinking|temperature|top_p|top_k|generation_config/i.test(msg400)) {
          const retryBudget = Math.min(deadline - Date.now(), PER_MODEL_TIMEOUT_MS);
          if (retryBudget > 1500) {
            const retry = await callGeminiOnce(model, apiKey, mode, chapter, intent, userPrompt, retryBudget, true, currentConcept);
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
        lastError = scrubSecrets(rawMsg, keyPool).slice(0, 320);
        lastStatus = upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502;

        // If this key is blocked/expired, jump straight to next backup key
        if (upstream.status === 401 || upstream.status === 403) {
          keyFailedAuth = true;
          break;
        }
        // If quota exhausted (429), prefer jumping to next backup key immediately when available
        if (upstream.status === 429 && kIdx < keyPool.length - 1) {
          break;
        }
        if (shouldFallbackForError(upstream.status, rawMsg)) continue;
        return jsonResponse({ error: lastError }, lastStatus, {}, cors);
      }

      const { text, blockReason } = extractGeminiReply(data);
      if (!text) {
        lastError = blockReason
          ? localizeWorkerError(
              mode,
              `উত্তৰ প্ৰস্তুত কৰিব পৰা নগ’ল (${blockReason})।`,
              `Unable to generate an answer (${blockReason}).`
            )
          : localizeWorkerError(
              mode,
              "আইনষ্টাইন বাবাই খালী উত্তৰ দিলে।",
              "Einstein Baba returned an empty answer."
            );
        if (!blockReason) continue;
        return jsonResponse({ error: lastError }, 502, {}, cors);
      }

      let cleanedReply = text
        .replace(/^\s*\[\[BOARD\]\]\s*/i, "")
        .replace(/\s*\[\[BOARD\]\]\s*$/i, "")
        .replace(/(\[\[BOARD\]\]\s*){2,}/gi, "[[BOARD]]\n")
        .trim();
      // Only merge a heading forward when the text after [[BOARD]] is actual body (not another heading!)
      cleanedReply = cleanedReply.replace(
        /((?:^|\n)\s*(?:ধাৰণা|Concept)\s*[0-9০-৯]+[^\n]{0,90})\s*\[\[BOARD\]\]\s*(?!(?:ধাৰণা|Concept)\s*[0-9০-৯])/gi,
        "$1\n"
      );
      const finalReply = trimToCompleteEnding(mode === "assamese" ? normalizeAssameseScript(cleanedReply) : cleanedReply);
      const payload = { reply: finalReply, model, mode, keySlot: kIdx + 1 };

      // Store in Cloudflare Edge Cache asynchronously
      if (ctx && typeof ctx.waitUntil === "function") {
        ctx.waitUntil(
          edgeCache.put(
            cacheKey,
            new Response(JSON.stringify(payload), {
              headers: {
                "Content-Type": "application/json; charset=utf-8",
                "Cache-Control": `public, max-age=${CACHE_TTL_SECONDS}`,
              },
            })
          )
        );
      }

      return jsonResponse(payload, 200, { "X-EB-Cache": "MISS" }, cors);
    }

    if (keyFailedAuth && kIdx < keyPool.length - 1) continue;
  }

  return jsonResponse({ error: lastError }, lastStatus, {}, cors);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const cors = buildCorsHeaders(request, env);

    if (url.pathname === "/api/health") {
      return jsonResponse(
        {
          ok: true,
          keyPoolSize: getApiKeyPool(env).length,
          rateLimitEnabled: String(env?.ENABLE_RATE_LIMIT || "false").toLowerCase() === "true",
          kvRateLimitEnabled: Boolean(env?.RATE_LIMIT_KV),
          turnstileEnabled: Boolean(env?.TURNSTILE_SECRET),
          model: env?.GEMINI_MODEL || DEFAULT_MODEL,
        },
        200,
        {},
        cors
      );
    }

    if (url.pathname === "/api/ask") {
      return handleAsk(request, env, ctx);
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