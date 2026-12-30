const GEMINI_API_KEY = Deno.env.get("GEMINI_API_KEY")!;
const GEMINI_MODEL = "gemini-helium";

const MIN_ARTICLES_FOR_SUMMARY = 3;

export interface SummarizableArticle {
  title: string;
  description?: string;
  additional_coverage?: Array<{ source: string; description?: string }>;
}

export interface CategoryDigest {
  summary: string | null;
  labels: string[];
}

function bulletList(articles: SummarizableArticle[]): string {
  return articles
    .map((a, i) => {
      const head = `${i + 1}. ${a.title}`;
      const ownDesc = a.description ? `\n   ${a.description.slice(0, 400)}` : "";
      const extra = (a.additional_coverage || [])
        .filter((c) => c.description && c.description.trim())
        .map((c) => `\n   [Also covered by ${c.source}]: ${c.description!.slice(0, 300)}`)
        .join("");
      const coverageNote =
        a.additional_coverage && a.additional_coverage.length > 0
          ? `\n   (covered by ${a.additional_coverage.length + 1} outlets total)`
          : "";
      return head + ownDesc + extra + coverageNote;
    })
    .join("\n");
}

function extractGeminiText(data: Record<string, unknown>): string {
  const candidates = data.candidates as
    | Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>
    | undefined;
  const parts = candidates?.[0]?.content?.parts || [];
  return parts
    .filter((p) => !p.thought && typeof p.text === "string")
    .map((p) => p.text!)
    .join("")
    .trim();
}

async function geminiJSON(
  prompt: string,
  responseSchema: Record<string, unknown>,
  maxOutputTokens: number,
  thinkingLevel: "minimal" | "low" | "medium" = "low"
): Promise<Record<string, unknown> | null> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
  const payload = JSON.stringify({
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.2,
      maxOutputTokens,
      responseMimeType: "application/json",
      responseSchema,
      thinkingConfig: { thinkingLevel },
    },
  });

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "x-goog-api-key": GEMINI_API_KEY,
          "Content-Type": "application/json",
        },
        body: payload,
        signal: AbortSignal.timeout(30000),
      });

      if (!res.ok) {
        const body = await res.text().catch(() => "");
        if ((res.status === 429 || res.status >= 500) && attempt === 0) {
          console.error(
            `geminiJSON attempt 1 failed (${res.status}), retrying in 2s: ${body.slice(0, 300)}`
          );
          await new Promise((r) => setTimeout(r, 2000));
          continue;
        }
        console.error(
          `geminiJSON failed (${res.status}): ${body.slice(0, 300)}`
        );
        return null;
      }

      const data = (await res.json()) as Record<string, unknown>;
      const content = extractGeminiText(data);
      if (!content) {
        console.error(
          `geminiJSON returned empty content: ${JSON.stringify(data).slice(0, 300)}`
        );
        return null;
      }
      return JSON.parse(content);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (attempt === 0) {
        console.error(`geminiJSON attempt 1 exception, retrying in 2s: ${msg}`);
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      }
      console.error(`geminiJSON exception: ${msg}`);
      return null;
    }
  }
  return null;
}

async function generateLabels(
  articles: SummarizableArticle[]
): Promise<string[]> {
  const bullets = bulletList(articles);
  const prompt =
    `Headlines:\n${bullets}\n\n` +
    `Return JSON with a "labels" array of concise 3-5 word noun phrases:\n` +
    `- One label per headline, 3-5 words, noun phrase.\n` +
    `- No trailing punctuation, no quotes, no hashtags.\n` +
    `- Same count and order as headlines above.`;

  const schema = {
    type: "OBJECT",
    properties: {
      labels: {
        type: "ARRAY",
        items: { type: "STRING" },
      },
    },
    required: ["labels"],
  };

  const parsed = await geminiJSON(prompt, schema, 1500, "low");
  return Array.isArray(parsed?.labels)
    ? (parsed!.labels as unknown[])
        .map((l) => String(l).trim())
        .slice(0, articles.length)
    : [];
}

