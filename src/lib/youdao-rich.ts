import { Prisma } from "@prisma/client";
import { prisma } from "./db";
import { extractCollinsExamples } from "./youdao-examples";
import {
  AiEtymologySchema,
  AiExamplesSchema,
  AiFamilySchema,
  AiPhrasesSchema,
  AiSynonymsSchema,
  otherWords,
} from "./ai/schema";

export const RICH_SOURCE = "youdao-rich-v1";

const inflight = new Map<string, Promise<boolean>>();
const missSet = new Set<string>();

const stripHtml = (s: string) =>
  s
    .replace(/<[^>]+>/g, "")
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s{2,}/g, " ")
    .trim();

function clampZh(s: string, max: number): string {
  const clean = s.trim();
  if (clean.length <= max) return clean;
  const sub = clean.slice(0, max);
  const lastStop = Math.max(sub.lastIndexOf("。"), sub.lastIndexOf("；"), sub.lastIndexOf("，"));
  return (lastStop >= Math.floor(max * 0.5) ? sub.slice(0, lastStop + 1) : sub.slice(0, max - 1) + "…").trim();
}

function cleanPosTag(raw: string): string {
  const p = raw.trim().toLowerCase().replace(/\s+/g, "");
  if (!p) return "";
  if (p === "vt." || p === "vi." || p === "vt.&vi.") return "v.";
  if (p === "a.") return "adj.";
  if (p === "ad.") return "adv.";
  return p.slice(0, 12);
}

function extractOxfordPhrases(ox: unknown): Array<{ en: string; zh: string }> {
  const out: Array<{ en: string; zh: string }> = [];
  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const obj = node as Record<string, unknown>;
    if (typeof obj.en === "string" && (typeof obj.ch === "string" || typeof obj.zh === "string")) {
      const en = stripHtml(obj.en);
      const zh = stripHtml(String(obj.ch || obj.zh));
      if (en && zh && en.includes(" ") && !/[.!?]/.test(en) && en.length <= 42 && en.split(/\s+/).length <= 5) {
        out.push({ en, zh: clampZh(zh, 58) });
      }
    }
    for (const v of Object.values(obj)) walk(v);
  };
  walk(ox);
  return out;
}

function parseEtymology(etyms: Array<{ source?: string; desc?: string; value?: string }>): {
  origin?: string | null;
  parts: Array<{ part: string; meaning: string }>;
} | null {
  if (!etyms.length) return null;
  // 优先童理民词源（结构最严谨），其次有道/其他深度词源
  const sorted = [...etyms].sort((a, b) => {
    const score = (src?: string) => (src?.includes("童理民") ? 3 : src?.includes("有道") ? 2 : 1);
    return score(b.source) - score(a.source);
  });

  const parts: Array<{ part: string; meaning: string }> = [];
  const originPieces: string[] = [];

  for (const e of sorted) {
    const val = stripHtml(String(e.value || "")).replace(/\s*\n+\s*/g, " ");
    if (!val) continue;
    // 识别「词根词缀：con-共同 + -strain-束缚 → ...」
    const affixMatch = val.match(/词根词缀[：:]\s*([^→\n]+)/);
    if (affixMatch && parts.length === 0) {
      const chunks = affixMatch[1].split(/\s*\+\s*/);
      for (const ch of chunks) {
        const m = ch.trim().match(/^([a-zA-Z-]+)\s*([^\s].*)$/);
        if (m) {
          const part = m[1].trim().slice(0, 28);
          const meaning = m[2].replace(/^[\s=：:()（）]+|[\s()（）]+$/g, "").trim().slice(0, 58);
          if (part && meaning && parts.length < 4) parts.push({ part, meaning });
        }
      }
    }
    if (!originPieces.some((x) => x.includes(val.slice(0, 16)))) {
      originPieces.push(val);
    }
  }

  const rawOrigin = originPieces.join(" ").trim();
  const origin = rawOrigin ? clampZh(rawOrigin, 290) : null;
  if (!origin && !parts.length) return null;
  const parsed = AiEtymologySchema.safeParse({ origin, parts });
  return parsed.success ? parsed.data : null;
}

export type RichWordPayload = {
  phoneticUs: string | null;
  phoneticUk: string | null;
  translation: string | null;
  examples: Array<{ en: string; zh: string; level?: number }> | null;
  phrases: Array<{ en: string; zh: string }> | null;
  synonyms: Array<{ w: string; m: string }> | null;
  family: Array<{ w: string; pos: string; zh: string }> | null;
  etymology: { origin?: string | null; parts: Array<{ part: string; meaning: string }> } | null;
  mnemonic: string | null;
};

