import "dotenv/config";
import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const DIR = join(process.cwd(), "..", ".local", "kajweb-json");

const clip = (s: unknown, max: number) => {
  if (typeof s !== "string") return "";
  return s.replace(/\s+/g, " ").trim().slice(0, max);
};

const normPos = (p: unknown) => {
  const s = clip(p, 12).replace(/\.$/, "");
  return s ? `${s}.` : "";
};

const normPhone = (p: unknown) => {
  const s = clip(p, 40).replace(/^\/|\/$/g, "");
  return s ? `/${s}/` : null;
};

type ParsedEntry = {
  spelling: string;
  phoneticUs: string | null;
  phoneticUk: string | null;
  core: string;
  corePos: string | null;
  meanings: Array<{ pos: string; senses: Array<{ zh: string; en?: string | null }> }>;
  examples: Array<{ en: string; zh: string; level?: number }>;
  phrases: Array<{ en: string; zh: string }>;
  synonyms: Array<{ w: string; m: string }>;
  family: Array<{ w: string; pos: string; zh: string }>;
  mnemonic: string | null;
  score: number;
};

function parseLine(line: string): ParsedEntry | null {
  let raw: any;
  try { raw = JSON.parse(line); } catch { return null; }
  const c = raw?.content?.word?.content;
  const head = clip(raw?.headWord ?? raw?.content?.word?.wordHead, 80);
  if (!c || !head) return null;
  const spelling = head.toLowerCase();

  // 1. 释义（按词性分组，精炼高频）
  const meaningMap = new Map<string, Array<{ zh: string; en?: string | null }>>();
  const trans: any[] = Array.isArray(c.trans) ? c.trans : [];
  for (const t of trans) {
    const zh = clip(t?.tranCn, 40).replace(/,\s*/g, "，").replace(/;\s*/g, "；");
    if (!zh) continue;
    const pos = normPos(t?.pos);
    const en = clip(t?.tranOther, 160) || null;
    const list = meaningMap.get(pos) ?? [];
    if (list.length < 6 && !list.some((x) => x.zh === zh)) list.push({ zh, en });
    meaningMap.set(pos, list);
  }
  const meanings = [...meaningMap.entries()].slice(0, 6).map(([pos, senses]) => ({ pos, senses }));
  if (!meanings.length) return null;

  const corePos = meanings[0].pos || null;
  const core = clip(meanings[0].senses.map((s) => s.zh).join("；"), 30);

  // 2. 双语例句（严格过滤：非完整句的短语归入 phrases，不混入例句）
  const examples: Array<{ en: string; zh: string; level?: number }> = [];
  const phrases: Array<{ en: string; zh: string }> = [];
  const isFullSentence = (s: string) => {
    const words = s.trim().split(/\s+/).filter(Boolean);
    return words.length >= 3 && /[.!?]["'”’)]?$/.test(s.trim());
  };
  const sents: any[] = Array.isArray(c.sentence?.sentences) ? c.sentence.sentences : [];
  for (const s of sents) {
    const en = clip(s?.sContent, 220);
    const zh = clip(s?.sCn, 120);
    if (!en || !zh) continue;
    if (isFullSentence(en)) {
      if (examples.length < 5 && !examples.some((x) => x.en === en)) examples.push({ en, zh, level: 2 });
    } else if (en.length <= 80 && zh.length <= 60) {
      if (phrases.length < 6 && !phrases.some((x) => x.en === en)) {
        phrases.push({ en, zh: zh.replace(/,\s*/g, "，").replace(/;\s*/g, "；") });
      }
    }
  }

  // 3. 词组搭配
  const phs: any[] = Array.isArray(c.phrase?.phrases) ? c.phrase.phrases : [];
  for (const p of phs) {
    const en = clip(p?.pContent, 80);
    const zh = clip(p?.pCn, 60).replace(/,\s*/g, "，").replace(/;\s*/g, "；");
    if (en && zh && !phrases.some((x) => x.en === en)) phrases.push({ en, zh });
    if (phrases.length >= 6) break;
  }

  // 4. 近义词
  const synonyms: Array<{ w: string; m: string }> = [];
  const synos: any[] = Array.isArray(c.syno?.synos) ? c.syno.synos : [];
  for (const g of synos) {
    const m = clip(`${normPos(g?.pos)} ${g?.tran ?? ""}`, 50).replace(/,\s*/g, "，");
    const hwds: any[] = Array.isArray(g?.hwds) ? g.hwds : [];
    for (const h of hwds) {
      const w = clip(h?.w, 40);
      if (w && w.toLowerCase() !== spelling && !synonyms.some((x) => x.w.toLowerCase() === w.toLowerCase())) {
        synonyms.push({ w, m: m || "近义词" });
      }
      if (synonyms.length >= 6) break;
    }
    if (synonyms.length >= 6) break;
  }

  // 5. 派生/同根词
  const family: Array<{ w: string; pos: string; zh: string }> = [];
  const rels: any[] = Array.isArray(c.relWord?.rels) ? c.relWord.rels : [];
  for (const r of rels) {
    const pos = normPos(r?.pos);
    const ws: any[] = Array.isArray(r?.words) ? r.words : [];
    for (const item of ws) {
      const w = clip(item?.hwd, 40);
      const zh = clip(item?.tran, 40).replace(/,\s*/g, "，").replace(/;\s*/g, "；");
      if (w && zh && w.toLowerCase() !== spelling && !family.some((x) => x.w.toLowerCase() === w.toLowerCase())) {
        family.push({ w, pos, zh });
      }
      if (family.length >= 8) break;
    }
    if (family.length >= 8) break;
  }

  const mnemonic = clip(c.remMethod?.val, 120) || null;
  const score = examples.length * 4 + phrases.length * 3 + family.length * 2 + synonyms.length * 2 + meanings.length;

  return {
    spelling,
    phoneticUs: normPhone(c.usphone),
    phoneticUk: normPhone(c.ukphone),
    core,
    corePos,
    meanings,
    examples,
    phrases,
    synonyms,
    family,
    mnemonic,
    score,
  };
}

const POS_CODE: Record<string, string> = { n: "n", v: "v", vt: "v", vi: "v", adj: "a", a: "a", adv: "r", r: "r", prep: "i", conj: "c", pron: "p", int: "u", interj: "u", art: "d", num: "m" };
function parsePosFreq(posStr?: string | null): Map<string, number> {
  const m = new Map<string, number>();
  if (!posStr) return m;
  for (const part of posStr.split("/")) {
    const [k, v] = part.split(":");
    const n = Number(v);
    if (k && Number.isFinite(n)) m.set(k.toLowerCase(), Math.max(m.get(k.toLowerCase()) ?? 0, n));
  }
  return m;
}
function sortMeaningsByFreq(meanings: ParsedEntry["meanings"], posStr?: string | null) {
  if (meanings.length <= 1 || !posStr) return meanings;
  const freq = parsePosFreq(posStr);
  if (!freq.size) return meanings;
  const score = (pos: string) => {
    const first = pos.toLowerCase().replace(/[^a-z]+/g, " ").trim().split(/\s+/)[0] ?? "";
    return freq.get(POS_CODE[first] ?? first) ?? -1;
  };
  return meanings.slice().sort((a, b) => score(b.pos) - score(a.pos));
}

function mergeEntries(a: ParsedEntry, b: ParsedEntry): ParsedEntry {
  // 合并词性释义（不丢失基础义项，也不丢失高阶义项）
  const mMap = new Map<string, Array<{ zh: string; en?: string | null }>>();
  for (const src of [a, b]) {
    for (const grp of src.meanings) {
      const list = mMap.get(grp.pos) ?? [];
      for (const s of grp.senses) {
        if (list.length < 6 && !list.some((x) => x.zh === s.zh)) list.push(s);
      }
      mMap.set(grp.pos, list);
    }
  }
  const meanings = [...mMap.entries()].slice(0, 6).map(([pos, senses]) => ({ pos, senses }));
  const examples = [...a.examples];
  for (const e of b.examples) if (examples.length < 5 && !examples.some((x) => x.en === e.en)) examples.push(e);
  const phrases = [...a.phrases];
  for (const p of b.phrases) if (phrases.length < 6 && !phrases.some((x) => x.en === p.en)) phrases.push(p);
  const synonyms = [...a.synonyms];
  for (const s of b.synonyms) if (synonyms.length < 6 && !synonyms.some((x) => x.w.toLowerCase() === s.w.toLowerCase())) synonyms.push(s);
  const family = [...a.family];
  for (const f of b.family) if (family.length < 8 && !family.some((x) => x.w.toLowerCase() === f.w.toLowerCase())) family.push(f);
  return {
    spelling: a.spelling,
    phoneticUs: a.phoneticUs || b.phoneticUs,
    phoneticUk: a.phoneticUk || b.phoneticUk,
    core: a.core,
    corePos: a.corePos,
    meanings,
    examples,
    phrases,
    synonyms,
    family,
    mnemonic: a.mnemonic || b.mnemonic,
    score: a.score + b.score,
  };
}

async function main() {
  const files = readdirSync(DIR).filter((f) => f.endsWith(".json"));
  // 基础词书排前（小学/初中/高中/四级/六级优先），确保常见义项先入为主
  const rankFile = (f: string) => {
    if (/XiaoXue/i.test(f)) return 1;
    if (/ChuZhong/i.test(f)) return 2;
    if (/GaoZhong/i.test(f)) return 3;
    if (/CET4/i.test(f)) return 4;
    if (/CET6/i.test(f)) return 5;
    if (/KaoYan/i.test(f)) return 6;
    return 7;
  };
  files.sort((a, b) => rankFile(a) - rankFile(b));

  console.log(`扫描 ${files.length} 个词书文件（全词性合并模式）...`);
  const best = new Map<string, ParsedEntry>();
  for (const f of files) {
    const text = readFileSync(join(DIR, f), "utf8");
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const item = parseLine(line);
      if (!item) continue;
      const prev = best.get(item.spelling);
      best.set(item.spelling, prev ? mergeEntries(prev, item) : item);
    }
  }
  console.log(`合并去重后共 ${best.size} 个精编词条，匹配本地 word 表与词性频率...`);

  const [words, dictPosRows] = await Promise.all([
    prisma.word.findMany({ select: { id: true, spelling: true } }),
    prisma.dictEntry.findMany({ where: { pos: { not: null } }, select: { spelling: true, pos: true } }),
  ]);
  const idBySpelling = new Map(words.map((w) => [w.spelling.toLowerCase(), w.id]));
  const posBySpelling = new Map<string, string>();
  for (const d of dictPosRows) if (d.pos && !posBySpelling.has(d.spelling)) posBySpelling.set(d.spelling, d.pos);

  const rows: any[] = [];
  for (const [sp, e] of best) {
    const wordId = idBySpelling.get(sp);
    if (!wordId) continue;
    const sortedMeanings = sortMeaningsByFreq(e.meanings, posBySpelling.get(sp));
    const corePos = sortedMeanings[0]?.pos || e.corePos;
    const core = clip(sortedMeanings[0]?.senses.map((s) => s.zh).join("；") || e.core, 30);
    rows.push({
      wordId,
      phoneticUs: e.phoneticUs,
      phoneticUk: e.phoneticUk,
      core,
      corePos,
      meanings: sortedMeanings,
      examples: e.examples.length ? e.examples : undefined,
      phrases: e.phrases.length ? e.phrases : undefined,
      synonyms: e.synonyms.length ? e.synonyms : undefined,
      family: e.family.length ? e.family : undefined,
      mnemonic: e.mnemonic,
      source: "kajweb-dict",
    });
  }

  console.log(`命中本地词库 ${rows.length} 个词，开始写入 word_ai_deepseek...`);
  await prisma.wordAiDeepseek.deleteMany({ where: { source: "kajweb-dict" } });
  let written = 0;
  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500);
    await prisma.wordAiDeepseek.createMany({ data: chunk, skipDuplicates: true });
    written += chunk.length;
    process.stdout.write(`已写入 ${written}/${rows.length}\r`);
  }
  console.log(`\n全部完成！成功导入 ${written} 个精编词条（含双语例句、词组搭配、派生与近义）。`);
}

main().catch((e) => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
