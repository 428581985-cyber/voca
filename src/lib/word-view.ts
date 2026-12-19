import { firstDef, firstDefParts, formatPhonetic, normalizePos, parseExchange, parseTranslation } from "./dict";
import {
  AiAntonymsSchema, AiCognatesSchema, AiCollocationsSchema, AiConfusablesSchema, AiEtymologySchema, AiExamplesSchema, AiFamilySchema, AiMeaningsSchema,
  AiMistakesSchema, AiPatternsSchema, AiPhrasesSchema, AiSynonymsSchema, otherWords, parseAi,
  type AiAntonyms, type AiCognates, type AiConfusables, type AiEtymology, type AiExamples, type AiFamily, type AiMeanings, type AiMistakes, type AiPairs, type AiPatterns, type AiSynonyms,
} from "./ai/schema";
import type { AiProvider } from "./ai/providers";

/** word 表里展示要用的词典字段 */
export type DictPart = { phonetic?: string | null; translation?: string | null; definition?: string | null; exchange?: string | null };
/** 某一家厂商表（word_ai_*）的一行；JSONB 列按契约解析 */
export type AiInput = {
  phoneticUs?: string | null; phoneticUk?: string | null; core?: string | null;
  meanings?: unknown; examples?: unknown; collocations?: unknown; phrases?: unknown; patterns?: unknown;
  usage?: string | null; synonyms?: unknown; antonyms?: unknown; confusables?: unknown; mistakes?: unknown;
  family?: unknown; cognates?: unknown; mnemonic?: string | null; etymology?: unknown;
};

/**
 * 词条展示视图（需求 3.2.5）：把词典字段与所选厂商的 AI 字段合成前端要的对象，AI 字段为空时用词典兜底：
 * 音标 phonetic_us / uk → 词典音标；主释义 core → 词典第一条；释义块 meanings → 词典释义（只有中文）；
 * 其余内容块没有就是空数组 / null，界面整块不显示。
 */
export type WordView = {
  /** 数据来自哪家厂商；null = 只有词典 */
  provider: AiProvider | null;
  phonetic: { us: string; uk: string } | null;
  core: string | null;
  /** 主释义是否来自 AI（否则是词典第一条） */
  coreFromAi: boolean;
  meanings: AiMeanings;
  /** 释义块来源：ai 有英文解释与小例句；dict 只有中文；none 没有释义 */
  meaningsSource: "ai" | "dict" | "none";
  examples: AiExamples;
  collocations: AiPairs; phrases: AiPairs; patterns: AiPatterns;
  usage: string | null; synonyms: AiSynonyms; antonyms: AiAntonyms; confusables: AiConfusables; mistakes: AiMistakes;
  family: AiFamily; cognates: AiCognates; mnemonic: string | null; etymology: AiEtymology | null;
  /** 词形变化（词典 exchange）：过去式、分词、复数、比较级等；原形词条列变形，变形词条列原形 */
  inflections: Array<{ w: string; label: string }>;
  /** 是否有任何 AI 字段 */
  hasAi: boolean;
};

const EXCHANGE_LABEL: Record<string, string> = { "0": "原形", p: "过去式", d: "过去分词", i: "现在分词", "3": "第三人称单数", s: "复数", r: "比较级", t: "最高级" };
/** 词典 exchange → 展示用的变形列表，同一形式合并标签（abandoned：过去式 / 过去分词） */
export function inflectionsOf(spelling: string, exchange: string | null | undefined): Array<{ w: string; label: string }> {
  const ex = parseExchange(exchange);
  const byForm = new Map<string, string[]>();
  for (const k of ["0", "p", "d", "i", "s", "3", "r", "t"]) {
    const w = ex[k]?.trim().toLowerCase();
    if (!w || w === spelling) continue;
    (byForm.get(w) ?? byForm.set(w, []).get(w)!).push(EXCHANGE_LABEL[k]);
  }
  return Array.from(byForm, ([w, labels]) => ({ w, label: labels.join(" / ") }));
}

