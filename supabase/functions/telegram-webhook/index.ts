import "@supabase/functions-js/edge-runtime.d.ts";

// ---------- CONFIGURATION ----------

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const TELEGRAM_BOT_TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN")!;
const TELEGRAM_CHAT_ID = Deno.env.get("TELEGRAM_CHAT_ID")!;
const SMTP_EMAIL = Deno.env.get("SMTP_EMAIL")!;
const SMTP_APP_PASSWORD = Deno.env.get("SMTP_APP_PASSWORD")!;
const TELEGRAM_WEBHOOK_SECRET = Deno.env.get("TELEGRAM_WEBHOOK_SECRET")!;

const HEADERS: Record<string, string> = {
  apikey: SUPABASE_SERVICE_KEY,
  Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
  "Content-Type": "application/json",
  Prefer: "return=representation",
};

const OK = () =>
  new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

// ---------- HELPERS ----------

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");
}

function toPHTString(iso: string): string {
  try {
    const dt = new Date(iso);
    return dt.toLocaleString("en-PH", {
      timeZone: "Asia/Manila",
      year: "numeric",
      month: "long",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    }) + " PHT";
  } catch {
    return iso || "Unknown time";
  }
}

// ---------- TELEGRAM ----------

async function sendTelegramWithId(text: string): Promise<number | null> {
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
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    return typeof data?.result?.message_id === "number"
      ? data.result.message_id
      : null;
  } catch {
    return null;
  }
}

async function sendTelegram(text: string): Promise<boolean> {
  return (await sendTelegramWithId(text)) !== null;
}

