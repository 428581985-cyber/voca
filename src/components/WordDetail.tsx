"use client";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { api, ClientApiError } from "@/lib/client/api";
import { emitWordChanged } from "@/lib/client/word-events";
import { preloadAudio, prefetchWord, speakSentence, speakWord, voiceKeyOf } from "@/lib/client/speech";
import { STATUS_LABEL, type WordStatus } from "@/lib/status";
import type { WordDetail as Detail } from "@/lib/study";
import type { UserSettings } from "@/lib/settings";
import type { RateResult } from "@/lib/scheduler";
import type { WordView } from "@/lib/word-view";
import { AI_PROVIDER_LABEL } from "@/lib/ai/providers";
import WordTokens, { PickCtx } from "./WordTokens";
import DifficultyBadge from "./DifficultyBadge";
import WordPeek, { prefetchPeek } from "./WordPeek";
import SwipeTabs from "./SwipeTabs";
import WordFreqPanel from "./WordFreqPanel";
import { wordKind } from "@/lib/words";
import { categorySummary, type WordCategory } from "@/lib/categories";
import { lockedLabels } from "@/lib/locked";
import Modal from "./Modal";
import RootFamilyModal from "./RootFamilyModal";
import CollectModal, { type CollectTarget } from "./CollectModal";
import { IconBookmark, IconChevron, IconEdit, IconSpeaker, IconFlag, IconSparkle } from "./Icons";
import { useToast } from "./Toast";

const RESULT: Record<RateResult, [string, string]> = { know: ["tag-result-know", "认识"], fuzzy: ["tag-review", "模糊"], master: ["tag-result-master", "已掌握"], reset: ["tag-result-reset", "重新记"], remove: ["tag-none", "移出"] };
const tagCls = (s: WordStatus) => `tag tag-${s === "new" ? "new" : s === "none" ? "none" : s}`;
function nextText(h: { r: RateResult; i: number }) {
  if (h.r === "master") return "不再出现"; if (h.r === "reset") return "按新词重背"; if (h.r === "remove") return "已移出学习";
  return h.i === 0 ? "今日再背" : `下次 ${h.i} 天后`;
}
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
const LEVEL: Record<number, string> = { 1: "基础", 2: "自然", 3: "场景" };
const TABS = ["释义", "关联词", "记忆", "词频"];
/** 可折叠的块：前五个在释义 Tab（参与「全部展开 / 收起」），同类词在关联词 Tab 末尾、单独折叠 */
type FoldKey = "meanings" | "collocations" | "phrases" | "patterns" | "family" | "categories";

const AI = () => null;
/** 折叠块的一行摘要：前几条 + 条数 */
const summarize = (items: string[], n: number, max = 3) => items.slice(0, max).join(" · ") + (n > max ? ` · …（${n} 条）` : `（${n} 条）`);
const meaningsSummary = (v: WordView) => v.meanings.map((m) => `${m.pos ? m.pos + " " : ""}${m.senses.slice(0, 3).map((s) => s.zh.split(/[，,（(；;]/)[0]).join("；")}`).join(" · ");

/** 首屏折叠块：标题行显示摘要与箭头，点击展开 / 收起 */
function Fold({ title, ai = true, summary, open, onToggle, children }: { title: string; ai?: boolean; summary: string; open: boolean; onToggle: () => void; children: ReactNode }) {
  return (
    <div className={"entry-section fold" + (open ? " open" : "")}>
      <h4 role="button" aria-expanded={open} onClick={(e) => { if ((e.target as HTMLElement).closest(".w")) return; onToggle(); }}>
        {title} {ai && <AI />}{!open && <span className="fold-sum">{summary}</span>}<span className="chev"><IconChevron /></span>
      </h4>
      {open && <div className="fold-body">{children}</div>}
    </div>
  );
}

/** 「生成 AI 资料」生成中每隔多久问一次结果 */
const GEN_POLL_MS = 3000;

/**
 * 单词详情（需求 3.2.5）：学习答案页与独立详情页共用；顶部固定 + 四个 Tab。
 * `onReload`：本词的资料在服务端变了（生成 AI 资料完成）时让外层重新取一次详情
 */
/** 轻量英语音节切分（用于答案页单词展开 · 分隔动画，单音节词保持原样） */
function splitSyllables(word: string): string[] {
  if (!/^[a-zA-Z]{4,}$/.test(word)) return [word];
  const parts = word.match(/[^aeiouy]*[aeiouy]+(?:[^aeiouy](?=[^aeiouy]))?/gi);
  if (!parts || parts.length <= 1) return [word];
  const joined = parts.join("");
  if (joined.length < word.length) parts[parts.length - 1] += word.slice(joined.length);
  // 合并过短的末尾静音 e（如 optimise -> op·ti·mise 而非 op·ti·mi·se）
  if (parts.length > 1 && /^[^aeiouy]?e$/i.test(parts[parts.length - 1])) {
    const tail = parts.pop()!;
    parts[parts.length - 1] += tail;
  }
  return parts.filter(Boolean);
}