/**
 * 点词小框的「也是 find 的过去式 / 过去分词」：词条本身是别的词的变形（exchange 有 0: 原形，found、ground、better）时给出原形与变形类型；
 * 核心义里已经写了原形（left：…leave 的过去式和过去分词）就不重复。不是变形返回 null
 */
export function lemmaHint(spelling: string, exchange: string | null | undefined, core: string | null | undefined): { base: string; label: string } | null {
  const ex = parseExchange(exchange);
  const base = ex["0"]?.trim().toLowerCase();
  if (!base || base === spelling.toLowerCase()) return null;
  const esc = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (core && new RegExp(`(^|[^a-z])${esc}([^a-z]|$)`, "i").test(core)) return null;
  const types = ex["1"] ?? "";
  const labels = ["p", "d", "i", "s", "3", "r", "t"].filter((k) => types.includes(k)).map((k) => EXCHANGE_LABEL[k]);
  return { base, label: labels.length ? labels.join(" / ") : "变形" };
}

const text = (s: string | null | undefined) => (s && s.trim() ? s.trim() : null);

/**
 * 音标去重清洗：ECDICT 里同一读音被逗号/斜杠/分号拼了两遍（如 `/ʌnˈjuːʒuəliˌʌnˈjuːʒuəli/`、`/a, a/`），
 * 或者两个方言音标完全相同（如 `美 /a/ · 英 /a/`）时，只保留一份标准音标 `/a/`。
 */
export function cleanPhonetic(p: string | null | undefined): string | null {
  let s = (p ?? "").trim();
  if (!s) return null;
  // 统一分隔符：, ； ; · 以及「美 /x/ 英 /y/」这类并列 → 单斜杠分段
  s = s.replace(/\s*(?:美|英|us|uk)\s*/gi, "/").replace(/[·•|,，;；]+/g, "/");
  // 折叠连续斜杠，切出各段
  const segs = s.split(/\/+/).map((x) => x.trim()).filter(Boolean);
  if (!segs.length) return null;
  // 去掉「被拼在一起的两份」：`aˌa` / `a a` / `a'a` 这类同段重复
  const dedupeInline = (seg: string): string => {
    const t = seg.trim();
    const n = t.length;
    if (n >= 2 && n % 2 === 0) {
      const half = t.slice(0, n / 2);
      if (half.trim() === t.slice(n / 2).trim()) return half.trim();
    }
    // 中间只隔一个连接符的重复：ʌnˈjuːʒuəliˌʌnˈjuːʒuəli
    for (let i = 1; i < n; i++) {
      const left = t.slice(0, i).trim();
      const rest = t.slice(i + 1).trim();
      if (!left || !rest || left.length < 2) continue;
      if (!/[ˌˌˌ.\-']/.test(t[i])) continue;
      if (left === rest) return left;
    }
    return t;
  };
  const cleaned = segs.map(dedupeInline).filter(Boolean);
  const uniq = Array.from(new Set(cleaned));
  if (!uniq.length) return null;
  return `/${uniq[0]}/`;
}

const DIRTY_MARKS = /[◎●※◆◇★☆#]/g;
const POS_CANON: Record<string, string> = {
  "n.": "n.", "v.": "v.", "vt.": "v.", "vi.": "v.", "vt.&vi.": "v.", "vi.&vt.": "v.",
  "v.&n.": "", "n.&v.": "", "n&v.": "", "na.": "",
  "a.": "adj.", "adj.": "adj.", "ad.": "adv.", "adv.": "adv.",
  "prep.": "prep.", "conj.": "conj.", "pron.": "pron.", "art.": "art.", "num.": "num.",
  "int.": "interj.", "interj.": "interj.", "aux.": "aux.",
};

function canonPos(raw: string | null | undefined): string {
  const p = normalizePos(raw).toLowerCase().replace(/\s+/g, "");
  if (!p) return "";
  if (p in POS_CANON) return POS_CANON[p];
  if (/^(vt|vi)\.?$/.test(p)) return "v.";
  if (/^(adj|adv|prep|conj|pron|art|num|interj|aux|n|v)\.$/.test(p)) return p;
  return "";
}

function cleanGlossText(s: string): string {
  return s
    .replace(DIRTY_MARKS, "")
    .replace(/\[[^\]]*\]\s*/g, "")
    .replace(/【[^】]*】\s*/g, "")
    .replace(/[（(][^）)]*[a-zA-Z][^）)]*[）)]/g, "")
    .replace(/^\([^)]*\)\s*/g, "")
    .replace(/^（[^）]*）\s*/g, "")
    .replace(/,\s*/g, "，")
    .replace(/;\s*/g, "；")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function cleanPairs(list: AiPairs | null): AiPairs {
  return (list ?? [])
    .map((p) => ({
      en: p.en.replace(DIRTY_MARKS, "").replace(/\s{2,}/g, " ").trim(),
      zh: p.zh.replace(DIRTY_MARKS, "").replace(/\s{2,}/g, " ").trim(),
    }))
    .filter((p) => {
      if (!p.en || !p.zh) return false;
      // 过滤混入词组栏的整句/长从句（如 "the wicked stepmother in the fairy tale"）：仅保留真正的短语搭配
      if (/[.!?]/.test(p.en)) return false;
      if (p.en.length > 42) return false;
      if (p.en.split(/\s+/).length > 5) return false;
      return true;
    });
}