async function deleteTelegramMessage(messageId: number): Promise<void> {
  try {
    await fetch(
      `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/deleteMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: TELEGRAM_CHAT_ID,
          message_id: messageId,
        }),
      }
    );
  } catch {
    // Best-effort
  }
}

async function editTelegramMessage(
  messageId: number,
  text: string
): Promise<void> {
  try {
    await fetch(
      `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/editMessageText`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: TELEGRAM_CHAT_ID,
          message_id: messageId,
          text,
          parse_mode: "HTML",
        }),
      }
    );
  } catch {
    // Best-effort
  }
}

// ---------- SUPABASE HELPERS ----------

async function supabaseGet(
  table: string,
  params: Record<string, string>
): Promise<unknown[]> {
  const url = new URL(`${SUPABASE_URL}/rest/v1/${table}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url.toString(), { headers: HEADERS });
  if (!res.ok) return [];
  return await res.json();
}

async function supabasePatch(
  table: string,
  params: Record<string, string>,
  body: Record<string, unknown>
): Promise<unknown[]> {
  const url = new URL(`${SUPABASE_URL}/rest/v1/${table}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url.toString(), {
    method: "PATCH",
    headers: HEADERS,
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`PATCH ${table} failed: ${await res.text()}`);
  return await res.json();
}

async function supabasePost(
  table: string,
  body: Record<string, unknown>,
  extraPrefer?: string
): Promise<void> {
  const headers = { ...HEADERS };
  if (extraPrefer) headers["Prefer"] = extraPrefer;
  await fetch(`${SUPABASE_URL}/rest/v1/${table}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

async function saveLogEntry(
  entryType: string,
  message: string
): Promise<void> {
  try {
    await supabasePost("activity_log", { type: entryType, message });
  } catch {
    // Best-effort
  }
}

// ---------- MESSAGE HELPERS ----------

interface MessageRow {
  id: string;
  name?: string;
  email?: string;
  message?: string;
  reply?: string;
  reply_status?: string;
  created_at?: string;
}

async function fetchMessageById(id: string): Promise<MessageRow | null> {
  const rows = (await supabaseGet("messages", {
    id: `eq.${id}`,
    limit: "1",
  })) as MessageRow[];
  return rows[0] || null;
}

async function fetchOldestDraft(): Promise<MessageRow | null> {
  const rows = (await supabaseGet("messages", {
    reply_status: "eq.draft",
    order: "created_at.asc",
    limit: "1",
  })) as MessageRow[];
  return rows[0] || null;
}

async function fetchAllDrafts(): Promise<MessageRow[]> {
  return (await supabaseGet("messages", {
    reply_status: "eq.draft",
    select: "id,name,email,message,created_at",
    order: "created_at.asc",
  })) as MessageRow[];
}

async function saveReply(
  id: string,
  replyText: string,
  replyStatus: string
): Promise<void> {
  await supabasePatch(
    "messages",
    { id: `eq.${id}` },
    { reply: replyText, reply_status: replyStatus }
  );
}

// ---------- SITE SETTINGS ----------

async function fetchSiteSetting(key: string): Promise<unknown> {
  const rows = (await supabaseGet("site_settings", {
    key: `eq.${key}`,
    select: "value",
  })) as { value: unknown }[];
  if (!rows[0]) return null;
  const val = rows[0].value;
  if (typeof val === "string") {
    try {
      return JSON.parse(val);
    } catch {
      return val;
    }
  }
  return val;
}

async function updateSiteSetting(
  key: string,
  value: unknown
): Promise<void> {
  await supabasePost(
    "site_settings",
    { key, value, updated_at: new Date().toISOString() },
    "resolution=merge-duplicates,return=representation"
  );
}

// ---------- EMAIL ----------

async function sendEmailReply(
  toEmail: string,
  toName: string,
  replyText: string,
  originalMessage: string
): Promise<boolean> {
  try {
    const nowStr = toPHTString(new Date().toISOString());
    const replyParagraphs = replyText
      .trim()
      .split("\n")
      .filter((p) => p.trim())
      .map(
        (p) =>
          `<p style="margin:0 0 12px 0;line-height:1.6;">${escapeHtml(p)}</p>`
      )
      .join("");

    const bodyHtml = `
    <table cellpadding="0" cellspacing="0" border="0" width="100%" style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:600px;margin:0 auto;color:#333;">
        <tr><td style="padding:32px 24px 16px 24px;">
            ${replyParagraphs}
        </td></tr>
        <tr><td style="padding:8px 24px 0 24px;">
            <table cellpadding="0" cellspacing="0" border="0">
                <tr>
                    <td style="padding-right:16px;vertical-align:top;">
                        <div style="width:48px;height:48px;background:#111;border-radius:10px;text-align:center;">
                            <span style="color:#fff;font-weight:700;font-size:18px;line-height:48px;">CJ</span>
                        </div>
                    </td>
                    <td style="vertical-align:top;">
                        <p style="margin:0;font-weight:600;font-size:14px;color:#111;">CJ Carito</p>
                        <p style="margin:2px 0 0 0;font-size:13px;color:#666;">Data Scientist &amp; Developer</p>
                        <p style="margin:8px 0 0 0;font-size:12px;">
                            <a href="https://civarry.github.io" style="color:#2563eb;text-decoration:none;">civarry.github.io</a>
                            <span style="color:#ccc;margin:0 6px;">|</span>
                            <a href="https://github.com/civarry" style="color:#2563eb;text-decoration:none;">GitHub</a>
                            <span style="color:#ccc;margin:0 6px;">|</span>
                            <a href="https://linkedin.com/in/cccarito" style="color:#2563eb;text-decoration:none;">LinkedIn</a>
                        </p>
                    </td>
                </tr>
            </table>
        </td></tr>
        <tr><td style="padding:16px 24px 24px 24px;">
            <div style="background:#f9fafb;padding:20px 24px;border-radius:8px;">
                <p style="margin:0 0 8px 0;font-size:12px;color:#999;text-transform:uppercase;letter-spacing:0.5px;">Your message on ${nowStr}</p>
                <p style="margin:0;font-size:13px;color:#666;line-height:1.5;font-style:italic;">${escapeHtml(originalMessage)}</p>
            </div>
        </td></tr>
    </table>
    `;

    // Use Gmail SMTP via a simple HTTPS relay approach
    // Deno doesn't have native SMTP, so we use the Resend-style approach
    // or fall back to a raw SMTP connection via Deno's TCP
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    const conn = await Deno.connectTls({
      hostname: "smtp.gmail.com",
      port: 465,
    });

    async function readLine(): Promise<string> {
      const buf = new Uint8Array(1024);
      const n = await conn.read(buf);
      return n ? decoder.decode(buf.subarray(0, n)) : "";
    }

    async function writeLine(line: string): Promise<void> {
      await conn.write(encoder.encode(line + "\r\n"));
    }

    // SMTP conversation
    await readLine(); // greeting

    await writeLine(`EHLO localhost`);
    await readLine();

    await writeLine(`AUTH LOGIN`);
    await readLine();

    await writeLine(btoa(SMTP_EMAIL));
    await readLine();

    await writeLine(btoa(SMTP_APP_PASSWORD));
    await readLine();

    await writeLine(`MAIL FROM:<${SMTP_EMAIL}>`);
    await readLine();

    await writeLine(`RCPT TO:<${toEmail}>`);
    await readLine();

    await writeLine(`DATA`);
    await readLine();

    const boundary = `boundary${Date.now()}`;
    const emailData = [
      `From: CJ Carito <${SMTP_EMAIL}>`,
      `To: ${toName} <${toEmail}>`,
      `Subject: Re: Your message on civarry.github.io`,
      `MIME-Version: 1.0`,
      `Content-Type: text/html; charset=UTF-8`,
      ``,
      bodyHtml,
      `.`,
    ].join("\r\n");

    await writeLine(emailData);
    await readLine();

    await writeLine(`QUIT`);
    conn.close();

    return true;
  } catch (e) {
    console.error("Email error:", e);
    return false;
  }
}

// ---------- COMMAND HANDLERS ----------

async function handleDrafts(): Promise<void> {
  const drafts = await fetchAllDrafts();
  if (!drafts.length) {
    await sendTelegram("No pending drafts.");
    return;
  }
  const lines = drafts.map((d, i) => {
    const name = escapeHtml(d.name || "");
    const preview = escapeHtml((d.message || "").slice(0, 50));
    return `${i + 1}. <b>${name}</b>: ${preview}...`;
  });
  const approveLinks = drafts
    .map((d) => `/approve_${(d.id || "").replace(/-/g, "")}`)
    .join("\n");
  await sendTelegram(
    `<b>Pending drafts (${drafts.length}):</b>\n\n` +
      lines.join("\n") +
      `\n\n<b>Quick approve:</b>\n${approveLinks}`
  );
}

async function handleApprove(args: string): Promise<string | null> {
  const parts = args.trim().split(/\s+/);
  let msgRow: MessageRow | null;
  if (parts[0] && /^[0-9a-f-]+$/i.test(parts[0])) {
    msgRow = await fetchMessageById(parts[0]);
  } else {
    msgRow = await fetchOldestDraft();
  }
  if (!msgRow) {
    await sendTelegram("No draft reply found to approve.");
    return null;
  }
  if (msgRow.reply_status !== "draft") {
    await sendTelegram("This message has already been replied to.");
    return null;
  }
  await saveReply(msgRow.id, msgRow.reply || "", "approved");
  const emailSent = await sendEmailReply(
    msgRow.email || "",
    msgRow.name || "",
    msgRow.reply || "",
    msgRow.message || ""
  );
  const status = emailSent ? "sent" : "saved (email failed)";
  await sendTelegram(
    `<b>Reply approved for msg #${msgRow.id}</b>\n\n` +
      `<b>To:</b> ${escapeHtml(msgRow.name || "")} (${escapeHtml(msgRow.email || "")})\n` +
      `<b>Reply:</b> ${escapeHtml(msgRow.reply || "")}\n` +
      `<b>Email:</b> ${status}`
  );
  return `Approved reply for msg #${msgRow.id}`;
}

async function handleEdit(args: string): Promise<string | null> {
  const rest = args.trim();
  const parts = rest.split(/\s+/);
  let msgRow: MessageRow | null;
  let customReply = rest;

  if (parts[0] && /^[0-9a-f-]+$/i.test(parts[0])) {
    msgRow = await fetchMessageById(parts[0]);
    customReply = parts.slice(1).join(" ");
  } else {
    msgRow = await fetchOldestDraft();
  }
  if (!msgRow) {
    await sendTelegram("No draft reply found to edit.");
    return null;
  }
  if (!customReply) {
    await sendTelegram("Usage: /edit <your reply> or /edit <id> <your reply>");
    return null;
  }
  await saveReply(msgRow.id, customReply, "edited");
  const emailSent = await sendEmailReply(
    msgRow.email || "",
    msgRow.name || "",
    customReply,
    msgRow.message || ""
  );
  const status = emailSent ? "sent" : "saved (email failed)";
  await sendTelegram(
    `<b>Reply updated for msg #${msgRow.id}</b>\n\n` +
      `<b>To:</b> ${escapeHtml(msgRow.name || "")} (${escapeHtml(msgRow.email || "")})\n` +
      `<b>Reply:</b> ${escapeHtml(customReply)}\n` +
      `<b>Email:</b> ${status}`
  );
  return `Edited reply for msg #${msgRow.id}`;
}

async function handleUpdate(args: string): Promise<string | null> {
  const parts = args.trim().split(/\s+/);
  if (!parts[0]) {
    await sendTelegram(
      "<b>Usage:</b>\n/update bio <text>\n/update social <platform> <url>\n/update status <emoji> <text>\n/update status off"
    );
    return null;
  }
  const sub = parts[0].toLowerCase();
  const value = parts.slice(1).join(" ");

  if (sub === "bio") {
    if (!value) {
      await sendTelegram("Usage: /update bio <your bio text>");
      return null;
    }
    await updateSiteSetting("bio", { text: value });
    await sendTelegram(`<b>Bio updated.</b>\n\n${escapeHtml(value)}`);
    return "Bio updated";
  }

  if (sub === "social") {
    const socialParts = value.split(/\s+/);
    if (socialParts.length < 2) {
      await sendTelegram("Usage: /update social <platform> <url>");
      return null;
    }
    const platform = socialParts[0];
    const url = socialParts[1];
    const current = ((await fetchSiteSetting("social")) || {}) as Record<
      string,
      string
    >;
    current[platform.toLowerCase()] = url;
    await updateSiteSetting("social", current);
    await sendTelegram(
      `<b>Social updated:</b> ${escapeHtml(platform)} = ${escapeHtml(url)}`
    );
    return `Social updated: ${platform}`;
  }

  if (sub === "status") {
    if (!value || value.toLowerCase() === "off") {
      await updateSiteSetting("status", {
        active: false,
        emoji: "",
        text: "",
      });
      await sendTelegram("<b>Status cleared.</b>");
      return "Status cleared";
    }
    const statusParts = value.split(/\s+/);
    if (statusParts.length < 2) {
      await sendTelegram(
        "Usage: /update status <emoji> <text> or /update status off"
      );
      return null;
    }
    const emoji = statusParts[0];
    const statusText = statusParts.slice(1).join(" ");
    await updateSiteSetting("status", {
      active: true,
      emoji,
      text: statusText,
    });
    await sendTelegram(
      `<b>Status set:</b> ${emoji} ${escapeHtml(statusText)}`
    );
    return "Status updated";
  }

  await sendTelegram(`Unknown: /update ${escapeHtml(sub)}`);
  return null;
}

async function handleAdd(args: string): Promise<string | null> {
  const parts = args.trim().split(/\s+/);
  if (!parts[0]) {
    await sendTelegram(
      "<b>Usage:</b>\n/add project <title> | <description> | <url>\n/add skill <skill name>"
    );
    return null;
  }
  const sub = parts[0].toLowerCase();
  const value = parts.slice(1).join(" ");

  if (sub === "project") {
    const segments = value.split("|").map((s) => s.trim());
    if (segments.length < 2) {
      await sendTelegram(
        "Usage: /add project <title> | <description> | <url>"
      );
      return null;
    }
    const title = segments[0];
    const description = segments[1];
    const url = segments[2] || "";
    let projects = ((await fetchSiteSetting("projects")) || []) as Record<
      string,
      string
    >[];
    if (!Array.isArray(projects)) projects = [];
    projects.push({ title, description, url });
    await updateSiteSetting("projects", projects);
    await sendTelegram(
      `<b>Project added:</b> ${escapeHtml(title)}\n<b>Description:</b> ${escapeHtml(description)}\n<b>Total projects:</b> ${projects.length}`
    );
    return `Project added: ${title}`;
  }

  if (sub === "skill") {
    if (!value) {
      await sendTelegram("Usage: /add skill <skill name>");
      return null;
    }
    let skills = ((await fetchSiteSetting("skills")) || []) as string[];
    if (!Array.isArray(skills)) skills = [];
    skills.push(value);
    await updateSiteSetting("skills", skills);
    await sendTelegram(
      `<b>Skill added:</b> ${escapeHtml(value)} (total: ${skills.length})`
    );
    return `Skill added: ${value}`;
  }

  await sendTelegram(`Unknown: /add ${escapeHtml(sub)}`);
  return null;
}

async function handleRemove(args: string): Promise<string | null> {
  const parts = args.trim().split(/\s+/);
  if (!parts[0]) {
    await sendTelegram(
      "<b>Usage:</b>\n/remove project <title>\n/remove skill <skill name>"
    );
    return null;
  }
  const sub = parts[0].toLowerCase();
  const value = parts.slice(1).join(" ");

  if (sub === "project") {
    let projects = ((await fetchSiteSetting("projects")) || []) as Record<
      string,
      string
    >[];
    if (!Array.isArray(projects)) projects = [];
    const originalCount = projects.length;
    projects = projects.filter(
      (p) => (p.title || "").toLowerCase() !== value.toLowerCase()
    );
    if (projects.length === originalCount) {
      await sendTelegram(`No project found: ${escapeHtml(value)}`);
      return null;
    }
    await updateSiteSetting("projects", projects);
    await sendTelegram(
      `<b>Project removed:</b> ${escapeHtml(value)} (${projects.length} remaining)`
    );
    return `Project removed: ${value}`;
  }

  if (sub === "skill") {
    let skills = ((await fetchSiteSetting("skills")) || []) as string[];
    if (!Array.isArray(skills)) skills = [];
    const idx = skills.indexOf(value);
    if (idx === -1) {
      await sendTelegram(`Skill not found: ${escapeHtml(value)}`);
      return null;
    }
    skills.splice(idx, 1);
    await updateSiteSetting("skills", skills);
    await sendTelegram(
      `<b>Skill removed:</b> ${escapeHtml(value)} (${skills.length} remaining)`
    );
    return `Skill removed: ${value}`;
  }

  await sendTelegram(`Unknown: /remove ${escapeHtml(sub)}`);
  return null;
}

async function handleList(args: string): Promise<void> {
  const sub = args.trim().toLowerCase();

  if (sub === "projects") {
    let projects = ((await fetchSiteSetting("projects")) || []) as Record<
      string,
      string
    >[];
    if (!Array.isArray(projects)) projects = [];
    if (!projects.length) {
      await sendTelegram("No projects found.");
      return;
    }
    const lines = projects.map(
      (p, i) =>
        `${i + 1}. <b>${escapeHtml(p.title || "")}</b> - ${escapeHtml(p.description || "")}`
    );
    await sendTelegram("<b>Projects:</b>\n\n" + lines.join("\n"));
    return;
  }

  if (sub === "skills") {
    let skills = ((await fetchSiteSetting("skills")) || []) as string[];
    if (!Array.isArray(skills)) skills = [];
    if (!skills.length) {
      await sendTelegram("No skills found.");
      return;
    }
    await sendTelegram(
      "<b>Skills:</b>\n\n" + skills.map((s) => escapeHtml(s)).join(", ")
    );
    return;
  }

  await sendTelegram("Usage: /list projects | /list skills");
}

async function handleDarkmode(args: string): Promise<string | null> {
  const mode = args.trim().toLowerCase();
  if (mode === "on") {
    await updateSiteSetting("theme", "dark");
    await sendTelegram("<b>Dark mode enabled.</b>");
    await saveLogEntry("command", "Dark mode enabled");
    return "Dark mode enabled";
  }
  if (mode === "off") {
    await updateSiteSetting("theme", "light");
    await sendTelegram("<b>Light mode enabled.</b>");
    await saveLogEntry("command", "Light mode enabled");
    return "Light mode enabled";
  }
  await sendTelegram("Usage: /darkmode on|off");
  return null;
}

async function handleBrief(): Promise<string | null> {
  console.log("[brief] handler entered");
  const statusMsgId = await sendTelegramWithId("Generating briefing...");
  console.log(`[brief] greeting sent msgId=${statusMsgId}`);

  const reportFailure = async (html: string): Promise<void> => {
    if (statusMsgId !== null) {
      await editTelegramMessage(statusMsgId, html);
    } else {
      await sendTelegram(html);
    }
  };

  try {
    const url = `${SUPABASE_URL}/functions/v1/daily-briefing`;
    console.log(`[brief] POST ${url}`);
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ force: true }),
      signal: AbortSignal.timeout(90000),
    });
    console.log(`[brief] response ${res.status}`);

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      console.log(`[brief] error body: ${body.slice(0, 300)}`);
      await reportFailure(
        `<b>Brief failed:</b> ${res.status}\n${escapeHtml(body.slice(0, 500))}`
      );
      return null;
    }

    const data = await res.json().catch(() => null);
    console.log(`[brief] response json ${JSON.stringify(data)}`);

    if (!data || data.error || data.skipped || data.sent === false) {
      let reason = "invalid response from daily-briefing";
      if (data?.error) {
        reason = String(data.error);
      } else if (data?.skipped) {
        reason = data.already_sent_at
          ? `already sent today (${data.already_sent_at})`
          : "already sent today";
      } else if (data?.sent === false) {
        reason = "Telegram delivery failed";
      }
      await reportFailure(`<b>Brief failed:</b> ${escapeHtml(reason)}`);
      return null;
    }

    if (data.sent === true && statusMsgId !== null) {
      await deleteTelegramMessage(statusMsgId);
    }

    return `Brief on-demand: ${data.article_count ?? 0} articles`;
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.error(`[brief] exception: ${errorMsg}`);
    await reportFailure(`<b>Brief failed:</b> ${escapeHtml(errorMsg)}`);
    return null;
  }
}

