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
  try {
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
            temperature: 0.2,
            maxOutputTokens,
            responseMimeType: "application/json",
            responseSchema,
            thinkingConfig: { thinkingLevel },
          },
        }),
        signal: AbortSignal.timeout(25000),
      }
    );
    if (!res.ok) return null;
    const data = (await res.json()) as Record<string, unknown>;
    const content = extractGeminiText(data);
    return content ? JSON.parse(content) : null;
  } catch {
    return null;
  }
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