function inferPosFromDef(definition?: string | null, firstZh?: string): string {
  if (definition) {
    const m = definition.trim().match(/^([a-z]+\.)\s/i);
    if (m) {
      const p = canonPos(m[1]);
      if (p) return p;
    }
  }
  if (firstZh) {
    if (/的$/.test(firstZh)) return "adj.";
    if (/地$/.test(firstZh)) return "adv.";
  }
  return "";
}

/** 统一以单一干净的 ECDICT 释义为主源，合并 vt./vi. → v.，丢弃无词性孤儿行与特殊符号；ECDICT 无释义时再回退 AI/词书字段 */
function buildCleanMeanings(translation: string | null | undefined, fallbackAi: AiMeanings | null, definition?: string | null): AiMeanings {
  const fromDict = parseTranslation(translation);
  const rawList: Array<{ pos: string; defs: string[] }> = fromDict.length > 0
    ? fromDict
    : (fallbackAi ?? []).map((m) => ({ pos: m.pos, defs: m.senses.map((s) => s.zh) }));
  if (!rawList.length) return [];

  const byPos = new Map<string, string[]>();
  for (const item of rawList) {
    const pos = canonPos(item.pos);
    const list = byPos.get(pos) ?? [];
    const seen = new Set(list);
    for (const d of item.defs) {
      const cleaned = cleanGlossText(d);
      for (const part of cleaned.split(/[；;，,]+/)) {
        const p = part.trim();
        if (!p || seen.has(p) || /^[a-z]+\.\s*$/i.test(p)) continue;
        seen.add(p);
        if (list.length < 4) list.push(p);
      }
    }
    if (list.length) byPos.set(pos, list);
  }
  if (byPos.size > 1 && byPos.has("")) byPos.delete("");
  if (byPos.size === 1 && byPos.has("")) {
    const defs = byPos.get("")!;
    const inferred = inferPosFromDef(definition, defs[0]);
    if (inferred) {
      byPos.delete("");
      byPos.set(inferred, defs);
    }
  }
  return Array.from(byPos, ([pos, defs]) => ({ pos, senses: defs.map((zh) => ({ zh })) }));
}