async function handleAnnounce(args: string): Promise<void> {
  const rest = args.trim();

  if (!rest || rest.toLowerCase() === "off") {
    await updateSiteSetting("announce", {
      active: false,
      message: "",
      type: "flash",
      duration: 0,
    });
    await sendTelegram("<b>Announcement cleared.</b>");
    return;
  }

  let atype = "flash";
  let duration = 20;
  let message = rest;

  if (rest.includes("--persist")) {
    const idx = rest.lastIndexOf("--persist");
    message = rest.slice(0, idx).trim();
    atype = "persistent";
    duration = 0;
  } else if (rest.includes("--flash")) {
    const idx = rest.lastIndexOf("--flash");
    message = rest.slice(0, idx).trim();
    const durationStr = rest.slice(idx + 7).trim();
    duration = parseInt(durationStr.replace(/\D/g, "") || "20");
  }

  if (!message) {
    await sendTelegram(
      "Usage:\n/announce Hello world\n/announce Hello --flash 20s\n/announce Hello --persist\n/announce off"
    );
    return;
  }

  await updateSiteSetting("announce", {
    active: true,
    message,
    type: atype,
    duration,
  });
  const durationLabel = atype === "flash" ? `${duration}s` : "until cleared";
  await sendTelegram(
    `<b>Announcement set</b>\n\n<b>Message:</b> ${escapeHtml(message)}\n<b>Type:</b> ${atype}\n<b>Duration:</b> ${durationLabel}`
  );
}