async function writeSummary(
  label: string,
  articles: SummarizableArticle[]
): Promise<string | null> {
  const bullets = bulletList(articles);
  const hasMultiSource = articles.some(
    (a) => (a.additional_coverage?.length || 0) > 0
  );

  const multiSourceNote = hasMultiSource
    ? `\n\nSome stories below are covered by multiple outlets. The "[Also covered by SOURCE]" lines give you additional facts from those outlets about the same event. Synthesize across them when writing the summary. Prefer concrete details from any cluster member over generic phrasing.`
    : "";

  const prompt =
    `You are a senior journalist writing the 7 AM ${label} section of a Taipei reader's morning briefing.\n\n` +
    `Headlines (numbered; description and any cross-outlet coverage follow):\n${bullets}${multiSourceNote}\n\n` +
    `Write a fact-dense 2-sentence summary (roughly 45-65 words total).\n\n` +
    `LEAD SELECTION: open with the SINGLE most consequential story. Use this ranking:\n` +
    `  HIGH consequence: natural disasters in progress (eruptions, typhoons, earthquakes), deaths affecting many, large financial figures (NT$/PHP billions), national-security or military actions, named government officials acting on policy, large-scale protests, public-health events.\n` +
    `  LOW consequence: local crime, individual missing-persons (unless tied to a broader event), festivals, soft features, board appointments, individual scholarships, weather absent disaster.\n` +
    `If multiple HIGH items exist, prefer the one with the most concrete numeric/named detail in its description. Stories covered by multiple outlets are a soft signal of importance, so break ties in their favor.\n\n` +
    `Hard rules:\n` +
    `- Exactly 2 sentences. Cover at least 2 different headlines from the list.\n` +
    `- Group related stories thematically when natural (e.g., "The Marcos administration moved on three fronts: A, B, and C"). Do NOT chain unrelated items with "Meanwhile...", "In other news...", "Also...".\n` +
    `- Use specific facts from the descriptions: dollar amounts, percentages, named people, place names, times.\n` +
    `- Never use em dashes or en dashes. Use a comma, colon, plain hyphen, or period instead.\n` +
    `- END ON A FACT. No editorial closer. BANNED phrases: "boon for", "is significant", "underscores", "highlights the importance", "reflects the country's", "speaks to", "this comes as", "remains to be seen", "a testament to", "marks a milestone", "is a positive sign".\n` +
    `- NEVER meta-narrate about the input. BANNED phrases: "details are scarce", "no other major developments", "limited information", "other headlines mention", "the rest of the news", "remaining stories".\n` +
    `- If a headline lacks a concrete fact, silently omit it rather than apologizing for the gap or inventing one.\n` +
    `- No preamble like "Today's news...". No hashtags, no emoji.`;

  const schema = {
    type: "OBJECT",
    properties: {
      summary: { type: "STRING" },
    },
    required: ["summary"],
  };

  const parsed = await geminiJSON(prompt, schema, 2500, "medium");
  return typeof parsed?.summary === "string" ? parsed.summary.trim() : null;
}