export default function WordDetail({ detail, settings, onNoteChange, onReload, studyMode = false, exFromTop = null, dots, dotState = "normal", autoPlayingEx = false, fromListen = false }: { detail: Detail; settings: UserSettings; onNoteChange?: (note: string | null) => void; onReload?: () => Promise<unknown> | void; studyMode?: boolean; exFromTop?: number | null; dots?: number; dotState?: "normal" | "fail" | "master" | "review-pass" | "none"; autoPlayingEx?: boolean; fromListen?: boolean }) {
  const { toast } = useToast();
  const [rootFamily, setRootFamily] = useState<{ root: string; meaning: string } | null>(null);
  const openRootFamily = (part: string, meaning: string) => {
    const root = part.replace(/^[-\s]+|[-\s]+$/g, "");
    if (root.length >= 2) setRootFamily({ root, meaning });
  };
  useEffect(() => { setRootFamily(null); }, [detail.spelling]);
  const rootFamilyModal = <RootFamilyModal root={rootFamily?.root ?? null} fallbackMeaning={rootFamily?.meaning} currentSpelling={detail.spelling} onClose={() => setRootFamily(null)} />;
  const v = detail.view;
  const accent = settings.accent;
  const vk = voiceKeyOf(accent, settings.voice);
  const [peek, setPeek] = useState<string | null>(null);
  const [peekRect, setPeekRect] = useState<DOMRect | null>(null);
  const [tab, setTab] = useState(0);
  const [tabDir, setTabDir] = useState<"next" | "prev">("next");
  const switchDictTab = useCallback((nextIdx: number) => {
    setTab((cur) => {
      if (nextIdx === cur) return cur;
      setTabDir(nextIdx > cur ? "next" : "prev");
      return nextIdx;
    });
  }, []);
  const [open, setOpen] = useState<Partial<Record<FoldKey, boolean>>>({});
  const [expanded, setExpanded] = useState(false);
  const [allHistory, setAllHistory] = useState(false);
  const [noteOpen, setNoteOpen] = useState(false);
  const [fbOpen, setFbOpen] = useState(false);
  const [fbText, setFbText] = useState("");
  const [fbBusy, setFbBusy] = useState(false);
  const [noteText, setNoteText] = useState(detail.note ?? "");
  /** 「加入我的词库」选择框正在给哪个词开：本词（操作区）或点词小框里的词；null = 关着 */
  const [collectFor, setCollectFor] = useState<CollectTarget | null>(null);
  /** 「生成 AI 资料」（需求 3.4 I8）：进来时服务端已经有人在生成这个词就直接进轮询 */
  const [generating, setGenerating] = useState(!!detail.aiGenerate?.running);
  useEffect(() => { setGenerating(!!detail.aiGenerate?.running); }, [detail.id, detail.aiGenerate?.running]);
  // 生成中每几秒问一次：好了就让外层重新取详情（按钮随之消失、资料出现），没成就提示原因、按钮恢复
  useEffect(() => {
    if (!generating) return;
    let on = true;
    const tick = async () => {
      let r: { status: string; error: string | null };
      try { r = await api(`/api/words/${encodeURIComponent(detail.spelling)}/generate`); } catch { return; }   // 网络抖一下，下一轮再问
      if (!on) return;
      if (r.status === "running") return;
      setGenerating(false);
      if (r.status === "done") { emitWordChanged(detail.spelling); toast("AI 资料生成好了"); await onReload?.(); }
      else toast(r.error ? `生成没有成功：${r.error}` : "生成没有成功，可以再试一次", 5000);
    };
    const t = setInterval(tick, GEN_POLL_MS);
    return () => { on = false; clearInterval(t); };
  }, [generating, detail.spelling, onReload, toast]);
  async function generate() {
    if (generating) return;
    setGenerating(true);
    try {
      const r = await api<{ started: boolean; remaining: number }>(`/api/words/${encodeURIComponent(detail.spelling)}/generate`, { method: "POST", json: {} });
      toast(r.started ? `开始生成，大约要半分钟到一分钟（24 小时内还可生成 ${r.remaining} 次）` : "这个词正有人在生成，稍等一下就好", 4000);
    } catch (e) {
      setGenerating(false);
      toast((e as Error).message, 4000);
      // 别人刚生成完、这页还是旧的：重新取一次就有了
      if (e instanceof ClientApiError && e.code === "exists") { emitWordChanged(detail.spelling); await onReload?.(); }
    }
  }

  useEffect(() => { setNoteText(detail.note ?? ""); setExpanded(false); setAllHistory(false); setPeek(null); setPeekRect(null); }, [detail.spelling, detail.note]);
  useEffect(() => { setTab(0); setOpen({}); }, [detail.spelling]);

  const onPick = useCallback((base: string, rect?: DOMRect) => { setPeek(base); setPeekRect(rect ?? null); }, []);
  const closePeek = useCallback(() => { setPeek(null); setPeekRect(null); }, []);
  // 小框点了「加入我的词库」就先收起：选择框在小框外面，点选择框本来也会把它关掉
  const collectPeek = useCallback((spelling: string) => { setPeek(null); setCollectFor({ spelling }); }, []);
  const closeCollect = useCallback(() => setCollectFor(null), []);
  const [dotsDone, setDotsDone] = useState(false);
  const [playingDictEx, setPlayingDictEx] = useState<number | null>(null);
  useEffect(() => {
    setDotsDone(false);
    if (!studyMode || (dots ?? 0) < 4) return;
    const t = setTimeout(() => setDotsDone(true), 500);
    return () => clearTimeout(t);
  }, [detail.spelling, studyMode, dots]);
  // 详细查词页打开时立刻预加载词头 + 前 3 条例句音频，避免点击播放等待
  useEffect(() => {
    if (studyMode) return;
    const sents = v.examples.slice(0, 3).map((e) => e.en.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s*\([^)]*\)/g, "").trim()).filter(Boolean);
    preloadAudio([detail.spelling], sents, vk);
  }, [studyMode, detail.spelling, v.examples, vk]);
  const wordGhostRef = useRef<HTMLSpanElement | null>(null);
  const wordSylRef = useRef<HTMLSpanElement | null>(null);
  useLayoutEffect(() => {
    const g = wordGhostRef.current;
    const s = wordSylRef.current;
    if (!g || !s) return;
    const gw = g.offsetWidth;
    const sw = s.offsetWidth;
    const ratio = gw > 0 && sw > gw ? gw / sw : 1;
    s.style.setProperty("--syl-scale", String(ratio));
  }, [detail.spelling, studyMode]);

  // 首屏折叠块：有内容的才算；「全部展开 / 全部收起」
  const foldKeys: FoldKey[] = [];
  if (v.meanings.length) foldKeys.push("meanings");
  if (v.collocations.length) foldKeys.push("collocations");
  if (v.phrases.length) foldKeys.push("phrases");
  if (v.patterns.length) foldKeys.push("patterns");
  if (v.family.length) foldKeys.push("family");
  /** 默认展开的块：词族短、常看，其余默认折叠（关联词 Tab 里的同类词一类就几十个词，也默认折叠） */
  const isOpen = (k: FoldKey) => open[k] ?? k === "family";
  const allOpen = foldKeys.length > 0 && foldKeys.every(isOpen);
  const toggle = (k: FoldKey) => setOpen((o) => ({ ...o, [k]: !isOpen(k) }));
  const toggleAll = () => setOpen(Object.fromEntries(foldKeys.map((k) => [k, !allOpen])));

  // 这三处失败时原来既不关弹窗也不提示，还会产生未处理的 Promise rejection（审计 F047）
  async function saveNote(text: string) {
    try {
      const r = await api<{ note: string | null }>(`/api/words/${encodeURIComponent(detail.spelling)}/note`, { method: "PUT", json: { note: text } });
      setNoteOpen(false); onNoteChange?.(r.note); toast(r.note ? "备注已保存（仅自己可见）" : "备注已清除");
    } catch (e) { toast(`备注没有保存：${(e as Error).message}`); }
  }
  async function sendFeedback() {
    const content = fbText.trim();
    if (!content || fbBusy) return;
    setFbBusy(true);
    try {
      await api(`/api/words/${encodeURIComponent(detail.spelling)}/feedback`, { method: "POST", json: { content } });
      setFbOpen(false); setFbText(""); toast("感谢反馈，我们会尽快核对");
    } catch (e) { toast((e as Error).message); } finally { setFbBusy(false); }
  }

  const p = detail.progress;
  const history = detail.history;
  const hist = history.slice().reverse();
  const shownHist = allHistory ? hist : hist.slice(0, 6);
  const hw = detail.spelling;
  const speaker = (text: string) => (
    <button className="btn btn-icon sm btn-ghost ex-speak" type="button" aria-label="朗读例句" onClick={(e) => { e.stopPropagation(); speakSentence(text, vk); }}><IconSpeaker /></button>
  );
  const kv = (items: Array<{ en: string; zh: string }>) => (
    <div className="kv-list">{items.map((c, i) => <div className="kv" key={i}><span className="en"><WordTokens text={c.en} headword={hw} /></span><span className="zh">{c.zh}</span></div>)}</div>
  );
  const family = (items: Array<{ w: string; pos: string; zh: string }>) => (
    <div className="kv-list">{items.map((f, i) => <div className="kv" key={i}><span className="en"><WordTokens text={f.w} headword={hw} />{f.pos && <span className="pos-sm">{f.pos}</span>}</span><span className="zh">{f.zh}</span></div>)}</div>
  );
  /** 同类词（需求 3.4 I7）：按类别分组，词横排、每个词后面小字带主释义；点词走点词小框，短语整个算一个词（WordTokens 会把短语拆开） */
  const categories = (items: WordCategory[]) => items.map((c) => (
    <div className="cat" key={c.name}>
      <div className="cat-name">{c.name}</div>
      <div className="cat-words">{c.words.map((w) => (
        <span className="cat-w" key={w.spelling}>
          <span className="w" role="button" tabIndex={0} data-w={w.spelling} onMouseEnter={() => { prefetchPeek(w.spelling); prefetchWord(w.spelling); }} onClick={(e) => { e.stopPropagation(); onPick(w.spelling, e.currentTarget.getBoundingClientRect()); }} onKeyDown={(e) => { if (e.key === "Enter") onPick(w.spelling, e.currentTarget.getBoundingClientRect()); }}>{w.display ?? w.spelling}</span>
          {w.def && <small>{w.def}</small>}
        </span>
      ))}</div>
    </div>
  ));
  // 24 小时内看过的词条超过上限（需求 3.2.5）：助记等四块已经去掉，在它们原来的 Tab 里说一声
  const limited = detail.limited;
  const limitedRelated = limited ? lockedLabels(limited.locked, "related") : [];
  const limitedMemory = limited ? lockedLabels(limited.locked, "memory") : [];
  const limitNote = (labels: string[]) => limited && labels.length > 0 && (
    <div className="limit-note">24 小时内看过的词条超过 {limited.limit} 个，{labels.join("、")}先不显示，过一段时间再来看。</div>
  );
  const relatedEmpty = !v.synonyms.length && !v.antonyms.length && !v.confusables.length && !v.mistakes.length && !v.inflections.length && !v.cognates.length && !detail.categories.length && !limitedRelated.length;
  const memoryEmpty = !v.mnemonic && !v.etymology && !v.usage && !limitedMemory.length;

  // 《不背单词》精简学习答案页：1:1 对齐 constrain / plunge / baffle / adjustment 截图
  const formatZh = (s: string) => s.replace(/\[[^\]]*\]\s*/g, "").replace(/【[^】]*】\s*/g, "").replace(/[（(][^）)]*[a-zA-Z][^）)]*[）)]/g, "").replace(/,\s*/g, "，").replace(/;\s*/g, "；").trim();
  const normEn = (s: string) => s.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s*\([^)]*\)/g, "").replace(/\s{2,}/g, " ").trim();
  const stripPos = (s: string) => formatZh(s).replace(/^(?:[a-z]+\.\s*)+/i, "").trim();
  const briefZh = (s: string) => formatZh(s).split(/[，；]+/).map((x) => x.trim()).filter(Boolean).slice(0, 2).join("；");
  const highlightZh = (zh: string, keywords: string[]) => {
    const kws = [...new Set(keywords)].sort((a, b) => b.length - a.length);
    for (const kw of kws) {
      const idx = zh.indexOf(kw);
      if (idx !== -1) return <>{zh.slice(0, idx)}<strong className="zh-hl">{kw}</strong>{zh.slice(idx + kw.length)}</>;
    }
    return zh;
  };
  // 严格区分「词根」和「助记」：只有真实词源才叫词根，纯记忆法单独叫「助记」
  const hasEtym = !!(v.etymology && ((v.etymology.items?.length ?? 0) > 0 || v.etymology.parts.length > 0 || v.etymology.origin));
  const rootInfo = hasEtym
    ? {
        items: (v.etymology!.items ?? []).map((it) => ({ tag: it.tag, text: formatZh(it.text) })),
        formula: v.etymology!.formula ? formatZh(v.etymology!.formula) : "",
        result: v.etymology!.result ? formatZh(v.etymology!.result) : "",
        parts: v.etymology!.parts.map((pt) => ({ part: pt.part, meaning: formatZh(pt.meaning) })),
        origin: v.etymology!.origin ? formatZh(v.etymology!.origin) : "",
      }
    : null;
  const clickableRoots: Array<{ part: string; meaning: string }> = [];
  if (rootInfo) {
    const seen = new Set<string>();
    const pushRoot = (raw: string, meaning: string) => {
      const clean = raw.replace(/[^a-zA-Z]/g, "").toLowerCase();
      if (clean.length < 2 || seen.has(clean)) return;
      seen.add(clean);
      clickableRoots.push({ part: raw.trim(), meaning });
    };
    for (const pt of rootInfo.parts) pushRoot(pt.part, pt.meaning);
    if (clickableRoots.length === 0) {
      for (const it of rootInfo.items) {
        const m = it.text.match(/(-?[a-zA-Z]{2,}-?)/);
        if (m) pushRoot(m[1], it.text);
      }
    }
  }
  const mnemonicText = !hasEtym && v.mnemonic?.trim() ? formatZh(v.mnemonic) : "";

  const [playingEx, setPlayingEx] = useState(false);
  const exCardRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => { setPlayingEx(false); }, [detail.spelling]);
  useLayoutEffect(() => {
    const el = exCardRef.current;
    if (!studyMode || !el || exFromTop == null) return;
    const dy = exFromTop - el.getBoundingClientRect().top;
    if (Math.abs(dy) < 2) return;
    el.style.transition = "none";
    el.style.transform = `translateY(${dy}px)`;
    el.getBoundingClientRect();
    el.style.transition = "transform .32s cubic-bezier(.22,1,.36,1)";
    el.style.transform = "translateY(0)";
    const t = setTimeout(() => { el.style.transition = ""; el.style.transform = ""; }, 350);
    return () => clearTimeout(t);
  }, [studyMode, exFromTop, detail.spelling]);

  const [subTab, setSubTab] = useState<"phrases" | "derived" | "root" | "mnemonic" | "synonyms">("phrases");
  const subSwipeRef = useRef<{ x: number; y: number } | null>(null);
  useEffect(() => { setSubTab("phrases"); }, [detail.spelling]);
  // 优先取短小规整的固定词组（phrases），清洗 # 脏字符并过滤过长句子碎片与重复项
  const rawPhrases = [...v.phrases, ...v.collocations]
    .map((c) => ({
      en: c.en.replace(/#/g, "").replace(/\s{2,}/g, " ").trim(),
      zh: c.zh.replace(/#/g, "").trim(),
    }))
    .filter((c) => c.en && c.zh);
  const seenPhrase = new Set<string>();
  const cleanPhrases: Array<{ en: string; zh: string }> = [];
  const fallbackPhrases: Array<{ en: string; zh: string }> = [];
  for (const c of rawPhrases) {
    const k = c.en.toLowerCase();
    if (seenPhrase.has(k)) continue;
    seenPhrase.add(k);
    if (c.en.split(/\s+/).length <= 5 && !/[.?!]/.test(c.en)) cleanPhrases.push(c);
    else fallbackPhrases.push(c);
  }
  const phraseItems = cleanPhrases.length > 0 ? cleanPhrases : fallbackPhrases;
  const derivedItems: Array<{ w: string; pos: string; zh: string; tag?: string; isSelf?: boolean }> = detail.derived?.length
    ? detail.derived.map((d) => ({ ...d, zh: briefZh(d.zh) }))
    : v.family.length
      ? [{ w: detail.display ?? detail.spelling, pos: v.meanings[0]?.pos ?? "", zh: briefZh(v.meanings[0]?.senses[0]?.zh ?? v.core ?? ""), isSelf: true }, ...v.family.map((f) => ({ w: f.w, pos: f.pos, zh: briefZh(f.zh) }))]
      : [];
  const hasRoot = !!rootInfo;
  // 按截图逻辑分组的「近义」：每组第一行是共同义项/类别名，第二行是「当前词 / 近义词1 / 近义词2」，严格去重
  const synGroups: Array<{ label: string; words: string[] }> = [];
  if (v.synonyms.length > 0) {
    const byMeaning = new Map<string, string[]>();
    const globalSeen = new Set<string>([detail.spelling.toLowerCase()]);
    for (const s of v.synonyms) {
      // 过滤掉人名/神名等专有名词（如 Diana 混入 moon 的近义词）
      if (/^[A-Z]/.test(s.w)) continue;
      const k = s.w.toLowerCase();
      if (globalSeen.has(k)) continue;
      globalSeen.add(k);
      const label = formatZh(s.m || v.meanings[0]?.senses[0]?.zh || "近义词");
      const arr = byMeaning.get(label) ?? [];
      if (arr.length < 4) arr.push(s.w);
      byMeaning.set(label, arr);
    }
    for (const [label, words] of byMeaning) {
      if (words.length) synGroups.push({ label, words });
      if (synGroups.length >= 3) break;
    }
  } else if (detail.categories.length > 0) {
    const seenCat = new Set<string>();
    for (const c of detail.categories) {
      if (seenCat.has(c.name)) continue;
      seenCat.add(c.name);
      const seenW = new Set<string>([detail.spelling.toLowerCase()]);
      const ws: string[] = [];
      for (const w of c.words) {
        const k = w.spelling.toLowerCase();
        if (!seenW.has(k)) { seenW.add(k); ws.push(w.display ?? w.spelling); }
        if (ws.length >= 3) break;
      }
      if (ws.length) synGroups.push({ label: c.name, words: ws });
      if (synGroups.length >= 3) break;
    }
  }

  const subTabs: Array<{ key: "phrases" | "derived" | "root" | "mnemonic" | "synonyms"; label: string }> = [];
  if (phraseItems.length > 0) subTabs.push({ key: "phrases", label: "词组搭配" });
  if (derivedItems.length > 0) subTabs.push({ key: "derived", label: "派生" });
  if (hasRoot) subTabs.push({ key: "root", label: "词根" });
  if (mnemonicText) subTabs.push({ key: "mnemonic", label: "助记" });
  if (synGroups.length > 0) subTabs.push({ key: "synonyms", label: "近义" });
  const activeSub = subTabs.some((t) => t.key === subTab) ? subTab : subTabs[0]?.key;

  const dictTabCount =
    1 +
    (phraseItems.length > 0 ? 1 : 0) +
    (derivedItems.length > 0 ? 1 : 0) +
    (hasRoot || mnemonicText ? 1 : 0) +
    (synGroups.length > 0 ? 1 : 0);

  // 答案页与独立查词页均绑定 , / .（逗号/句号，兼容中英文输入法）左右切换 Tab
  useEffect(() => {
    if (studyMode) {
      if (subTabs.length <= 1) return;
      const onKey = (e: KeyboardEvent) => {
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        const t = e.target as HTMLElement;
        if (/INPUT|TEXTAREA/.test(t.tagName) || document.querySelector(".modal-backdrop.open")) return;
        const isLeft = e.code === "Comma" || e.key === "," || e.key === "，";
        const isRight = e.code === "Period" || e.key === "." || e.key === "。";
        if (!isLeft && !isRight) return;
        e.preventDefault();
        const curIdx = Math.max(0, subTabs.findIndex((x) => x.key === activeSub));
        const nextIdx = isRight ? (curIdx + 1) % subTabs.length : (curIdx - 1 + subTabs.length) % subTabs.length;
        setSubTab(subTabs[nextIdx].key);
      };
      document.addEventListener("keydown", onKey);
      return () => document.removeEventListener("keydown", onKey);
    }
    if (dictTabCount <= 1) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target as HTMLElement;
      if (/INPUT|TEXTAREA/.test(t.tagName) || document.querySelector(".modal-backdrop.open")) return;
      const isLeft = e.code === "Comma" || e.key === "," || e.key === "，";
      const isRight = e.code === "Period" || e.key === "." || e.key === "。";
      if (!isLeft && !isRight) return;
      e.preventDefault();
      setTab((cur) => {
        const nextIdx = isRight ? (cur + 1) % dictTabCount : (cur - 1 + dictTabCount) % dictTabCount;
        setTabDir(isRight ? "next" : "prev");
        return nextIdx;
      });
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [studyMode, subTabs, activeSub, dictTabCount]);

  if (studyMode) {
    const knowCount = history.filter((h) => h.r === "know" || h.r === "master").length;
    const activeDots = dots !== undefined ? dots : Math.min(4, knowCount + (detail.status === "mastered" ? 4 : detail.status === "learning" ? 1 : 0));
    // 合并相同词性到同一行，并按最小中文义项单元严格去重（避免不同词书合并出重复义项）
    const defMap = new Map<string, string[]>();
    if (v.meanings.length > 0) {
      for (const m of v.meanings) {
        const pos = m.pos.trim();
        const prev = defMap.get(pos) ?? [];
        const seen = new Set(prev);
        for (const s of m.senses) {
          for (const pt of formatZh(s.zh).split(/[；;，,]+/)) {
            const p = pt.trim();
            if (!p || seen.has(p)) continue;
            seen.add(p);
            if (prev.length < 4) prev.push(p);
          }
        }
        if (prev.length) defMap.set(pos, prev);
      }
      // 如果已有带词性的释义行，去掉无词性("")行中重复的义项（避免出现「游戏」与「n. 游戏 比赛…」重复）
      if (defMap.size > 1 && defMap.has("")) {
        const namedSet = new Set<string>();
        for (const [k, list] of defMap) if (k !== "") list.forEach((x) => namedSet.add(x));
        const rest = (defMap.get("") ?? []).filter((x) => !namedSet.has(x));
        if (rest.length === 0) defMap.delete("");
        else defMap.set("", rest);
      }
    } else if (v.core) {
      defMap.set("", [...new Set(formatZh(v.core).split(/[；;，,]+/).map((x) => x.trim()).filter(Boolean))].slice(0, 4));
    }
    const defLines = [...defMap.entries()].map(([pos, items]) => ({ pos, items }));
    const zhKeywords = defLines.flatMap((d) => d.items.flatMap((x) => x.split(/[，,、（）()…\s]+/))).map((s) => s.trim()).filter((s) => s.length >= 2 && s.length <= 8);
    const enDefs = v.meanings.flatMap((m) => m.senses.map((s) => s.en).filter((e): e is string => !!e)).slice(0, 2);

    const syls = splitSyllables(detail.display ?? detail.spelling);
    const activeIdx = Math.max(0, subTabs.findIndex((t) => t.key === activeSub));
    const playAnsEx = async (e: React.MouseEvent) => {
      if ((e.target as HTMLElement).closest(".w")) return;
      if (!v.examples[0]) return;
      setPlayingEx(true);
      await speakSentence(normEn(v.examples[0].en), vk);
      setPlayingEx(false);
    };

    return (
      <PickCtx.Provider value={onPick}>
        <div className="detail bubei-answer">
          <div className="bubei-ans-head">
            <div className="bubei-word-row">
              {syls.length > 1 ? (
                <span className="bubei-word-slot">
                  <span ref={wordGhostRef} className="spelling-lg word-width-ghost" aria-hidden>{detail.display ?? detail.spelling}</span>
                  <span ref={wordSylRef} className={"spelling-lg spelling-syl-layer" + (fromListen ? " word-reveal-scaled" : "")}>
                    {syls.map((s, i) => (
                      <span key={i}>
                        {i > 0 && <span className="syl-dot" aria-hidden>·</span>}
                        {s}
                      </span>
                    ))}
                  </span>
                </span>
              ) : (
                <span className={"spelling-lg" + (fromListen ? " word-reveal" : "")}>
                  {detail.display ?? detail.spelling}
                </span>
              )}
              {dotState === "none" ? null : dotState === "fail" ? (
                <div className="bubei-done-dot-wrap">
                  <div className="bubei-dots" aria-hidden>
                    <i />
                    <i />
                    <i />
                    <i />
                  </div>
                  <span className="bubei-fail-x" aria-label="答错了，重置进度">
                    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
                      <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
                    </svg>
                  </span>
                </div>
              ) : dotState === "master" ? (
                <div className="bubei-done-dot-wrap">
                  <span className="bubei-done-check" aria-label="标为熟词">
                    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M3.5 8.5l3 3 6-6.5" />
                    </svg>
                  </span>
                </div>
              ) : dotState === "review-pass" || (activeDots >= 4 && dotsDone) ? (
                <div className="bubei-done-dot-wrap">
                  <span className="bubei-done-check" aria-label="本词已完成">
                    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M3.5 8.5l3 3 6-6.5" />
                    </svg>
                  </span>
                  <span className="bubei-done-review-tip">
                    {detail.labels?.know === "已掌握" ? "已掌握" : `${detail.labels?.know ?? "1 天后"}复习`}
                  </span>
                </div>
              ) : (
                <div className="bubei-dots" aria-hidden>
                  <i className={activeDots >= 4 ? "on" : ""} />
                  <i className={activeDots >= 3 ? "on" : ""} />
                  <i className={activeDots >= 2 ? "on" : ""} />
                  <i className={activeDots >= 1 ? "on" : ""} />
                </div>
              )}
            </div>
            <div className="phonetic-row" onClick={() => speakWord(detail.spelling, vk)}>
              <span className="spk-ico"><IconSpeaker /></span>
              {v.phonetic && <span className="ipa">{accent === "uk" ? v.phonetic.uk : v.phonetic.us}</span>}
              <DifficultyBadge difficulty={p?.difficulty} lapses={p?.lapses} />
            </div>
          </div>

          {defLines.length > 0 && (
            <div className="bubei-defs">
              {defLines.map((d, i) => (
                <div className="bubei-def-line" key={i}>
                  {d.pos && <span className="bubei-pos">{d.pos}</span>}
                  <span className="bubei-zh-group">
                    {d.items.map((item, j) => {
                      const tier = i === 0 && j === 0 ? " primary-def" : j <= 1 && i < 2 ? " normal-def" : " secondary-def";
                      return <span className={"bubei-zh" + tier} key={j}>{item}</span>;
                    })}
                  </span>
                </div>
              ))}
            </div>
          )}

          <div ref={exCardRef} className={"bubei-card bubei-ex-card" + (playingEx || autoPlayingEx ? " playing" : "")} onClick={playAnsEx}>
            {(playingEx || autoPlayingEx) && (
              <span className="ex-wave" aria-hidden>
                <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                  <path className="w1" d="M4.5 5.5a3.5 3.5 0 0 1 0 5" />
                  <path className="w2" d="M7.8 3.2a6.8 6.8 0 0 1 0 9.6" />
                </svg>
              </span>
            )}
            {v.examples.length > 0 ? (
              <div className="example">
                <div className="ex-body">
                  <div className="en"><WordTokens text={normEn(v.examples[0].en)} headword={hw} /></div>
                  <div className="zh">{highlightZh(v.examples[0].zh, zhKeywords)}</div>
                </div>
              </div>
            ) : (
              <div className="bubei-empty-sub">暂无例句</div>
            )}
          </div>

          <div
            className="bubei-card bubei-sub-card"
            onTouchStart={(e) => {
              const t = e.touches[0];
              if (t) subSwipeRef.current = { x: t.clientX, y: t.clientY };
            }}
            onTouchEnd={(e) => {
              const st = subSwipeRef.current;
              subSwipeRef.current = null;
              if (!st || subTabs.length <= 1) return;
              const t = e.changedTouches[0];
              if (!t) return;
              const dx = t.clientX - st.x;
              const dy = t.clientY - st.y;
              if (Math.abs(dx) < 38 || Math.abs(dx) < Math.abs(dy) * 1.15) return;
              const curIdx = Math.max(0, subTabs.findIndex((x) => x.key === activeSub));
              const nextIdx = dx < 0 ? Math.min(subTabs.length - 1, curIdx + 1) : Math.max(0, curIdx - 1);
              if (nextIdx !== curIdx) setSubTab(subTabs[nextIdx].key);
            }}
          >
            {subTabs.length === 0 ? (
              <div className="bubei-empty-sub">暂无相关拓展内容</div>
            ) : (
              <>
                <div className="bubei-sub-viewport">
                  <div className="bubei-sub-track" style={{ transform: `translateX(-${activeIdx * 100}%)` }}>
                    {subTabs.map((t) => (
                      <div className="bubei-sub-panel" key={t.key}>
                        {t.key === "phrases" && phraseItems.slice(0, 5).map((c, i) => (
                          <div className="bubei-phrase-row" key={i}>
                            <span className="bubei-phrase-en"><WordTokens text={normEn(c.en)} headword={hw} /></span>
                            <span className="bubei-phrase-zh">{stripPos(c.zh)}</span>
                          </div>
                        ))}
                        {t.key === "derived" && derivedItems.map((d, i) => (
                          <div className={"bubei-derived-row" + (d.isSelf ? " self" : "")} key={i}>
                            <span className="bubei-derived-w">
                              {d.isSelf && <span className="bubei-tri">▸</span>}
                              <WordTokens text={d.w} />
                            </span>
                            <span className="bubei-derived-def">
                              {d.pos && <span className="bubei-derived-pos">{d.pos}</span>}
                              <span className="bubei-derived-zh">{d.zh}</span>
                            </span>
                            {d.tag && <span className="bubei-exam-tag">{d.tag}</span>}
                          </div>
                        ))}
                        {t.key === "root" && rootInfo && (
                          <div className="bubei-root-box">
                            {rootInfo.items.length > 0 ? (
                              <div className="bubei-etym-card">
                                {rootInfo.items.map((it, i) => (
                                  <div className="bubei-etym-row" key={i}>
                                    <span className="bubei-etym-tag">{it.tag}</span>
                                    <span className="bubei-etym-text">{it.text}</span>
                                  </div>
                                ))}
                                {rootInfo.formula && (
                                  <div className="bubei-etym-formula">{rootInfo.formula}</div>
                                )}
                                {rootInfo.result && (
                                  <div className="bubei-etym-result">
                                    <span className="bubei-etym-arrow" aria-hidden>⇨</span>
                                    <span>{rootInfo.result}</span>
                                  </div>
                                )}
                                {clickableRoots.length > 0 && (
                                  <div className="bubei-etym-row" style={{ marginTop: 10, paddingTop: 10, borderTop: "1px solid rgba(255,255,255,.07)", flexWrap: "wrap", gap: 8 }}>
                                    <span className="bubei-etym-tag">同根家族</span>
                                    <span style={{ display: "inline-flex", flexWrap: "wrap", gap: 8 }}>
                                      {clickableRoots.map((rt, idx) => (
                                        <button key={idx} type="button" className="root-chip-btn" title="点击查看同根词家族" onClick={() => openRootFamily(rt.part, rt.meaning)}>{rt.part}</button>
                                      ))}
                                    </span>
                                  </div>
                                )}
                              </div>
                            ) : (
                              <>
                                {rootInfo.parts.length > 0 && (
                                  <div className="bubei-root-formula">
                                    {rootInfo.parts.map((pt, i) => (
                                      <span className="bubei-formula-item" key={i}>
                                        {i > 0 && <span className="bubei-formula-plus">+</span>}
                                        <span className="bubei-formula-chip">
                                          <button type="button" className="root-chip-btn" title="点击查看同根词家族" onClick={() => openRootFamily(pt.part, pt.meaning)}>{pt.part}</button>
                                          <small>{pt.meaning}</small>
                                        </span>
                                      </span>
                                    ))}
                                  </div>
                                )}
                                {rootInfo.origin && rootInfo.parts.length === 0 && (
                                  <p className="bubei-root-origin">{rootInfo.origin}</p>
                                )}
                              </>
                            )}
                          </div>
                        )}
                        {t.key === "mnemonic" && mnemonicText && (
                          <div className="bubei-root-box">
                            <p className="bubei-root-origin" style={{ color: "var(--text)" }}>{mnemonicText}</p>
                          </div>
                        )}
                        {t.key === "synonyms" && (
                          <div className="bubei-syn-list">
                            {synGroups.map((g, i) => (
                              <div className="bubei-syn-group" key={i}>
                                <div className="bubei-syn-label">{g.label}</div>
                                <div className="bubei-syn-row">
                                  <span className="bubei-syn-self">{detail.display ?? detail.spelling}</span>
                                  {g.words.map((w, j) => (
                                    <span key={j} className="bubei-syn-item">
                                      <span className="bubei-syn-sep">/</span>
                                      <WordTokens text={w} />
                                    </span>
                                  ))}
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
                <div className="bubei-sub-foot">
                  <div className="bubei-sub-tabs">
                    {subTabs.map((t) => (
                      <button key={t.key} type="button" className={activeSub === t.key ? "active" : ""} onClick={() => setSubTab(t.key)}>{t.label}</button>
                    ))}
                  </div>
                </div>
              </>
            )}
          </div>
        </div>

        <WordPeek word={peek} anchorRect={peekRect} book={detail.bookId} accent={accent} voice={settings.voice} onClose={closePeek} onCollect={collectPeek} autoSpeak={true} />
        <CollectModal target={collectFor} onClose={closeCollect} />
        {rootFamilyModal}
      </PickCtx.Provider>
    );
  }

  // 详细查词页（1:1 复刻 worker 截图：暖橘词头+考试标签+星标、极简暖橘短线Tab：例句/派生/词根/近义/笔记）
  const TAG_MAP: Record<string, string> = { zk: "中考", gk: "高考", cet4: "四级", cet6: "六级", ky: "考研", ielts: "雅思", toefl: "托福", gre: "GRE" };
  const examBadge = ["zk", "gk", "cet4", "cet6", "ky", "ielts", "toefl", "gre"].find((k) => detail.freq?.tags?.includes(k));
  const examLabel = examBadge ? TAG_MAP[examBadge] : undefined;

  const defMap = new Map<string, string[]>();
  if (v.meanings.length > 0) {
    for (const m of v.meanings) {
      const pos = m.pos.trim();
      const parts = m.senses.flatMap((s) => formatZh(s.zh).split(/[；;]+/).map((x) => x.trim()).filter(Boolean));
      const prev = defMap.get(pos) ?? [];
      for (const pt of parts) if (!prev.includes(pt)) prev.push(pt);
      defMap.set(pos, prev);
    }
  } else if (v.core) {
    defMap.set("", formatZh(v.core).split(/[；;]+/).map((x) => x.trim()).filter(Boolean));
  }
  const dictDefs = [...defMap.entries()].map(([pos, items]) => ({ pos, text: items.join("；") }));

  type DictTabKey = "examples" | "phrases" | "derived" | "root" | "synonyms";
  const dictTabs: Array<{ key: DictTabKey; label: string }> = [
    { key: "examples", label: "例句" },
    ...(phraseItems.length > 0 ? [{ key: "phrases" as const, label: "词组搭配" }] : []),
    ...(derivedItems.length > 0 ? [{ key: "derived" as const, label: "派生" }] : []),
    ...(hasRoot || mnemonicText ? [{ key: "root" as const, label: hasRoot ? "词根" : "助记" }] : []),
    ...(synGroups.length > 0 ? [{ key: "synonyms" as const, label: "近义" }] : []),
  ];
  const curDictTab = dictTabs[tab]?.key ?? "examples";

  return (
    <PickCtx.Provider value={onPick}>
      <div className="bubei-dict">
        <div className="bubei-dict-head">
          <div className="bubei-dict-title-row">
            <div className="bubei-dict-title-left">
              <span className="bubei-dict-word">{detail.display ?? detail.spelling}</span>
              {examLabel && <span className="bubei-dict-badge">{examLabel}</span>}
            </div>
            <button
              type="button"
              className="peek-star"
              aria-label="加入我的词库"
              title="加入我的词库"
              onClick={() => setCollectFor({ spelling: detail.spelling })}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
                <path d="M12 2.5l2.9 5.9 6.5.9-4.7 4.6 1.1 6.5L12 17.3l-5.8 3.1 1.1-6.5-4.7-4.6 6.5-.9L12 2.5z" />
              </svg>
            </button>
          </div>
          <div className="peek-phone-row" onClick={() => speakWord(detail.spelling, vk)}>
            <span className="spk-ico"><IconSpeaker /></span>
            {v.phonetic && <span className="phonetic">{accent === "uk" ? v.phonetic.uk : v.phonetic.us}</span>}
          </div>
          {dictDefs.length > 0 && (
            <div className="bubei-dict-defs">
              {dictDefs.map((d, i) => (
                <div className="bubei-dict-def-line" key={i}>
                  {d.pos && <span className="pos-muted">{d.pos}</span>}
                  <span>{d.text}</span>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="bubei-dict-tabs" role="tablist">
          {dictTabs.map((t, i) => (
            <button key={t.key} type="button" role="tab" aria-selected={i === tab} className={i === tab ? "active" : ""} onClick={() => switchDictTab(i)}>{t.label}</button>
          ))}
        </div>

        <div key={curDictTab} className={"bubei-dict-panel dict-tab-" + tabDir}>
          {curDictTab === "examples" && (
            <div className="bubei-dict-examples">
              {v.examples.length > 0 ? v.examples.map((e, i) => (
                <div
                  className={"bubei-dict-ex" + (playingDictEx === i ? " playing" : "")}
                  key={i}
                  onClick={async (ev) => {
                    if ((ev.target as HTMLElement).closest(".w")) return;
                    setPlayingDictEx(i);
                    await speakSentence(normEn(e.en), vk);
                    setPlayingDictEx((cur) => (cur === i ? null : cur));
                  }}
                >
                  {playingDictEx === i && (
                    <span className="dict-ex-wave" aria-hidden>
                      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                        <path className="w1" d="M5.5 5.2a4 4 0 0 1 0 5.6" />
                        <path className="w2" d="M8.8 2.8a7.4 7.4 0 0 1 0 10.4" />
                      </svg>
                    </span>
                  )}
                  <div className="en"><WordTokens text={normEn(e.en)} headword={hw} /></div>
                  <div className="zh">{e.zh}</div>
                </div>
              )) : <div className="bubei-dict-empty">暂无例句</div>}
            </div>
          )}

          {curDictTab === "phrases" && (
            <div className="bubei-dict-phrases" style={{ borderBottom: 0 }}>
              {phraseItems.slice(0, 8).map((p, i) => (
                <div className="bubei-phrase-row" key={i}>
                  <span className="bubei-phrase-en"><WordTokens text={normEn(p.en)} headword={hw} /></span>
                  <span className="bubei-phrase-zh">{stripPos(p.zh)}</span>
                </div>
              ))}
            </div>
          )}

          {curDictTab === "derived" && (
            <div className="bubei-dict-derived">
              {derivedItems.map((d, i) => (
                <div className={"bubei-dict-tree-item" + (d.isSelf ? " self" : "")} key={i}>
                  <div className="tree-head">
                    <span className="tree-dot">{d.isSelf ? "▸" : "•"}</span>
                    <span className="tree-w"><WordTokens text={d.w} /></span>
                    {d.tag && <span className="bubei-dict-badge sm">{d.tag}</span>}
                    <button type="button" className="tree-star" aria-label="收藏" onClick={() => setCollectFor({ spelling: d.w.toLowerCase() })}>☆</button>
                  </div>
                  <div className="tree-def">{d.pos && <span>{d.pos} </span>}{d.zh}</div>
                </div>
              ))}
            </div>
          )}

          {curDictTab === "root" && (
            <div className="bubei-dict-root bubei-root-box">
              {rootInfo && rootInfo.items.length > 0 ? (
                <div className="bubei-etym-card">
                  {rootInfo.items.map((it, i) => (
                    <div className="bubei-etym-row" key={i}>
                      <span className="bubei-etym-tag">{it.tag}</span>
                      <span className="bubei-etym-text">{it.text}</span>
                    </div>
                  ))}
                  {rootInfo.formula && (
                    <div className="bubei-etym-formula">{rootInfo.formula}</div>
                  )}
                  {rootInfo.result && (
                    <div className="bubei-etym-result">
                      <span className="bubei-etym-arrow" aria-hidden>⇨</span>
                      <span>{rootInfo.result}</span>
                    </div>
                  )}
                  {clickableRoots.length > 0 && (
                    <div className="bubei-etym-row" style={{ marginTop: 10, paddingTop: 10, borderTop: "1px solid rgba(255,255,255,.07)", flexWrap: "wrap", gap: 8 }}>
                      <span className="bubei-etym-tag">同根家族</span>
                      <span style={{ display: "inline-flex", flexWrap: "wrap", gap: 8 }}>
                        {clickableRoots.map((rt, idx) => (
                          <button key={idx} type="button" className="root-chip-btn" title="点击查看同根词家族" onClick={() => openRootFamily(rt.part, rt.meaning)}>{rt.part}</button>
                        ))}
                      </span>
                    </div>
                  )}
                </div>
              ) : (
                <>
                  {rootInfo && rootInfo.parts.length > 0 && (
                    <div className="bubei-root-formula">
                      {rootInfo.parts.map((pt, i) => (
                        <span className="bubei-formula-item" key={i}>
                          {i > 0 && <span className="bubei-formula-plus">+</span>}
                          <span className="bubei-formula-chip">
                            <button type="button" className="root-chip-btn" title="点击查看同根词家族" onClick={() => openRootFamily(pt.part, pt.meaning)}>{pt.part}</button>
                            <small>{pt.meaning}</small>
                          </span>
                        </span>
                      ))}
                    </div>
                  )}
                  {(!rootInfo || rootInfo.parts.length === 0) && (rootInfo?.origin || mnemonicText) && (
                    <p className="bubei-dict-root-text">{rootInfo?.origin || mnemonicText}</p>
                  )}
                </>
              )}
            </div>
          )}

          {curDictTab === "synonyms" && (
            <div className="bubei-syn-list">
              {synGroups.map((g, i) => (
                <div className="bubei-syn-group" key={i}>
                  <div className="bubei-syn-label">{g.label}</div>
                  <div className="bubei-syn-row">
                    {g.words.map((w, j) => (
                      <span key={j} className="bubei-syn-item">
                        {j > 0 && <span className="bubei-syn-sep">/</span>}
                        <WordTokens text={w} />
                      </span>
                    ))}
                    <span className="bubei-syn-sep">/</span>
                    <span className="bubei-syn-self">{detail.display ?? detail.spelling}</span>
                  </div>
                </div>
              ))}
            </div>
          )}

        </div>
      </div>

      <WordPeek word={peek} anchorRect={peekRect} book={detail.bookId} accent={accent} voice={settings.voice} onClose={closePeek} onCollect={collectPeek} autoSpeak={true} />
      <CollectModal target={collectFor} onClose={closeCollect} />
      {rootFamilyModal}
    </PickCtx.Provider>
  );
}
