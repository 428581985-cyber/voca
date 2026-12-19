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

const clampZh = (s: string, max = 118) => (s.length <= max ? s : `${s.slice(0, max - 1)}…`);

/** 从有道返回的 collins 字段中提取柯林斯双语例句 */
export function extractCollinsExamples(json: unknown): ExamplePair[] {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const entries = (json as any)?.collins?.collins_entries;
  if (!Array.isArray(entries)) return [];
  const out: ExamplePair[] = [];
  for (const ce of entries) {
    const entryList = ce?.entries?.entry;
    if (!Array.isArray(entryList)) continue;
    for (const item of entryList) {
      const tranEntries = item?.tran_entry;
      if (!Array.isArray(tranEntries)) continue;
      for (const te of tranEntries) {
        const sents = te?.exam_sents?.sent;
        if (!Array.isArray(sents)) continue;
        for (const s of sents) {
          const en = stripHtml(String(s?.eng_sent ?? ""));
          const zh = stripHtml(String(s?.chn_sent ?? ""));
          if (en && zh) out.push({ en, zh });
        }
      }
    }
  }
  return out;
}

/**
 * 按需从有道聚合接口（双语例句 + 真题例句 + 柯林斯例句）补齐缺失例句并永久写入 word_ai_deepseek。
 * 仅在接口正常返回但确实无例句时记录 attempted，网络异常或超时不拉黑。
 */
export async function fetchAndCacheExamples(
  wordId: string,
  spelling: string,
  opts?: { preferShort?: boolean; existing?: ExamplePair[] },
): Promise<ExamplePair[]> {
  const key = spelling.trim().toLowerCase();
  if (!wordId || !key || attempted.has(key)) return [];

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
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
      individual?: {
        pastExamSents?: Array<{ en?: string; zh?: string }>;
      };
    };

    const rawList: ExamplePair[] = [];
    const seen = new Set<string>();
    const push = (enRaw: unknown, zhRaw: unknown) => {
      const en = stripHtml(String(enRaw ?? ""));
      const zh = clampZh(stripHtml(String(zhRaw ?? "")));
      if (en.length < 12 || en.length > 180 || zh.length < 2) return;
      const k = en.toLowerCase();
      if (seen.has(k)) return;
      seen.add(k);
      rawList.push({ en, zh });
    };

    for (const p of json?.blng_sents_part?.["sentence-pair"] ?? []) {
      push(p.sentence, p["sentence-translation"]);
    }
    for (const s of json?.individual?.pastExamSents ?? []) {
      push(s.en, s.zh);
    }
    for (const c of extractCollinsExamples(json)) {
      push(c.en, c.zh);
    }

    if (!rawList.length) {
      attempted.add(key);
      return [];
    }

    const stem = key.includes(" ") ? key.split(/\s+/)[0] : key.slice(0, Math.min(key.length, 4));
    const stemRe = stem.length >= 3 ? new RegExp(`\\b${stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i") : null;
    const stemMatched = stemRe ? rawList.filter((c) => stemRe.test(c.en)) : rawList;
    // 优先使用命中词干的例句；遇到不规则变化词（如 teach/taught）全部未命中时降级保留原始例句
    const pool = stemMatched.length ? stemMatched : rawList;

    const maxPreferred = opts?.preferShort ? 85 : 140;
    const score = (en: string) => {
      const len = en.length;
      const fragmentPenalty = /^(\.{2,}|…)/.test(en) ? 200 : 0;
      const lengthPenalty = len <= maxPreferred ? 0 : 120 + (len - maxPreferred);
      return fragmentPenalty + lengthPenalty + Math.abs(len - 52);
    };
    pool.sort((a, b) => score(a.en) - score(b.en));
    const examples = pool.slice(0, 3);

    const merged = opts?.existing?.length
      ? [...examples, ...opts.existing.filter((e) => !examples.some((x) => x.en.toLowerCase() === e.en.toLowerCase()))].slice(0, 4)
      : examples;

    // 永久缓存进 word_ai_deepseek，以后直接读本地库零网络请求
    const existing = await prisma.wordAiDeepseek.findUnique({ where: { wordId }, select: { wordId: true } });
    if (existing) {
      await prisma.wordAiDeepseek.update({ where: { wordId }, data: { examples: merged, generatedAt: new Date() } });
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
