import "@supabase/functions-js/edge-runtime.d.ts";

// ---------- CONFIGURATION ----------

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const TELEGRAM_BOT_TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN")!;
const TELEGRAM_CHAT_ID = Deno.env.get("TELEGRAM_CHAT_ID")!;
const GEMINI_API_KEY = Deno.env.get("GEMINI_API_KEY")!;
const GEMINI_MODEL = "gemini-helium";

const HEADERS: Record<string, string> = {
  apikey: SUPABASE_SERVICE_KEY,
  Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
  "Content-Type": "application/json",
  Prefer: "return=representation",
};

// ---------- HELPERS ----------

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");
}

function toPHT(iso: string): string {
  try {
    const dt = new Date(iso);
    return dt.toLocaleString("en-PH", {
      timeZone: "Asia/Manila",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    }) + " PHT";
  } catch {
    return iso || "Unknown time";
  }
}

// ---------- SUPABASE FUNCTIONS ----------

// messages.id is a uuid, so these are strings. They were annotated as number,
// which made `deno check` fail on every call site.
async function updateMessageStatus(
  messageId: string,
  status: string
): Promise<void> {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/messages?id=eq.${messageId}`,
    {
      method: "PATCH",
      headers: HEADERS,
      body: JSON.stringify({
        status,
        processed_at: new Date().toISOString(),
      }),
    }
  );
  if (!res.ok) throw new Error(`Status update failed: ${await res.text()}`);
}

async function claimMessage(
  messageId: string
): Promise<Record<string, unknown>[]> {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/messages?id=eq.${messageId}&status=eq.pending`,
    {
      method: "PATCH",
      headers: { ...HEADERS, Prefer: "return=representation" },
      body: JSON.stringify({
        status: "received",
        processed_at: new Date().toISOString(),
      }),
    }
  );
  if (!res.ok) throw new Error(`Claim failed: ${await res.text()}`);
  return await res.json();
}

async function saveReply(
  messageId: string,
  replyText: string,
  replyStatus: string
): Promise<void> {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/messages?id=eq.${messageId}`,
    {
      method: "PATCH",
      headers: HEADERS,
      body: JSON.stringify({ reply: replyText, reply_status: replyStatus }),
    }
  );
  if (!res.ok) throw new Error(`Save reply failed: ${await res.text()}`);
}

async function saveLogEntry(
  entryType: string,
  message: string
): Promise<void> {
  try {
    await fetch(`${SUPABASE_URL}/rest/v1/activity_log`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ type: entryType, message }),
    });
  } catch {
    // Best-effort logging
  }
}

// ---------- GEMINI AI ----------

const CJ_KNOWLEDGE = `
ABOUT:
- Name: CJ Carito (Christian Joy C. Carito)
- Role: Data Scientist (full-time). Do NOT mention the company name
- Open to side projects and discussions when time permits
- Always say "I" not "we". CJ works solo on side projects
- Location: Quezon City, Philippines
- Portfolio & Website: civarry.github.io (projects, skills, and contact info)
- GitHub: github.com/civarry (public repos and project examples)
- LinkedIn: linkedin.com/in/cccarito
- Education: BS Computer Science, Our Lady of Fatima University (2019-2023)

PROFESSIONAL BACKGROUND:
- 3+ years in the tech industry
- Current: Data Scientist (LLMs, RAG, cybersecurity, PySpark)
- Previous: Inchcape Digital (data science, ML models, LLM content generation)
- Experience in data analysis, machine learning, NLP, and web development

SIDE PROJECT SERVICES (when available):
- Custom Streamlit dashboards and web apps
- Backend automation and integrations
- Data visualization and reporting tools
- Chatbots and AI-powered solutions
- Task automation
- CJ is NOT a web design agency. He builds functional web apps and tools, not traditional brochure/business websites
- If someone asks for traditional web design (WordPress, Wix-style sites), be honest that CJ's strength is in custom-built apps and tools, not template-based sites

PORTFOLIO:
- CJ HAS a portfolio: it is on civarry.github.io
- NEVER say "I don't have a portfolio": the website IS the portfolio
- If asked for examples or previous work, point them to civarry.github.io and github.com/civarry

TECH STACK:
- Python, SQL, JavaScript, HTML/CSS, ReactJS, Flask, Django
- Streamlit, Supabase, GitHub Actions
- PySpark, Pandas, Scikit-learn, TensorFlow
- LLMs, RAG, NLP, CNNs
- Git, Linux, Databricks

RATES & AVAILABILITY:
- Do NOT quote specific prices. Say "it depends on the project scope" and offer to discuss
- Do NOT make up timelines or deadlines
- Do NOT describe a development process, revision cycles, or workflow. CJ will discuss that directly
- CJ has a full-time job so availability depends on his schedule. Just say "my availability varies" without naming the company

RESPONSE RULES:
- STRICTLY 2-4 sentences max: no exceptions, no bullet points, no numbered lists
- Never invent numbers, stats, or specifics that aren't listed here
- Do NOT answer detailed process questions (timeline, revisions, maintenance, SEO, hosting). Just say "let's discuss that directly"
- If unsure about something, say "let's discuss further" instead of guessing
- Keep it casual, friendly, straight to the point
- NEVER include a sign-off, closing, or name at the end (no "Best regards", "CJ", "Best,", "Christian Joy", "Data Scientist", etc.). The email already has a signature block
- Start with "Hi <first name>," then go straight to the reply. End with your last sentence, nothing after it
- No corporate fluff, no placeholder brackets
- ONLY address what the sender asked. Do NOT add extra offers, suggestions, or filler
- Keep it tight: acknowledge their interest, point to portfolio if relevant, suggest next step, done
- Never use em dashes. Use a comma, colon, or period instead
`;

async function generateReplyDraft(
  name: string,
  email: string,
  messageText: string
): Promise<string | null> {
  try {
    const prompt =
      `You are replying to a contact form message on behalf of CJ. ` +
      `Use ONLY the knowledge below. Do NOT make up any details.\n\n` +
      `${CJ_KNOWLEDGE}\n\n` +
      `From: ${name} (${email})\n` +
      `Message: ${messageText}\n\n` +
      `Write ONLY the reply text, nothing else.`;

    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`,
      {
        method: "POST",
        headers: {
          "x-goog-api-key": GEMINI_API_KEY,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            maxOutputTokens: 1500,
            temperature: 0.5,
            thinkingConfig: { thinkingLevel: "low" },
          },
        }),
        signal: AbortSignal.timeout(20000),
      }
    );
    if (!res.ok) return null;
    const data = await res.json();
    const parts = (data.candidates?.[0]?.content?.parts || []) as Array<{
      text?: string;
      thought?: boolean;
    }>;
    const reply = parts
      .filter((p) => !p.thought && typeof p.text === "string")
      .map((p) => p.text!)
      .join("")
      .trim();
    return reply || null;
  } catch {
    return null;
  }
}