export function wordView(dict: DictPart & { spelling?: string }, ai: AiInput | null | undefined, provider: AiProvider | null = null): WordView {
  const a = ai ?? {};
  const aiUs = cleanPhonetic(a.phoneticUs), aiUk = cleanPhonetic(a.phoneticUk);
  const dictPh = cleanPhonetic(formatPhonetic(dict.phonetic));
  const phonetic = aiUs || aiUk ? { us: aiUs ?? aiUk!, uk: aiUk ?? aiUs! } : dictPh ? { us: dictPh, uk: dictPh } : null;
  const aiMeanings = parseAi(AiMeaningsSchema, a.meanings);
  const cleanMeanings = buildCleanMeanings(dict.translation, aiMeanings, dict.definition);
  const dictHasMeanings = parseTranslation(dict.translation).length > 0;
  const firstCleanCore = cleanMeanings[0]?.senses.slice(0, 3).map((s) => s.zh).join("；") || null;
  // 库里已有的资料里不少把本词列进了易混词 / 词族（填充时才开始滤），展示时再滤一遍
  const others = <T extends { w: string }>(list: T[] | null) => otherWords(list ?? [], dict.spelling ?? "");
  // 优先展示简洁自然、确实包含目标词（或词干）、1~2 行可读完的例句
  const rawExamples = parseAi(AiExamplesSchema, a.examples) ?? [];
  const spLower = (dict.spelling ?? "").trim().toLowerCase();
  const spStem = spLower.includes(" ") ? spLower.split(/\s+/)[0] : spLower.slice(0, Math.min(spLower.length, 4));
  const spRe = spStem.length >= 3 ? new RegExp(`\\b${spStem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i") : null;
  const exScore = (en: string) => {
    const len = en.trim().length;
    const matchPenalty = spRe && !spRe.test(en) ? 500 : 0;
    if (len >= 28 && len <= 92) return matchPenalty + Math.abs(len - 58);
    if (len < 28) return matchPenalty + 100 + (28 - len);
    return matchPenalty + 120 + (len - 92);
  };
  const filteredExamples = spRe && rawExamples.some((e) => spRe.test(e.en))
    ? rawExamples.filter((e) => spRe.test(e.en))
    : rawExamples;
  const sortedExamples = filteredExamples.length > 1
    ? [...filteredExamples].sort((x, y) => exScore(x.en) - exScore(y.en))
    : filteredExamples;
  const view: WordView = {
    provider: null,
    phonetic,
    core: firstCleanCore ?? text(a.core) ?? firstDef(dict.translation),
    coreFromAi: !dictHasMeanings && Boolean(text(a.core)),
    meanings: cleanMeanings, meaningsSource: dictHasMeanings ? "dict" : cleanMeanings.length ? "ai" : "none",
    examples: sortedExamples,
    collocations: cleanPairs(parseAi(AiCollocationsSchema, a.collocations)),
    phrases: cleanPairs(parseAi(AiPhrasesSchema, a.phrases)),
    patterns: parseAi(AiPatternsSchema, a.patterns) ?? [],
    usage: text(a.usage),
    synonyms: others(parseAi(AiSynonymsSchema, a.synonyms)),
    antonyms: others(parseAi(AiAntonymsSchema, a.antonyms)),
    confusables: others(parseAi(AiConfusablesSchema, a.confusables)),
    mistakes: parseAi(AiMistakesSchema, a.mistakes) ?? [],
    family: others(parseAi(AiFamilySchema, a.family)),
    cognates: others(parseAi(AiCognatesSchema, a.cognates)),
    mnemonic: text(a.mnemonic),
    etymology: parseAi(AiEtymologySchema, a.etymology),
    inflections: inflectionsOf(dict.spelling ?? "", dict.exchange),
    hasAi: false,
  };
  view.hasAi = Boolean(aiUs || aiUk || view.coreFromAi || aiMeanings || view.examples.length || view.collocations.length || view.phrases.length || view.patterns.length ||
    view.usage || view.synonyms.length || view.antonyms.length || view.confusables.length || view.mistakes.length || view.family.length || view.cognates.length || view.mnemonic || view.etymology);
  view.provider = view.hasAi ? provider : null;
  return view;
}

/**
 * 单词列表与选择题用的主释义：优先取清洗后的单一 ECDICT 首词性释义，避免多词书拼装污染。
 */
export function wordCore(dict: DictPart, ai?: { core?: string | null; corePos?: string | null } | null): { def: string | null; pos: string } {
  const cleaned = buildCleanMeanings(dict.translation, null);
  if (cleaned.length > 0) {
    return {
      def: cleaned[0].senses.slice(0, 3).map((s) => s.zh).join("；"),
      pos: cleaned[0].pos,
    };
  }
  const core = text(ai?.core);
  if (core) return { def: cleanGlossText(core), pos: canonPos(ai?.corePos) };
  const d = firstDefParts(dict.translation);
  return { def: d?.def ? cleanGlossText(d.def) : null, pos: canonPos(d?.pos) };
}