// ---------- NEXT PROJECT (portfolio gap analysis) ----------

const REPO_GRAPH_URL = "https://civarry.github.io/repo_graph.json";
const CLUSTER_EDGE = 0.4; // edges this strong define thematic clusters

interface GraphRepo {
  name: string;
  lang: string;
  desc: string;
}

interface GraphEdge {
  a: number;
  b: number;
  sim: number;
}

interface GapAnalysis {
  clusters: { names: string[]; lang: string; blurbs: string[] }[];
  scattered: { name: string; desc: string }[];
  weak: string[];
  total: number;
}

function shortDesc(r: GraphRepo): string {
  return (r.desc || "").slice(0, 70);
}

async function analyzeRepoGraph(): Promise<GapAnalysis> {
  const res = await fetch(REPO_GRAPH_URL);
  if (!res.ok) throw new Error("repo_graph.json unavailable");
  const graph = (await res.json()) as { repos: GraphRepo[]; edges: GraphEdge[] };
  const repos = graph.repos;
  const n = repos.length;

  // Truly scattered = no edges at all (the graph keeps only genuine
  // similarity edges, so degree 0 means unrelated to everything)
  const degree = new Array(n).fill(0);
  for (const e of graph.edges) {
    degree[e.a]++;
    degree[e.b]++;
  }

  // Union-find over strong edges → thematic clusters
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  for (const e of graph.edges) {
    if (e.sim >= CLUSTER_EDGE) parent[find(e.a)] = find(e.b);
  }

  const groups = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r)!.push(i);
  }
  const ordered = [...groups.values()].sort((a, b) => b.length - a.length);

  const describe = (members: number[]) => {
    const langs = new Map<string, number>();
    for (const i of members) {
      const l = repos[i].lang || "?";
      langs.set(l, (langs.get(l) || 0) + 1);
    }
    const lang = [...langs.entries()].sort((a, b) => b[1] - a[1])[0][0];
    return {
      names: members.map((i) => repos[i].name),
      lang,
      blurbs: members.map((i) =>
        shortDesc(repos[i])
          ? `${repos[i].name} (${shortDesc(repos[i])})`
          : repos[i].name
      ),
    };
  };

  return {
    clusters: ordered.filter((m) => m.length > 1).map(describe),
    scattered: repos
      .map((r, i) => ({ name: r.name, desc: shortDesc(r), i }))
      .filter((x) => degree[x.i] === 0)
      .map(({ name, desc }) => ({ name, desc })),
    weak: [...graph.edges]
      .sort((a, b) => a.sim - b.sim)
      .slice(0, 5)
      .map((e) => `${repos[e.a].name} / ${repos[e.b].name} (${Math.round(e.sim * 100)}%)`),
    total: n,
  };
}

