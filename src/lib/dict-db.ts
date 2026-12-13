import { PrismaClient } from "@prisma/client";
import { prisma } from "./db";
import { inflectionOf, mergeDictRows, wordCreateData, type DictFields, type DictRow } from "./dict";

/** 按小写拼写批量查 dict_entry，大小写变体合并后返回可写入 word 表的词典字段 */
export async function lookupDictFields(spellings: string[], db: PrismaClient = prisma): Promise<Map<string, DictFields>> {
  const out = new Map<string, DictFields>();
  if (!spellings.length) return out;
  const rows = await db.dictEntry.findMany({ where: { spelling: { in: spellings } }, select: { word: true, spelling: true, phonetic: true, definition: true, translation: true, collins: true, oxford: true, tag: true, bnc: true, frq: true, exchange: true } });
  const groups = new Map<string, DictRow[]>();
  for (const r of rows) (groups.get(r.spelling) ?? groups.set(r.spelling, []).get(r.spelling)!).push(r);
  for (const [spelling, g] of groups) out.set(spelling, mergeDictRows(g));
  return out;
}

/** 词典里这些拼写各自写着的原形（exchange 的 0:，plumes → plume，小写）；不是变形的不在结果里。有小写那行就只看它 */
export async function dictLemmas(spellings: string[], db: PrismaClient = prisma): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!spellings.length) return out;
  const rows = await db.dictEntry.findMany({ where: { spelling: { in: spellings } }, select: { word: true, spelling: true, exchange: true } });
  rows.sort((a, b) => Number(b.word === b.spelling) - Number(a.word === a.spelling));
  const seen = new Set<string>();
  for (const r of rows) {
    if (seen.has(r.spelling)) continue;
    seen.add(r.spelling);
    const base = inflectionOf(r);
    if (base) out.set(r.spelling, base.toLowerCase());
  }
  return out;
}

const onlineMisses = new Set<string>();

/** 在线有道词典兜底（用于精简 dict_entry 后查到冷门词时按需拉取释义和音标） */
export async function fetchYoudaoDict(spelling: string): Promise<DictFields | null> {
  const key = spelling.trim().toLowerCase();
  if (!key || onlineMisses.has(key)) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3000);
  try {
    const res = await fetch(`https://dict.youdao.com/jsonapi?q=${encodeURIComponent(key)}`, {
      signal: ctrl.signal,
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      ec?: {
        word?: Array<{
          usphone?: string;
          ukphone?: string;
          "return-phrase"?: { l?: { i?: string } };
          trs?: Array<{ tr?: Array<{ l?: { i?: string[] } }> }>;
        }>;
      };
    };
    const w = json?.ec?.word?.[0];
    if (!w) {
      onlineMisses.add(key);
      return null;
    }
    const lines: string[] = [];
    for (const t of w.trs ?? []) {
      const s = t.tr?.[0]?.l?.i?.[0]?.trim();
      if (s) lines.push(s);
    }
    if (!lines.length) {
      onlineMisses.add(key);
      return null;
    }
    const retPhrase = w["return-phrase"]?.l?.i?.trim();
    const display = retPhrase && retPhrase.toLowerCase() === key && retPhrase !== key ? retPhrase : null;
    return {
      display,
      phonetic: (w.usphone || w.ukphone || "").trim() || null,
      definition: null,
      translation: lines.join("\n"),
      collins: null,
      oxford: false,
      tags: [],
      bnc: null,
      frq: null,
      exchange: null,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 取词条，没有则新建；新建时优先从 dict_entry 取，未命中时按需从有道在线拉取 */
export async function getOrCreateWord(spelling: string) {
  const found = await prisma.word.findUnique({ where: { spelling } });
  if (found) return found;
  const dict = (await lookupDictFields([spelling])).get(spelling) ?? (await fetchYoudaoDict(spelling)) ?? undefined;
  try {
    return await prisma.word.create({ data: wordCreateData(spelling, dict) });
  } catch {
    // 并发下另一个请求刚插入了同一拼写：唯一键冲突时改读已存在的行，不要 500（审计 F179）
    const again = await prisma.word.findUnique({ where: { spelling } });
    if (again) return again;
    throw new Error(`建词失败：${spelling}`);
  }
}

/**
 * 详情页用：优先取 word 行；词表里没有就查 dict_entry，再未命中则在线查有道合成虚拟词条。
 */
export async function findWordOrDict(spelling: string) {
  const found = await prisma.word.findUnique({ where: { spelling } });
  if (found) return found;
  const dict = (await lookupDictFields([spelling])).get(spelling) ?? (await fetchYoudaoDict(spelling));
  return dict ? { id: "", ...wordCreateData(spelling, dict) } : null;
}

/** 备注 / 反馈用：只给词表或词典（含在线兜底）里有的词建行，挡住用任意合法拼写灌全局词表（审计 F011） */
export async function getOrCreateKnownWord(spelling: string) {
  const found = await prisma.word.findUnique({ where: { spelling } });
  if (found) return found;
  const dict = (await lookupDictFields([spelling])).get(spelling) ?? (await fetchYoudaoDict(spelling));
  return dict ? getOrCreateWord(spelling) : null;
}
