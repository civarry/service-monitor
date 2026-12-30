const GEMINI_API_KEY = Deno.env.get("GEMINI_API_KEY")!;
const GEMINI_MODEL = "gemini-helium";

export interface Translation {
  localityEn: string;
  messageEn: string;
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

// Best-effort: returns null on any failure so the Telegram message still
// sends with the original Chinese text rather than being blocked entirely.
export async function translateAlert(
  locality: string,
  message: string
): Promise<Translation | null> {
  const prompt =
    `Translate this Taiwanese government work/school closure alert into natural, concise English.\n\n` +
    `Locality: ${locality}\n` +
    `Message: ${message}`;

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
            temperature: 0.1,
            maxOutputTokens: 1000,
            responseMimeType: "application/json",
            responseSchema: {
              type: "OBJECT",
              properties: {
                locality_en: {
                  type: "STRING",
                  description: "English locality name, e.g. Fuxing District, Taoyuan City",
                },
                message_en: {
                  type: "STRING",
                  description: "One short sentence in English",
                },
              },
              required: ["locality_en", "message_en"],
            },
            thinkingConfig: { thinkingLevel: "low" },
          },
        }),
        signal: AbortSignal.timeout(12000),
      }
    );
    if (!res.ok) return null;
    const data = (await res.json()) as Record<string, unknown>;
    const content = extractGeminiText(data);
    if (!content) return null;
    const parsed = JSON.parse(content);
    if (
      typeof parsed.locality_en !== "string" ||
      typeof parsed.message_en !== "string"
    ) {
      return null;
    }
    return { localityEn: parsed.locality_en, messageEn: parsed.message_en };
  } catch {
    return null;
  }
}