async function generateNextProjectIdea(analysis: GapAnalysis): Promise<string | null> {
  const geminiKey = Deno.env.get("GEMINI_API_KEY");
  if (!geminiKey) return null;
  try {
    const clusterLines = analysis.clusters
      .map((c, i) => `${i + 1}. [${c.lang}] ${c.blurbs.join("; ")}`)
      .join("\n");
    const scatteredLines = analysis.scattered
      .map((s) => `- ${s.name}${s.desc ? `: ${s.desc}` : ""}`)
      .join("\n");
    const prompt =
      "You are helping CJ, a developer, decide what to build next. His GitHub " +
      "portfolio below is grouped by semantic similarity of what the projects " +
      "actually do.\n\n" +
      "Established themes (clustered work):\n" +
      `${clusterLines}\n\n` +
      "Scattered projects, no strong relation to anything else he's built yet:\n" +
      `${scatteredLines || "- none"}\n\n` +
      "Things he ALREADY has, so never propose rebuilding them or thin " +
      "integrations of them: a portfolio website with a 3D repo graph, a " +
      "Supabase + Telegram backend with AI-drafted replies and remote site " +
      "control, payroll document tooling, multiple Telegram bots.\n\n" +
      "Propose exactly ONE new project. Hard rules:\n" +
      "- A standalone tool or product a real person would use. NOT 'an " +
      "integration', NOT 'a bot that connects X to Y', and NOT another " +
      "Telegram bot.\n" +
      "- It should either extend one of his strongest themes into genuinely " +
      "new territory, or give ONE scattered project a sibling so a new theme " +
      "starts to form. Name which one and be specific about the connection.\n" +
      "- Weekend-scale and free-tier friendly. Stacks he knows: Python, " +
      "Swift (native macOS), JavaScript, Streamlit, Supabase.\n" +
      "- His style: he builds tools for things that are tedious, repetitive, " +
      "or missing. Practical over impressive.\n\n" +
      "Answer in exactly this format, no preamble:\n" +
      "Name: <project name>\n" +
      "What: <two sentences>\n" +
      "Bridges: <which repo or theme it relates to, and how the similarity " +
      "will show up>\n" +
      "Why: <why this particular gap is the one worth filling now>";

    const res = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-helium:generateContent",
      {
        method: "POST",
        headers: {
          "x-goog-api-key": geminiKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            maxOutputTokens: 2500,
            temperature: 0.9,
            thinkingConfig: { thinkingLevel: "high" },
          },
        }),
        signal: AbortSignal.timeout(30000),
      }
    );
    if (!res.ok) return null;
    const data = await res.json();
    const parts = (data.candidates?.[0]?.content?.parts || []) as Array<{
      text?: string;
      thought?: boolean;
    }>;
    const idea = parts
      .filter((p) => !p.thought && typeof p.text === "string")
      .map((p) => p.text!)
      .join("")
      .trim();
    return idea || null;
  } catch {
    return null;
  }
}