/** 从有道聚合权威接口（童理民词源 + 真题/双语例句 + 牛津10/固定搭配 + 标准IPA）拉取并按 schema 严格清洗 */
export async function fetchYoudaoRich(spelling: string): Promise<RichWordPayload | null> {
  const key = spelling.trim().toLowerCase();
  if (!key || missSet.has(key)) return null;

  let json: Record<string, unknown> | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    try {
      const res = await fetch(`https://dict.youdao.com/jsonapi?q=${encodeURIComponent(key)}`, {
        signal: ctrl.signal,
        headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
      });
      if (res.ok) {
        json = (await res.json()) as Record<string, unknown>;
        break;
      }
    } catch {
      // 重试一次
    } finally {
      clearTimeout(timer);
    }
  }
  if (!json) return null;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const j = json as any;

  // 1. 标准 IPA 音标
  const rawUs = String(j.ec?.word?.[0]?.usphone || j.simple?.word?.[0]?.usphone || "").replace(/^\/|\/$/g, "").trim();
  const rawUk = String(j.ec?.word?.[0]?.ukphone || j.simple?.word?.[0]?.ukphone || "").replace(/^\/|\/$/g, "").trim();
  const phoneticUs = rawUs ? `/${rawUs}/` : rawUk ? `/${rawUk}/` : null;
  const phoneticUk = rawUk ? `/${rawUk}/` : phoneticUs;

  // 2. 规范简明中文释义（自带完整词性）
  const trLines: string[] = [];
  for (const t of j.ec?.word?.[0]?.trs ?? []) {
    const s = stripHtml(String(t?.tr?.[0]?.l?.i?.[0] || ""));
    if (s) trLines.push(s);
  }
  const translation = trLines.length ? trLines.join("\n") : null;

  // 3. 精选双语例句（优先精炼短句 28~95 字符，其次四六级/考研真题）
  const exCandidates: Array<{ en: string; zh: string; level?: number }> = [];
  const exSeen = new Set<string>();
  const pushEx = (enRaw: unknown, zhRaw: unknown, level: number) => {
    const en = stripHtml(String(enRaw || ""));
    const zh = stripHtml(String(zhRaw || ""));
    if (en.length < 12 || en.length > 180 || zh.length < 3) return;
    // 若当前词是普通小写词，跳过句中首字母大写的人名/地名乌龙例句（如 "Ann Grand is a visual thinker."）
    if (/^[a-z]+$/.test(key)) {
      const capWord = key[0].toUpperCase() + key.slice(1);
      const hasMidCap = new RegExp(`(?<=\\s)${capWord}\\b`).test(en);
      const hasLower = new RegExp(`\\b${key}(?:s|es|ed|ing|er|est|ly)?\\b`).test(en);
      if (hasMidCap && !hasLower) return;
    }
    const k = en.toLowerCase();
    if (exSeen.has(k)) return;
    exSeen.add(k);
    exCandidates.push({ en, zh: clampZh(zh, 118), level });
  };
  for (const p of j.blng_sents_part?.["sentence-pair"] ?? []) {
    pushEx(p?.sentence, p?.["sentence-translation"], 2);
  }
  for (const s of j.individual?.pastExamSents ?? []) {
    pushEx(s?.en, s?.zh, 2);
  }
  for (const c of extractCollinsExamples(j)) {
    pushEx(c.en, c.zh, 2);
  }
  const exRank = (en: string) => {
    const fragmentPenalty = /^(\.{2,}|…)/.test(en) ? 200 : 0;
    return fragmentPenalty + (en.length >= 28 && en.length <= 92 ? Math.abs(en.length - 58) : 120 + Math.abs(en.length - 58));
  };
  exCandidates.sort((a, b) => exRank(a.en) - exRank(b.en));
  const exList = exCandidates.slice(0, 3);
  const examples = exList.length ? (AiExamplesSchema.safeParse(exList).data ?? null) : null;

  // 4. 纯正词组搭配（有道 phrs + 牛津高阶 10 版，严格 <= 5 词、无句末标点）
  const phrList: Array<{ en: string; zh: string }> = [];
  const phrSeen = new Set<string>();
  const pushPhr = (enRaw: unknown, zhRaw: unknown) => {
    const en = stripHtml(String(enRaw || ""));
    const zh = stripHtml(String(zhRaw || ""));
    if (!en || !zh || !en.includes(" ") || /[.!?]/.test(en) || en.length > 42 || en.split(/\s+/).length > 5) return;
    const k = en.toLowerCase();
    if (phrSeen.has(k)) return;
    phrSeen.add(k);
    phrList.push({ en, zh: clampZh(zh, 58) });
  };
  for (const p of j.phrs?.phrs ?? []) {
    pushPhr(p?.phr?.headword?.l?.i, p?.phr?.trs?.[0]?.tr?.l?.i);
    if (phrList.length >= 5) break;
  }
  if (phrList.length < 5) {
    for (const p of extractOxfordPhrases(j.oxfordAdvanceTen)) {
      pushPhr(p.en, p.zh);
      if (phrList.length >= 5) break;
    }
  }
  const phrases = phrList.length ? (AiPhrasesSchema.safeParse(phrList).data ?? null) : null;

  // 5. 同根派生（rel_word）
  const famRaw: Array<{ w: string; pos: string; zh: string }> = [];
  for (const r of j.rel_word?.rels ?? []) {
    const pos = cleanPosTag(String(r?.rel?.pos || ""));
    for (const x of r?.rel?.words ?? []) {
      const w = String(x?.word || "").trim();
      const zh = clampZh(stripHtml(String(x?.tran || "")).replace(/^\[[^\]]*\]\s*/, ""), 38);
      if (w && w.length <= 38 && zh) famRaw.push({ w, pos, zh });
    }
  }
  const famFiltered = otherWords(famRaw, key).slice(0, 8);
  const family = famFiltered.length ? (AiFamilySchema.safeParse(famFiltered).data ?? null) : null;

  // 6. 精准近义词（syno）
  const synRaw: Array<{ w: string; m: string }> = [];
  for (const s of j.syno?.synos ?? []) {
    const pos = cleanPosTag(String(s?.syno?.pos || ""));
    const tran = stripHtml(String(s?.syno?.tran || "")).replace(/^\[[^\]]*\]\s*/, "");
    const m = clampZh(pos ? `${pos} ${tran}` : tran, 48);
    for (const x of s?.syno?.ws ?? []) {
      const w = String(x?.w || "").trim();
      if (w && w.length <= 38 && m) synRaw.push({ w, m });
    }
  }
  const synFiltered = otherWords(synRaw, key).slice(0, 6);
  const synonyms = synFiltered.length ? (AiSynonymsSchema.safeParse(synFiltered).data ?? null) : null;

  // 7. 顶级词源（童理民 + 有道深度词源）
  const etymology = parseEtymology(j.etym?.etyms?.zh ?? []);

  // 8. 助记
  const rawMn = stripHtml(String(j.individual?.mnemonic?.method || j.individual?.mnemonic?.text || ""));
  const mnemonic = rawMn ? clampZh(rawMn, 180) : null;

  if (!phoneticUs && !translation && !examples && !phrases && !etymology && !family && !synonyms) {
    missSet.add(key);
    return null;
  }

  return { phoneticUs, phoneticUk, translation, examples, phrases, synonyms, family, etymology, mnemonic };
}