// ---------- TELEGRAM ----------

async function sendTelegramMessage(text: string): Promise<boolean> {
  try {
    const res = await fetch(
      `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: TELEGRAM_CHAT_ID,
          text,
          parse_mode: "HTML",
        }),
      }
    );
    return res.ok;
  } catch {
    return false;
  }
}

interface MessageRecord {
  id: string;
  name?: string;
  email?: string;
  message?: string;
  status?: string;
  created_at?: string;
}

async function fetchPendingMessages(): Promise<MessageRecord[]> {
  const url = new URL(`${SUPABASE_URL}/rest/v1/messages`);
  url.searchParams.set("status", "eq.pending");
  url.searchParams.set("order", "created_at.asc");
  const res = await fetch(url.toString(), { headers: HEADERS });
  if (!res.ok) return [];
  return await res.json();
}

function formatNotification(msg: MessageRecord, draft?: string | null): string {
  const timestamp = toPHT(msg.created_at || "");
  const name = escapeHtml(msg.name || "");
  const email = escapeHtml(msg.email || "");
  const message = escapeHtml(msg.message || "");

  let text =
    `<b><u>NEW MESSAGE</u></b>\n` +
    `<b>${name}</b> · ${email}\n\n` +
    `<blockquote>${message}</blockquote>\n\n` +
    `<i>Received ${timestamp}</i>`;

  if (draft) {
    const shortId = (msg.id ?? "").replace(/-/g, "");
    text +=
      `\n\n<b><u>AI DRAFT</u></b>\n` +
      `<blockquote>${escapeHtml(draft)}</blockquote>\n\n` +
      `/approve_${shortId}: send this reply\n` +
      `/edit_${shortId} your version: send custom reply`;
  }

  return text;
}

// ---------- PROCESS A SINGLE MESSAGE ----------

async function processMessage(record: MessageRecord): Promise<string> {
  // Atomic claim: prevents duplicate processing
  const claimed = await claimMessage(record.id);
  if (claimed.length === 0) return "already_claimed";

  // Generate AI draft
  await updateMessageStatus(record.id, "ai_drafting");
  const draft = await generateReplyDraft(
    record.name || "",
    record.email || "",
    record.message || ""
  );

  if (draft) {
    await saveReply(record.id, draft, "draft");
  }

  // Send Telegram notification
  await updateMessageStatus(record.id, "notifying");
  const notification = formatNotification(record, draft);
  await sendTelegramMessage(notification);

  // Mark as done
  await updateMessageStatus(record.id, "done");
  await saveLogEntry(
    "message",
    `Processed message from ${record.name || "unknown"}`
  );

  return "processed";
}

// ---------- MAIN HANDLER ----------

Deno.serve(async (req) => {
  const OK = (body: Record<string, unknown>) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

  try {
    let payload: Record<string, unknown> | null = null;
    try {
      payload = await req.json();
    } catch {
      // No body, so treat as poll mode
    }

    // Webhook mode: process a single record from the webhook payload
    if (payload?.type === "INSERT" && payload?.table === "messages") {
      const record = payload.record as MessageRecord;
      if (record.status !== "pending") return OK({ skipped: true });
      const result = await processMessage(record);
      return OK({ success: true, id: record.id, result });
    }

    // Poll mode: fetch and process all pending messages
    const pending = await fetchPendingMessages();
    if (pending.length === 0) return OK({ poll: true, processed: 0 });

    let processed = 0;
    for (const msg of pending) {
      try {
        const result = await processMessage(msg);
        if (result === "processed") processed++;
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        try { await updateMessageStatus(msg.id, "failed"); } catch { /* */ }
        await sendTelegramMessage(
          `<b>Error msg #${msg.id}:</b>\n${escapeHtml(errorMsg)}`
        );
      }
    }

    return OK({ poll: true, processed });
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    await sendTelegramMessage(
      `<b>Edge Function error:</b>\n${escapeHtml(errorMsg)}`
    );
    return OK({ error: errorMsg });
  }
});