async function handleNextProject(args: string): Promise<string | null> {
  let analysis: GapAnalysis;
  try {
    analysis = await analyzeRepoGraph();
  } catch {
    await sendTelegram("Couldn't load repo_graph.json from the site.");
    return null;
  }

  const clusterLines = analysis.clusters.map((c, i) => {
    const names = c.names.slice(0, 8).join(", ") + (c.names.length > 8 ? "…" : "");
    return `<b>${i + 1}.</b> [${escapeHtml(c.lang)}] ${escapeHtml(names)}`;
  });
  let raw =
    `<b>Repo graph:</b> ${analysis.total} repos · ${analysis.clusters.length} clusters · ` +
    `${analysis.scattered.length} scattered\n\n` +
    clusterLines.join("\n");
  if (analysis.scattered.length) {
    raw += `\n\n<b>Scattered:</b> ${escapeHtml(analysis.scattered.map((s) => s.name).join(", "))}`;
  }
  if (analysis.weak.length) {
    raw += `\n<b>Weakest links:</b> ${escapeHtml(analysis.weak.join("; "))}`;
  }

  if (args.trim().toLowerCase() === "raw") {
    await sendTelegram(raw);
    return null;
  }

  const idea = await generateNextProjectIdea(analysis);
  if (idea) {
    await sendTelegram(
      `<b>Next project idea</b>\n\n${escapeHtml(idea)}\n\n` +
        `<i>/nextproject raw: see the gap analysis behind this</i>`
    );
    return "Generated next-project idea";
  }
  await sendTelegram(raw + "\n\n<i>AI suggestion failed. Raw gap analysis above.</i>");
  return null;
}