export async function digestSections(
  sections: Array<{
    key: string;
    label: string;
    articles: SummarizableArticle[];
  }>
): Promise<Record<string, CategoryDigest>> {
  const result: Record<string, CategoryDigest> = {};
  for (const s of sections) {
    result[s.key] = { summary: null, labels: [] };
  }

  const nonEmpty = sections
    .filter((s) => s.articles.length > 0)
    .map((s) => ({ ...s, articles: s.articles.slice(0, 5) }));

  if (nonEmpty.length === 0) return result;

  const hasMultiSource = nonEmpty.some((s) =>
    s.articles.some((a) => (a.additional_coverage?.length || 0) > 0)
  );
  const multiSourceNote = hasMultiSource
    ? `\nSome stories are covered by multiple outlets. The "[Also covered by SOURCE]" lines give additional facts from those outlets about the same event. Synthesize across them when writing the summary, and prefer concrete details from any cluster member over generic phrasing.\n`
    : "";

  const sectionBlocks = nonEmpty
    .map((s) => {
      const summaryDirective =
        s.articles.length < MIN_ARTICLES_FOR_SUMMARY
          ? `summary: set to "" (fewer than ${MIN_ARTICLES_FOR_SUMMARY} articles)`
          : `summary: write a fact-dense 2-sentence summary (roughly 45-65 words total)`;
      return (
        `=== SECTION key="${s.key}" (${s.label}) ===\n` +
        `${summaryDirective}\n` +
        `labels: return exactly ${s.articles.length} labels in the same order as the headlines below.\n` +
        `Headlines:\n${bulletList(s.articles)}`
      );
    })
    .join("\n\n");

  const prompt =
    `You are a senior journalist writing the 7 AM morning briefing for a Taipei reader.\n` +
    `Process every section below and return a single JSON object with a "sections" array containing one item per section using its exact "key".\n` +
    multiSourceNote +
    `\nFor each section's "summary":\n` +
    `- If the section specifies summary: set to "", return "" for summary.\n` +
    `- Otherwise write a fact-dense 2-sentence summary (roughly 45-65 words total).\n` +
    `- LEAD SELECTION: open with the SINGLE most consequential story. Use this ranking:\n` +
    `  HIGH consequence: natural disasters in progress (eruptions, typhoons, earthquakes), deaths affecting many, large financial figures (NT$/PHP billions), national-security or military actions, named government officials acting on policy, large-scale protests, public-health events.\n` +
    `  LOW consequence: local crime, individual missing-persons (unless tied to a broader event), festivals, soft features, board appointments, individual scholarships, weather absent disaster.\n` +
    `  If multiple HIGH items exist, prefer the one with the most concrete numeric/named detail in its description. Stories covered by multiple outlets are a soft signal of importance, so break ties in their favor.\n` +
    `- Exactly 2 sentences. Cover at least 2 different headlines from that section.\n` +
    `- Group related stories thematically when natural (e.g., "The Marcos administration moved on three fronts: A, B, and C"). Do NOT chain unrelated items with "Meanwhile...", "In other news...", "Also...".\n` +
    `- Use specific facts from the descriptions: dollar amounts, percentages, named people, place names, times.\n` +
    `- Never use em dashes or en dashes. Use a comma, colon, plain hyphen, or period instead.\n` +
    `- END ON A FACT. No editorial closer. BANNED phrases: "boon for", "is significant", "underscores", "highlights the importance", "reflects the country's", "speaks to", "this comes as", "remains to be seen", "a testament to", "marks a milestone", "is a positive sign".\n` +
    `- NEVER meta-narrate about the input. BANNED phrases: "details are scarce", "no other major developments", "limited information", "other headlines mention", "the rest of the news", "remaining stories".\n` +
    `- If a headline lacks a concrete fact, silently omit it rather than apologizing for the gap or inventing one.\n` +
    `- No preamble like "Today's news...". No hashtags, no emoji.\n\n` +
    `For each section's "labels":\n` +
    `- One concise 3-5 word noun phrase per headline.\n` +
    `- No trailing punctuation, no quotes, no hashtags, no em dashes or en dashes, no emoji.\n` +
    `- Same count and order as that section's headlines.\n\n` +
    sectionBlocks;

  const schema = {
    type: "OBJECT",
    properties: {
      sections: {
        type: "ARRAY",
        items: {
          type: "OBJECT",
          properties: {
            key: { type: "STRING" },
            summary: { type: "STRING" },
            labels: {
              type: "ARRAY",
              items: { type: "STRING" },
            },
          },
          required: ["key", "summary", "labels"],
        },
      },
    },
    required: ["sections"],
  };

  const parsed = await geminiJSON(prompt, schema, 4096, "low");
  const returned = Array.isArray(parsed?.sections)
    ? (parsed!.sections as Array<{
        key?: unknown;
        summary?: unknown;
        labels?: unknown;
      }>)
    : [];

  const byKey = new Map(nonEmpty.map((s) => [s.key, s]));
  for (const item of returned) {
    const key = typeof item?.key === "string" ? item.key : "";
    const meta = byKey.get(key);
    if (!meta) continue;

    const rawSummary =
      typeof item.summary === "string" ? item.summary.trim() : "";
    const summary =
      meta.articles.length >= MIN_ARTICLES_FOR_SUMMARY && rawSummary.length > 0
        ? rawSummary
        : null;
    const labels = Array.isArray(item.labels)
      ? (item.labels as unknown[])
          .map((l) => String(l).trim())
          .slice(0, meta.articles.length)
      : [];

    result[key] = { summary, labels };
  }

  return result;
}

export async function digestCategory(
  label: string,
  articles: SummarizableArticle[]
): Promise<CategoryDigest> {
  if (articles.length === 0) return { summary: null, labels: [] };
  const limited = articles.slice(0, 5);

  if (limited.length < MIN_ARTICLES_FOR_SUMMARY) {
    const labels = await generateLabels(limited);
    return { summary: null, labels };
  }

  const [labels, summary] = await Promise.all([
    generateLabels(limited),
    writeSummary(label, limited),
  ]);

  return { summary, labels };
}
