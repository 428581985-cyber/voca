import { prisma } from "./db";

type ExamplePair = { en: string; zh: string };
const attempted = new Set<string>();

const stripHtml = (s: string) =>
  s
    .replace(/<[^>]+>/g, "")
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s{2,}/g, " ")
    .trim();

/**
 * 按需从有道双语例句接口补齐缺失例句并永久写入 word_ai_deepseek，
 * 同一进程内对无结果的词只尝试一次，避免重复请求。
 */
export async function fetchAndCacheExamples(
  wordId: string,
  spelling: string,
  opts?: { preferShort?: boolean; existing?: ExamplePair[] },
): Promise<ExamplePair[]> {
  const key = spelling.toLowerCase();
  if (!wordId || attempted.has(key)) return [];
  attempted.add(key);

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3000);
  try {
    const res = await fetch(`https://dict.youdao.com/jsonapi?q=${encodeURIComponent(key)}`, {
      signal: ctrl.signal,
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
    });
    if (!res.ok) return [];
    const json = (await res.json()) as {
      blng_sents_part?: {
        "sentence-pair"?: Array<{ sentence?: string; "sentence-translation"?: string }>;
      };
    };
    const pairs = json?.blng_sents_part?.["sentence-pair"] ?? [];
    const candidates: ExamplePair[] = [];
    const stem = key.includes(" ") ? key.split(/\s+/)[0] : key.slice(0, Math.min(key.length, 4));
    const stemRe = stem.length >= 3 ? new RegExp(`\\b${stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i") : null;
    for (const p of pairs) {
      const en = stripHtml(p.sentence ?? "");
      const zh = stripHtml(p["sentence-translation"] ?? "");
      if (en.length >= 12 && en.length <= (opts?.preferShort ? 85 : 140) && zh.length >= 2) {
        if (stemRe && !stemRe.test(en)) continue;
        candidates.push({ en, zh });
      }
    }
    candidates.sort((a, b) => Math.abs(a.en.length - 52) - Math.abs(b.en.length - 52));
    const examples = candidates.slice(0, 3);
    if (!examples.length) return [];

    const merged = opts?.existing?.length
      ? [...examples, ...opts.existing.filter((e) => !examples.some((x) => x.en.toLowerCase() === e.en.toLowerCase()))].slice(0, 4)
      : examples;

    // 永久缓存进 word_ai_deepseek，以后直接读本地库零网络请求
    const existing = await prisma.wordAiDeepseek.findUnique({ where: { wordId }, select: { wordId: true } });
    if (existing) {
      await prisma.wordAiDeepseek.update({ where: { wordId }, data: { examples: merged } });
    } else {
      await prisma.wordAiDeepseek.create({
        data: { wordId, examples: merged, source: "youdao-examples", generatedAt: new Date() },
      });
    }
    return merged;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}