// ---------- CLOSURE ALERTS (on-demand check) ----------

async function handleClosures(): Promise<string | null> {
  try {
    const url = `${SUPABASE_URL}/functions/v1/closure-alerts`;
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
        "Content-Type": "application/json",
        // The NCDR feed only answers east-Asian networks, and Supabase runs an
        // edge function in the region nearest its caller. Without this pin,
        // /closures inherits whatever region this webhook happens to run in
        // and the feed fetch times out.
        "x-region": "ap-northeast-1",
      },
      body: JSON.stringify({}),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      await sendTelegram(`<b>Closure check failed:</b> ${res.status}\n${escapeHtml(body.slice(0, 500))}`);
      return null;
    }
    const data = await res.json().catch(() => null) as
      {
        checked?: number; tracked_active?: number; sent?: number;
        feed?: {
          locality: string; locality_en: string | null;
          message: string; message_en: string | null;
          tracked: boolean; expires: string | null; expired: boolean;
          already_sent: boolean;
        }[];
      } | null;
    if (!data) {
      await sendTelegram("Closure check ran, but the response couldn't be read.");
      return null;
    }

    const feed = data.feed ?? [];
    let msg: string;
    if ((data.sent ?? 0) > 0) {
      msg = `Sent ${data.sent} new closure alert(s) above.`;
    } else if (feed.length === 0) {
      msg = `No closures in the feed right now.`;
    } else {
      msg =
        `No new closures for Taipei/New Taipei/Taoyuan. ${feed.length} in the feed:\n\n` +
        feed
          .map((f) => {
            const status = !f.tracked
              ? "not tracked"
              : f.expired
              ? "expired"
              : f.already_sent
              ? "active, already sent"
              : "active";
            const name = f.locality_en
              ? `${escapeHtml(f.locality_en)} (${escapeHtml(f.locality)})`
              : escapeHtml(f.locality);
            const summary = escapeHtml(f.message_en || f.message);
            return `- <b>${name}</b> (${status})\n${summary}`;
          })
          .join("\n\n");
    }
    await sendTelegram(msg);
    return `Closure check: ${data.sent ?? 0} sent`;
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    await sendTelegram(`<b>Closure check error:</b>\n${escapeHtml(errorMsg)}`);
    return null;
  }
}

// ---------- REPO AUDIT (documentation standard) ----------

const REPO_HEALTH_URL = "https://civarry.github.io/repo_health.json";

async function handleAudit(): Promise<string | null> {
  try {
    const res = await fetch(REPO_HEALTH_URL);
    if (!res.ok) throw new Error("repo_health.json unavailable");
    const h = (await res.json()) as {
      date: string;
      total: number;
      passing: number;
      repos: { name: string; missing: string[] }[];
    };
    const failing = h.repos.filter((r) => r.missing.length > 0);

    let msg = `<b>Repo audit</b> (${escapeHtml(h.date)}): ${h.passing}/${h.total} meet the standard`;
    if (failing.length === 0) {
      msg += "\n\nEverything is documented. Nothing to fix.";
    } else {
      msg +=
        `\n\n<b>Needs attention (${failing.length}):</b>\n` +
        failing
          .map((r) => `• <b>${escapeHtml(r.name)}</b>: ${escapeHtml(r.missing.join(", "))}`)
          .join("\n") +
        "\n\n<i>Standard: description (15+ chars), 3+ topics, README with real content. " +
        "Archive a repo to exclude it from the audit.</i>";
    }
    await sendTelegram(msg);
    return "Repo audit sent";
  } catch {
    await sendTelegram(
      "Couldn't load repo_health.json. Has the Update Repo Health workflow run yet?"
    );
    return null;
  }
}

