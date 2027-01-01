export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type"
        }
      });
    }

    if (url.pathname === "/api/ask" && request.method === "POST") {
      try {
        const { question = "", chapter = "Chapter 1", mode = "assamese_script" } = await request.json();
        const apiKey = env.GEMINI_API_KEY;
        const model = env.GEMINI_MODEL || "gemini-4-hydrogen";

        if (!apiKey) {
          return Response.json({ error: "Missing GEMINI_API_KEY secret" }, { status: 500 });
        }

        const languageInstruction =
          mode === "assamese_roman"
            ? "Write ONLY in clear Romanized Assamese (Assamese words in Latin script) suitable for Class 10 students."
            : "Write STRICTLY in pure, natural Assam Assamese script (অসমীয়া) used in ASSEB/SEBA Class 10 Science textbooks. Use proper Assamese letters (ৰ, ৱ) and NEVER mix Bengali (র, য) or Hindi wording.";

        const systemPrompt = `You are Assamese Einstein Baba, a warm, encouraging Class 10 Science tutor for Assam students. ${languageInstruction} Keep explanations concise, accurate, and easy to read aloud.`;

        const geminiRes = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [
                {
                  role: "user",
                  parts: [{ text: `${systemPrompt}\n\nChapter: ${chapter}\nQuestion: ${question}` }]
                }
              ]
            })
          }
        );

        const data = await geminiRes.json();
        const reply =
          data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ||
          "ক্ষমা কৰিব, এই প্ৰশ্নৰ উত্তৰ এতিয়া দিব পৰা নগ'ল।";

        return Response.json(
          { reply },
          { headers: { "Access-Control-Allow-Origin": "*" } }
        );
      } catch (err) {
        return Response.json(
          { error: err?.message || "Failed to generate reply" },
          { status: 500, headers: { "Access-Control-Allow-Origin": "*" } }
        );
      }
    }

    return env.ASSETS.fetch(request);
  }
};