/** 将权威词源写入云端 word + word_ai_deepseek（覆盖旧版 kajweb，打标 source=youdao-rich-v1） */
export async function upgradeWordWithYoudaoRich(wordId: string, spelling: string): Promise<boolean> {
  if (!wordId) return false;
  const key = `${wordId}:${spelling.toLowerCase()}`;
  const existing = inflight.get(key);
  if (existing) return existing;

  const task = (async () => {
    const rich = await fetchYoudaoRich(spelling);
    if (!rich) return false;

    const wordPatch: Prisma.WordUpdateInput = {};
    if (rich.phoneticUs) wordPatch.phonetic = rich.phoneticUs.replace(/^\/|\/$/g, "");
    if (rich.translation) wordPatch.translation = rich.translation;
    if (Object.keys(wordPatch).length > 0) {
      await prisma.word.update({ where: { id: wordId }, data: wordPatch }).catch(() => {});
    }

    const aiData = {
      phoneticUs: rich.phoneticUs,
      phoneticUk: rich.phoneticUk,
      examples: rich.examples ?? Prisma.JsonNull,
      phrases: rich.phrases ?? Prisma.JsonNull,
      collocations: Prisma.JsonNull,
      synonyms: rich.synonyms ?? Prisma.JsonNull,
      family: rich.family ?? Prisma.JsonNull,
      etymology: rich.etymology ?? Prisma.JsonNull,
      mnemonic: rich.mnemonic,
      source: RICH_SOURCE,
      generatedAt: new Date(),
    };

    await prisma.wordAiDeepseek.upsert({
      where: { wordId },
      create: { wordId, ...aiData },
      update: aiData,
    });
    return true;
  })().finally(() => {
    inflight.delete(key);
  });

  inflight.set(key, task);
  return task;
}