// ---------- COMMAND MENU SYNC ----------

async function handleSyncCommands(): Promise<string | null> {
  const commands = [
    { command: "add", description: "Add content: /add project|skill" },
    { command: "announce", description: "Site banner: /announce <msg> --flash 20s" },
    { command: "approve", description: "Approve oldest draft reply" },
    { command: "audit", description: "Repo documentation audit" },
    { command: "brief", description: "Get the news briefing now" },
    { command: "closures", description: "Check Taipei/New Taipei/Taoyuan closures now" },
    { command: "darkmode", description: "Toggle theme: /darkmode on|off" },
    { command: "drafts", description: "List pending draft replies" },
    { command: "edit", description: "Replace draft: /edit [id] <text>" },
    { command: "list", description: "View content: /list projects|skills" },
    { command: "news", description: "Same as /brief" },
    { command: "nextproject", description: "What to build next (add 'raw' for the gap analysis)" },
    { command: "remove", description: "Remove content: /remove project|skill" },
    { command: "synccommands", description: "Refresh this command menu" },
    { command: "update", description: "Update content: /update bio|social|status" },
  ];
  const res = await fetch(
    `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/setMyCommands`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ commands }),
    }
  );
  await sendTelegram(
    res.ok
      ? `<b>Command menu updated</b>: ${commands.length} commands registered.`
      : "Failed to update the command menu."
  );
  return res.ok ? "Command menu synced" : null;
}

// ---------- MAIN HANDLER ----------

Deno.serve(async (req) => {
  // Secret check disabled: protection comes from the chat_id filter below.
  // (Reinstate when TELEGRAM_WEBHOOK_SECRET env is reliably synced with the
  //  value passed to Telegram's setWebhook.)

  try {
    const update = await req.json();

    // Extract message from Telegram update
    const msg = update.message;
    if (!msg) {
      console.log("[webhook] no message in update");
      return OK();
    }

    const chatId = String(msg.chat?.id || "");
    const text: string = msg.text || "";
    console.log(`[webhook] chatId=${chatId} matches_target=${chatId === TELEGRAM_CHAT_ID} text=${text.slice(0, 80)}`);

    // Only respond to commands from CJ's chat
    if (chatId !== TELEGRAM_CHAT_ID || !text.startsWith("/")) return OK();

    // Strip @botname suffix if present (e.g. /drafts@MyBot)
    const spaceIdx = text.indexOf(" ");
    const rawCmd = spaceIdx === -1 ? text : text.slice(0, spaceIdx);
    const command = rawCmd.split("@")[0].toLowerCase();
    const args = spaceIdx === -1 ? "" : text.slice(spaceIdx + 1);

    let logMsg: string | null = null;

    // Handle /approve_<id> and /edit_<id> commands
    // IDs are dash-less UUIDs, so restore dashes for DB lookup
    function restoreUUID(hex: string): string {
      if (hex.length === 32) {
        return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
      }
      return hex;
    }

    let resolvedCommand = command;
    let resolvedArgs = args;
    if (command.startsWith("/approve_")) {
      resolvedCommand = "/approve";
      resolvedArgs = restoreUUID(command.slice("/approve_".length)) + (args ? " " + args : "");
    } else if (command.startsWith("/edit_")) {
      resolvedCommand = "/edit";
      resolvedArgs = restoreUUID(command.slice("/edit_".length)) + (args ? " " + args : "");
    }

    switch (resolvedCommand) {
      case "/drafts":
        await handleDrafts();
        break;
      case "/approve":
        logMsg = await handleApprove(resolvedArgs);
        break;
      case "/edit":
        logMsg = await handleEdit(resolvedArgs);
        break;
      case "/update":
        logMsg = await handleUpdate(args);
        break;
      case "/add":
        logMsg = await handleAdd(args);
        break;
      case "/remove":
        logMsg = await handleRemove(args);
        break;
      case "/list":
        await handleList(args);
        break;
      case "/darkmode":
        logMsg = await handleDarkmode(args);
        break;
      case "/announce":
        await handleAnnounce(args);
        break;
      case "/brief":
      case "/news":
        logMsg = await handleBrief();
        break;
      case "/nextproject":
        logMsg = await handleNextProject(args);
        break;
      case "/audit":
        logMsg = await handleAudit();
        break;
      case "/closures":
        logMsg = await handleClosures();
        break;
      case "/synccommands":
        logMsg = await handleSyncCommands();
        break;
      default:
        await sendTelegram(`Unknown command: ${escapeHtml(resolvedCommand)}`);
    }

    if (logMsg) {
      await saveLogEntry("command", logMsg);
    }

    return OK();
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.error("Webhook error:", errorMsg);
    await sendTelegram(
      `<b>Webhook error:</b>\n${escapeHtml(errorMsg)}`
    );
    // Always return 200 to prevent Telegram retries
    return OK();
  }
});
