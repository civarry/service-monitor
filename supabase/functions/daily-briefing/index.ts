import "@supabase/functions-js/edge-runtime.d.ts";
import { FEEDS, isTaiwanPhilippinesNews, isTaiwanAnchored } from "./lib/sources.ts";
import { fetchFeed } from "./lib/rss.ts";
import { getTaipeiWeather, Weather } from "./lib/weather.ts";
import {
  upsertArticles,
  fetchTodaysArticles,
  saveBriefing,
  getBriefingForDate,
  ArticleRow,
  ArticleWithId,
} from "./lib/db.ts";
import { digestSections, CategoryDigest } from "./lib/gemini.ts";
import { sendTelegram, escapeHtml } from "./lib/telegram.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

function taipeiDate(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function taipeiDateLong(): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Taipei",
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(new Date());
}

function shiftDay(yyyymmdd: string, delta: number): string {
  const d = new Date(`${yyyymmdd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function isTodayInTaipei(iso: string | null): boolean {
  if (!iso) return true;
  const today = taipeiDate();
  const articleDay = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(iso));
  return articleDay >= shiftDay(today, -1);
}

async function gatherArticles(briefingDate: string): Promise<ArticleRow[]> {
  const results: ArticleRow[] = [];
  const errors: string[] = [];

  await Promise.all(
    FEEDS.map(async (feed) => {
      try {
        const items = await fetchFeed(feed.url);
        for (const it of items) {
          if (!isTodayInTaipei(it.published_at)) continue;
          const textBlob = `${it.title} ${it.description}`;
          const isTwPh = isTaiwanPhilippinesNews(feed.category, textBlob);

          if (
            feed.category === "tw-news" &&
            !isTwPh &&
            !isTaiwanAnchored(textBlob)
          ) {
            continue;
          }
          if (feed.category === "ph-news" && !isTwPh && /\/world\//i.test(it.url)) {
            continue;
          }

          results.push({
            title: it.title.slice(0, 500),
            description: it.description.slice(0, 500),
            url: it.url,
            source: feed.source,
            category: isTwPh ? "tw-ph" : feed.category,
            published_at: it.published_at,
            briefing_date: briefingDate,
          });
        }
      } catch (err) {
        errors.push(`${feed.source}: ${err instanceof Error ? err.message : String(err)}`);
      }
    })
  );

  if (errors.length > 0) console.log("Feed errors:", errors.join(" | "));
  return results;
}

function dedupeByUrl(rows: ArticleRow[]): ArticleRow[] {
  const seen = new Set<string>();
  const out: ArticleRow[] = [];
  for (const r of rows) {
    if (seen.has(r.url)) continue;
    seen.add(r.url);
    out.push(r);
  }
  return out;
}

const TITLE_STOPWORDS = new Set([
  "a","an","and","are","as","at","be","been","by","for","from","has","have",
  "in","is","it","its","of","on","or","that","the","to","was","were","will",
  "with","over","after","amid","says","said","says:","new","s","t",
]);

function titleTokens(title: string): Set<string> {
  return new Set(
    title
      .toLowerCase()
      .replace(/[^\w\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !TITLE_STOPWORDS.has(w))
  );
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

function cosine(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

const CLUSTER_COSINE_THRESHOLD = 0.93;
const CLUSTER_JACCARD_THRESHOLD = 0.4;

interface Cluster {
  rep: ArticleWithId;
  members: ArticleWithId[];
}

function clusterArticles(articles: ArticleWithId[]): Cluster[] {
  const clusters: Cluster[] = [];
  const repTokens = new Map<ArticleWithId, Set<string>>();

  for (const article of articles) {
    const itemTokens = titleTokens(article.title);
    let placed = false;

    for (const cluster of clusters) {
      const rep = cluster.rep;
      const cosScore =
        article.embedding && rep.embedding
          ? cosine(article.embedding, rep.embedding)
          : -1;
      const matches = cosScore >= 0
        ? cosScore >= CLUSTER_COSINE_THRESHOLD
        : jaccard(itemTokens, repTokens.get(rep)!) >= CLUSTER_JACCARD_THRESHOLD;

      if (matches) {
        cluster.members.push(article);
        placed = true;
        break;
      }
    }

    if (!placed) {
      clusters.push({ rep: article, members: [article] });
      repTokens.set(article, itemTokens);
    }
  }

  clusters.sort((a, b) => {
    if (b.members.length !== a.members.length) {
      return b.members.length - a.members.length;
    }
    const pa = a.rep.published_at || "";
    const pb = b.rep.published_at || "";
    if (pa !== pb) return pb.localeCompare(pa);
    return (b.rep.description?.length || 0) - (a.rep.description?.length || 0);
  });

  return clusters;
}

function pickTopClusters(
  rows: ArticleWithId[],
  category: string,
  n: number
): Cluster[] {
  let inCategory = rows.filter((r) => r.category === category);
  if (category === "tw-news") {
    inCategory = inCategory.filter((r) =>
      isTaiwanAnchored(`${r.title} ${r.description || ""}`)
    );
  }
  if (category === "ph-news") {
    inCategory = inCategory.filter((r) => !/\/world\//i.test(r.url));
  }
  return clusterArticles(inCategory).slice(0, n);
}

function labelFor(it: ArticleWithId, label: string | undefined): string {
  const raw = (label && label.trim()) || it.title;
  return raw.length > 70 ? `${raw.slice(0, 67).trimEnd()}...` : raw;
}

function formatWeather(w: Weather | null): string {
  if (!w) return "<b>Taipei:</b> Weather unavailable";
  const tail = w.precip_prob >= 60 ? " · bring an umbrella" : "";
  return `<b>Taipei:</b> ${escapeHtml(w.summary)}, ${Math.round(w.temp_min)}-${Math.round(w.temp_max)}°C · ${escapeHtml(w.rain_window)}${tail}`;
}

function formatSection(
  title: string,
  digest: CategoryDigest,
  clusters: Cluster[]
): string {
  const header = `<b><u>${escapeHtml(title.toUpperCase())}</u></b>`;
  if (clusters.length === 0) return `${header}\n<i>Nothing new today</i>`;

  const parts = [header];
  if (digest.summary) {
    parts.push(`<blockquote>${escapeHtml(digest.summary)}</blockquote>`);
  }
  const links = clusters
    .map((c, i) => {
      const it = c.rep;
      const text = escapeHtml(labelFor(it, digest.labels[i]));
      const distinctSources = new Set(c.members.map((m) => m.source)).size;
      const multi = distinctSources >= 2 ? ` <i>(${distinctSources} sources)</i>` : "";
      return `- <a href="${escapeHtml(it.url)}">${text}</a>${multi}`;
    })
    .join("\n");
  parts.push(links);
  return parts.join("\n");
}

const TW_PH_MIN_CLUSTERS = 2;
const TOP_CLUSTERS_PER_SECTION = 4;

function clusterForDigest(c: Cluster) {
  const others = c.members.slice(1);
  return {
    title: c.rep.title,
    description: c.rep.description,
    additional_coverage: others.map((m) => ({
      source: m.source,
      description: m.description,
    })),
  };
}

async function composeDigest(
  weather: Weather | null,
  rows: ArticleWithId[]
): Promise<string> {
  const twClusters = pickTopClusters(rows, "tw-news", TOP_CLUSTERS_PER_SECTION);
  const phClusters = pickTopClusters(rows, "ph-news", TOP_CLUSTERS_PER_SECTION);
  const twPhClusters = pickTopClusters(rows, "tw-ph", TOP_CLUSTERS_PER_SECTION);

  const showTwPh = twPhClusters.length >= TW_PH_MIN_CLUSTERS;

  const sectionInputs = [
    { key: "tw", label: "Taiwan", articles: twClusters.map(clusterForDigest) },
    { key: "ph", label: "Philippines", articles: phClusters.map(clusterForDigest) },
  ];
  if (showTwPh) {
    sectionInputs.push({
      key: "tw-ph",
      label: "Taiwan and Philippines relations / overseas Filipino",
      articles: twPhClusters.map(clusterForDigest),
    });
  }

  const digests = await digestSections(sectionInputs);
  const emptyDigest: CategoryDigest = { summary: null, labels: [] };
  const twDigest = digests["tw"] ?? emptyDigest;
  const phDigest = digests["ph"] ?? emptyDigest;
  const twPhDigest = digests["tw-ph"] ?? emptyDigest;

  const sections: string[] = [
    [
      `<b>Morning Briefing</b> · <i>${escapeHtml(taipeiDateLong())}</i>`,
      formatWeather(weather),
    ].join("\n"),
    formatSection("Taiwan", twDigest, twClusters),
    formatSection("Philippines", phDigest, phClusters),
  ];

  if (showTwPh) {
    sections.push(formatSection("Taiwan & Philippines", twPhDigest, twPhClusters));
  }

  return sections.join("\n\n");
}

function appendDegradedNote(message: string, degraded: string[]): string {
  if (degraded.length === 0) return message;
  const steps = degraded.map((d) => d.split(":")[0]);
  const shown = escapeHtml(steps.slice(0, 3).join(", "));
  const more = steps.length > 3 ? ` +${steps.length - 3} more` : "";
  return `${message}\n\n<i>Note: assembled with degraded data (${shown}${more})</i>`;
}

// Sequentially embed freshly upserted articles right before reading them back
// so semantic clustering has vectors on the same run without a separate
// 30-minute cron competing for row locks.
async function embedFreshArticles(): Promise<void> {
  const res = await fetch(`${SUPABASE_URL}/functions/v1/embed-articles`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
      "Content-Type": "application/json",
    },
    body: "{}",
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const body = await res.json().catch(() => ({}));
  if (body?.error) {
    throw new Error(String(body.error));
  }
}

Deno.serve(async (req) => {
  const briefingDate = taipeiDate();

  let body: { force?: boolean } = {};
  try { body = await req.json(); } catch { /* empty body is fine */ }

  // Only trusted callers carrying the service-role bearer (such as /brief or
  // manual workflow_dispatch) may bypass same-day deduplication.
  const isAuthorized =
    req.headers.get("authorization") === `Bearer ${SUPABASE_SERVICE_KEY}`;
  const force = Boolean(body.force && isAuthorized);

  const degraded: string[] = [];
  const note = (step: string, err: unknown) =>
    degraded.push(`${step}: ${err instanceof Error ? err.message : String(err)}`);

  try {
    if (!force) {
      let existing: { sent_at: string | null } | null = null;
      try {
        existing = await getBriefingForDate(briefingDate);
      } catch (err) {
        note("dedup check", err);
      }
      if (existing?.sent_at) {
        return new Response(
          JSON.stringify({
            skipped: true,
            briefing_date: briefingDate,
            already_sent_at: existing.sent_at,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    }

    const [weather, rawArticles] = await Promise.all([
      getTaipeiWeather().catch((err) => {
        note("weather", err);
        return null;
      }),
      gatherArticles(briefingDate),
    ]);

    const deduped = dedupeByUrl(rawArticles);
    if (deduped.length > 0) {
      try {
        await upsertArticles(deduped);
      } catch (err) {
        note("article upsert", err);
      }
      try {
        await embedFreshArticles();
      } catch (err) {
        note("article embed", err);
      }
    }

    let articles: ArticleWithId[] = [];
    try {
      articles = await fetchTodaysArticles(briefingDate);
    } catch (err) {
      note("article read", err);
    }
    if (articles.length === 0 && deduped.length > 0) {
      if (degraded.length > 0) note("source", new Error("composed from live feeds, not the database"));
      articles = deduped.map((r, i) => ({ ...r, id: `feed-${i}` }));
    }

    if (articles.length === 0) {
      throw new Error("no articles available from either the database or the feeds");
    }

    const message = appendDegradedNote(
      await composeDigest(weather, articles),
      degraded
    );

    const sent = await sendTelegram(message);

    if (sent) {
      try {
        await saveBriefing(briefingDate, weather, message);
      } catch (err) {
        note("briefing save", err);
      }
    }

    return new Response(
      JSON.stringify({
        sent,
        briefing_date: briefingDate,
        article_count: articles.length,
        degraded: degraded.length > 0 ? degraded : undefined,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.error("daily-briefing fatal:", errorMsg);
    return new Response(JSON.stringify({ error: errorMsg }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
});
