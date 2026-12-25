import { Prisma, type StudySource } from "@prisma/client";
import { wordFreq, type WordFreq } from "./dict";
import { fetchYoudaoDict } from "./dict-db";
import { wordCore, wordView, type WordView, type DictPart } from "./word-view";
import { AI_CARD_SELECT, AI_RUN_SELECT, aiDetailSelect, aiProvidersWithData, aiRowOf, isFullAiRow, pickAi, type AiPreference, type WordAiRelations, AI_PROVIDERS, type AiProvider } from "./ai/providers";
import { generateAvailable, isGenerating } from "./ai/generate-state";
import { prisma } from "./db";
import { ApiError } from "./api";
import { getConfig, getConfigInt } from "./config";
import { applyRating, doneTodayIds, isDone, NEW_PROGRESS, rateLabels, retrievability, type ProgressState, type RateResult, type SchedulerOptions } from "./scheduler";
import { deriveStatus, pieProgress, type WordStatus } from "./status";
import { fromDate, toDate } from "./dates";
import { getSettings } from "./settings";
import { RUN_MAX_EXAMPLES } from "./run-plan";
import { quotaFull, quotaFullMessage, type BookQuota } from "./wordbook-quota";
import { fetchAndCacheExamples } from "./youdao-examples";
import { RICH_SOURCE, upgradeWordWithYoudaoRich } from "./youdao-rich";
import { buildWordFingerprint } from "./offline-fingerprint";
import { wordCategories } from "./categories-db";
import type { WordCategory } from "./categories";
import { hasLocked, lockedOf, withoutLocked, type LockedBlocks } from "./locked";
import { createDetailQuota } from "./detail-quota";
import { practiceDifficulty, correctPracticeDifficulty, INITIAL_DIFFICULTY } from "./study-practice";
import { smartGroupGoal } from "./study-group";

/** ---------- 通用查询 ---------- */

export async function getCurrentWordbookId(userId: string): Promise<string | null> {
  const c = await prisma.userCurrentWordbook.findUnique({ where: { userId } });
  return c?.wordbookId ?? null;
}

export function toProgressState(p: { interval: number; stability: number | null; difficulty: number | null; reps: number; lapses: number; status: ProgressState["status"]; dueDate: Date | null; lastReview: Date | null } | null): ProgressState {
  if (!p) return { ...NEW_PROGRESS };
  return { interval: p.interval, stability: p.stability, difficulty: p.difficulty, reps: p.reps, lapses: p.lapses, status: p.status, dueDate: fromDate(p.dueDate), lastReview: fromDate(p.lastReview) };
}

/** FSRS 参数（需求 3.2.4）：优先读取用户自定义目标保持率（默认 93%），其余从 system_config 读取 */
export async function schedulerOptions(userId?: string): Promise<SchedulerOptions> {
  const [userSettings, cfgRetention, master, rawParams] = await Promise.all([
    userId ? getSettings(userId) : Promise.resolve(null),
    getConfig("study.retention"),
    getConfigInt("study.master_interval"),
    getConfig("study.fsrs_params"),
  ]);
  const userRet = userSettings?.retentionTarget;
  const sysRet = Number(cfgRetention);
  const retention = userRet && userRet > 0 && userRet < 1 ? userRet : (sysRet > 0 && sysRet < 1 ? sysRet : undefined);
  let w: number[] | undefined;
  try {
    const arr: unknown = rawParams ? JSON.parse(rawParams) : null;
    if (Array.isArray(arr) && arr.length >= 17 && arr.every((x) => typeof x === "number")) w = arr as number[];
  } catch { /* 配置不合法就用默认参数 */ }
  return { retention, masterInterval: master > 0 ? master : undefined, w };
}

/** ---------- 进度作用域（需求 3.3.6「独立进度」） ---------- */

/** 进度作用域：空串 = 全局进度（默认）；否则 = 开了「独立进度」的词库 id。user_word_progress / study_log 的 scope 列就是它 */
export type Scope = string;
export const GLOBAL_SCOPE: Scope = "";

/** 这本词库是否开了独立进度（没有设置行 = 没开） */
export async function ownProgressOf(userId: string, wordbookId: string): Promise<boolean> {
  const s = await prisma.userWordbookSetting.findUnique({ where: { userId_wordbookId: { userId, wordbookId } }, select: { ownProgress: true } });
  return s?.ownProgress ?? false;
}

/** 用户开了独立进度的词库 id 集合（词库列表一次取，不逐本查） */
export async function ownProgressBooks(userId: string): Promise<Set<string>> {
  const rows = await prisma.userWordbookSetting.findMany({ where: { userId, ownProgress: true }, select: { wordbookId: true } });
  return new Set(rows.map((r) => r.wordbookId));
}

/**
 * 一本词库的进度作用域：开了独立进度就是它自己的 id，否则全局。
 * 不传词库（详情页直接打开、点词小框、学习页）按当前学习词库算；没有当前词库就是全局。
 * 只查设置行，不校验词库可见性：别人的词库上不可能有这个用户的设置行，查出来自然是全局
 */
export async function scopeOfBook(userId: string, wordbookId?: string | null): Promise<Scope> {
  const id = wordbookId ?? await getCurrentWordbookId(userId);
  if (!id) return GLOBAL_SCOPE;
  return (await ownProgressOf(userId, id)) ? id : GLOBAL_SCOPE;
}

/** 单词在当前用户视角下的状态：只看该作用域里的进度记录，与词库无关 */
export async function wordStatusFor(userId: string, wordId: string, scope: Scope): Promise<{ status: WordStatus; progress: ProgressState }> {
  const p = await prisma.userWordProgress.findUnique({ where: { userId_wordId_scope: { userId, wordId, scope } } });
  return { status: deriveStatus({ progressStatus: p?.status ?? null }), progress: toProgressState(p) };
}

/** ---------- 单词详情（3.2.5） ---------- */

export type WordDetail = {
  id: string; spelling: string; display: string | null;
  /** 词条内容指纹（协议版本 + 词典/AI/笔记更新时间），供离线缓存增量比对 */
  fp?: string;
  /** 有本词资料的厂商（按 AI_PROVIDERS 顺序），详情页顶部的来源切换用 */
  aiAvailable: AiProvider[];
  /** 词条展示视图：词典字段 + AI 字段，含兜底 */
  view: WordView;
  /** 词频 Tab：当代语料 / BNC 排名、柯林斯星级、牛津 3000、考试标签 */
  freq: WordFreq;
  /** 同类词（需求 3.4 I7）：本词所属的类别及各类别里的其它词，按词表顺序；不在任何类别里是空数组 */
  categories: WordCategory[];
  status: WordStatus; progress: ProgressState; labels: { know: string; fuzzy: string };
  note: string | null;
  history: Array<{ d: string; r: RateResult; i: number }>;
  /** 状态与学习记录按哪本词库的进度算：从列表点进来是那本，否则是当前学习词库；打分时原样传回 */
  bookId: string | null;
  bookName: string | null;
  /** 那本就是当前学习词库（顶部标「当前词库」还是「词库」） */
  bookIsCurrent: boolean;
  /** 那本词库是否开了独立进度（顶部要标出来，免得把两套进度看混） */
  ownProgress: boolean;
  /** 本地词典推导的派生词族（含自身首行，零 AI） */
  derived?: Array<{ w: string; pos: string; zh: string; tag?: string; isSelf?: boolean }>;
  /** 24 小时内看过的词条超过上限（需求 3.2.5）：view 里那四块已去掉，locked 是本词原来有的几块，提示里列出来 */
  limited?: { limit: number; locked: LockedBlocks };
  /**
   * 「生成 AI 资料」按钮（需求 3.4 I8）：没有任何厂商的资料、功能又开着（服务器有密钥、每日上限 > 0）才有；
   * running = 已经有人在生成这个词（页面直接进轮询），limit = 每人 24 小时的上限（写进按钮下面的说明）
   */
  aiGenerate?: { running: boolean; limit: number };
};

/** 洗牌（Fisher-Yates）：详情页的例句每次进入都换个顺序，自动朗读读到的那一条也就跟着变 */
function shuffled<T>(xs: readonly T[]): T[] {
  const a = xs.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

/**
 * 详情：按用户设置的资料来源取该词的 AI 行（word_ai_*），没有就词典兜底。
 * `bookId` 是「从哪本词库点进来的」：状态、学习记录、打分按钮都按那本的进度作用域算；不传按当前学习词库
 */
const TAG_LABEL: Record<string, string> = { zk: "中考", gk: "高考", cet4: "四级", cet6: "六级", ky: "考研", ielts: "雅思", toefl: "托福", gre: "GRE" };
/** 按基础到高阶优先取最低门槛考试标签，避免把中考基础词标成雅思 */
function pickExamTag(tags?: string[]): string | undefined {
  if (!tags?.length) return undefined;
  for (const k of ["zk", "gk", "cet4", "cet6", "ky", "ielts", "toefl", "gre"]) if (tags.includes(k)) return TAG_LABEL[k];
  return undefined;
}
function firstPosZh(translation?: string | null): { pos: string; zh: string } {
  if (!translation) return { pos: "", zh: "" };
  const line = translation.split(/\r?\n/).map((s) => s.trim()).find(Boolean) ?? "";
  const m = line.match(/^([a-z]+\.(?:\s*[a-z]+\.)*)\s*(.+)$/i);
  const raw = (m ? m[2] : line).replace(/,\s*/g, "，").replace(/;\s*/g, "；").trim();
  const brief = raw.split(/[，；]+/).map((s) => s.trim()).filter(Boolean).slice(0, 2).join("；");
  return { pos: m ? m[1] : "", zh: brief };
}
async function lookupDerived(word: { id: string; spelling: string; translation?: string | null; tags?: string[] }) {
  const sp = word.spelling.toLowerCase();
  if (!/^[a-z]{3,}$/.test(sp)) return [];
  const stem = sp.length >= 5 && /[ey]$/.test(sp) ? sp.slice(0, -1) : sp;
  const rows = await prisma.word.findMany({
    where: { spelling: { startsWith: stem }, kind: "word", NOT: { id: word.id }, translation: { not: null } },
    select: { spelling: true, display: true, translation: true, tags: true, frq: true },
    orderBy: [{ frq: { sort: "asc", nulls: "last" } }, { spelling: "asc" }],
    take: 16,
  });
  const filtered = rows
    .filter((r) => r.spelling.length <= sp.length + 7 && !/^(ing|ed|es|s)$/.test(r.spelling.slice(sp.length)) || (r.translation && /\b(adj|n|adv)\./.test(r.translation)))
    .slice(0, 5);
  if (!filtered.length) return [];
  const selfInfo = firstPosZh(word.translation);
  return [
    { w: sp, pos: selfInfo.pos, zh: selfInfo.zh, tag: pickExamTag(word.tags), isSelf: true },
    ...filtered.map((r) => {
      const info = firstPosZh(r.translation);
      return { w: r.display ?? r.spelling, pos: info.pos, zh: info.zh, tag: pickExamTag(r.tags) };
    }),
  ];
}

/** 按 ECDICT 的 pos 频率占比（如 r:85/a:8/n:4/v:1）对词性释义降序重排，让最常用词性排在最前 */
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
function sortMeaningsByPosFreq<T extends { pos: string }>(meanings: T[], posStr?: string | null): T[] {
  if (meanings.length <= 1 || !posStr) return meanings;
  const freq = parsePosFreq(posStr);
  if (!freq.size) return meanings;
  const score = (pos: string) => {
    const first = pos.toLowerCase().replace(/[^a-z]+/g, " ").trim().split(/\s+/)[0] ?? "";
    const code = POS_CODE[first] ?? first;
    return freq.get(code) ?? -1;
  };
  return meanings.slice().sort((a, b) => score(b.pos) - score(a.pos));
}

export async function buildWordDetail(userId: string, word: DictPart & { id: string; spelling: string; display?: string | null; frq?: number | null; bnc?: number | null; collins?: number | null; oxford?: boolean; tags?: string[] }, today?: string, bookId?: string | null): Promise<WordDetail> {
  // 设置先取（走请求级缓存，不查库）：知道要看哪家，才能只取那一家的整行
  const settings = await getSettings(userId);
  const primary: AiProvider = settings.aiProvider === "auto" ? AI_PROVIDERS[0] : settings.aiProvider;
  // 传进来的词库要是用户看不到的（乱拼的 id），当没传处理，退回当前学习词库
  const ctxBook = bookId ? await prisma.wordbook.findFirst({ where: { id: bookId, OR: [{ type: "builtin" }, { ownerId: userId }] }, select: { id: true } }) : null;
  const currentId = await getCurrentWordbookId(userId);
  const useBookId = ctxBook?.id ?? currentId;
  const scope = await scopeOfBook(userId, useBookId);
  const [st, note, logs, ai, categories, derived, dictMeta] = await Promise.all([
    wordStatusFor(userId, word.id, scope),
    prisma.userWordNote.findUnique({ where: { userId_wordId: { userId, wordId: word.id } } }),
    prisma.studyLog.findMany({ where: { userId, wordId: word.id, scope }, orderBy: [{ studyDate: "asc" }, { studiedAt: "asc" }], take: 200 }),
    prisma.word.findUnique({ where: { id: word.id }, select: { dictUpdatedAt: true, ...aiDetailSelect(primary) } }),
    // 同类词成员的主释义按用户选的资料来源取，与单词列表同一口径
    wordCategories(word.id, settings.aiProvider),
    lookupDerived(word),
    prisma.dictEntry.findFirst({ where: { spelling: word.spelling }, select: { pos: true } }),
  ]);
  const aiAvailable = ai ? aiProvidersWithData(ai) : [];
  // 一家资料都没有的词才给「生成 AI 资料」按钮（需求 3.4 I8）；功能没开（没密钥 / 上限 0）就不给——这是少数路径，多查一次配置无妨
  const generateLimit = aiAvailable.length ? 0 : await generateAvailable();
  // 选中哪一家：与 pickAi 一致——auto 取第一家有资料的，指定厂商没资料就退回词典
  const provider = settings.aiProvider === "auto" ? aiAvailable[0] ?? null : aiAvailable.includes(settings.aiProvider) ? settings.aiProvider : null;
  let row = provider ? aiRowOf(ai!, provider) : null;
  // auto 且首选厂商没有这个词时才会走到（现在是 DeepSeek 优先，只有 OpenAI 独有的词才补这一次查询）
  if (provider && !isFullAiRow(row)) {
    const full = await prisma.word.findUnique({ where: { id: word.id }, select: aiDetailSelect(provider) });
    row = full ? aiRowOf(full, provider) : null;
  }
  // 若词条还没有升级为权威词源（例如清空旧 kajweb 后首次遇到、或插件新收的词），现场自动拉取并永久落库
  const needRichUpgrade = word.id && (!row || !("source" in row) || (row as { source?: string | null }).source !== RICH_SOURCE);
  if (needRichUpgrade && !row) {
    const upgraded = await upgradeWordWithYoudaoRich(word.id, word.spelling);
    if (upgraded) {
      const [freshWord, freshAi] = await Promise.all([
        prisma.word.findUnique({ where: { id: word.id }, select: { phonetic: true, translation: true, dictUpdatedAt: true } }),
        prisma.word.findUnique({ where: { id: word.id }, select: aiDetailSelect("deepseek") }),
      ]);
      if (freshWord?.phonetic) word = { ...word, phonetic: freshWord.phonetic };
      if (freshWord?.translation) word = { ...word, translation: freshWord.translation };
      if (ai && freshWord) ai.dictUpdatedAt = freshWord.dictUpdatedAt;
      if (ai && freshAi?.aiDeepseek) ai.aiDeepseek = freshAi.aiDeepseek;
      row = freshAi ? aiRowOf(freshAi, "deepseek") : row;
    }
  }
  const book = useBookId ? await prisma.wordbook.findUnique({ where: { id: useBookId }, select: { name: true } }) : null;
  const view = wordView(word, isFullAiRow(row) ? row : null, provider);
  if (view.examples.length === 0 && row && "examples" in row && Array.isArray(row.examples) && row.examples.length > 0) {
    view.examples = (row.examples as Array<{ en: string; zh: string }>).filter((e) => e?.en && e?.zh);
  }
  const spLower = word.spelling.trim().toLowerCase();
  const spStem = spLower.includes(" ") ? spLower.split(/\s+/)[0] : spLower.slice(0, Math.min(spLower.length, 4));
  const spRe = spStem.length >= 3 ? new RegExp(`\\b${spStem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i") : null;
  const hasStemMatch = !spRe || view.examples.some((e) => spRe.test(e.en));
  let examplesRefreshedAt: Date | null = null;
  if (view.examples.length === 0 && word.id) {
    const fetched = await fetchAndCacheExamples(word.id, word.spelling, { preferShort: true });
    if (fetched.length) { view.examples = fetched; examplesRefreshedAt = new Date(); }
  } else if (word.id && (!hasStemMatch || view.examples.every((e) => e.en.trim().length > 95))) {
    // 现有例句全是不含本词词干的同形乌龙句（如 grind→ground）或全是超长难句时，自动重抓干净短句并覆盖缓存
    const fetched = await fetchAndCacheExamples(word.id, word.spelling, {
      preferShort: true,
      existing: hasStemMatch ? view.examples : undefined,
    });
    if (fetched.length) { view.examples = fetched; examplesRefreshedAt = new Date(); }
  }
  if (!view.phonetic && word.id) {
    const yd = await fetchYoudaoDict(word.spelling);
    if (yd?.phonetic) {
      const ph = yd.phonetic.replace(/^\/|\/$/g, "").trim();
      if (ph) {
        view.phonetic = { us: `/${ph}/`, uk: `/${ph}/` };
        prisma.word.update({ where: { id: word.id }, data: { phonetic: ph } }).catch(() => {});
      }
    }
  }
  if (view.meaningsSource !== "ai") view.meanings = sortMeaningsByPosFreq(view.meanings, dictMeta?.pos);
  // 永远把精炼短句（≤ 85 字符）排在最前，只在短句内部随机换句，绝不把长难句随机顶到第一条
  const shortEx = view.examples.filter((e) => e.en.trim().length <= 85);
  const longEx = view.examples.filter((e) => e.en.trim().length > 85);
  view.examples = [...shuffled(shortEx), ...longEx];
  const fp = buildWordFingerprint({
    dictUpdatedAt: ai?.dictUpdatedAt,
    deepseekAt: examplesRefreshedAt ?? ai?.aiDeepseek?.generatedAt,
    openaiAt: ai?.aiOpenai?.generatedAt,
    noteUpdatedAt: note?.updatedAt,
  });
  return {
    id: word.id, spelling: word.spelling, display: word.display ?? null, fp, view,
    aiAvailable,
    freq: wordFreq(word),
    categories,
    derived,
    // 打分按钮的天数按客户端日期算，否则和实际打分用的日期差一天（审计 F026）
    status: st.status, progress: st.progress, labels: rateLabels(st.progress, await schedulerOptions(), today),
    note: note?.note ?? null,
    history: logs.map((l) => ({ d: fromDate(l.studyDate)!, r: l.result, i: l.nextInterval })),
    bookId: useBookId, bookName: book?.name ?? null, bookIsCurrent: !!useBookId && useBookId === currentId, ownProgress: scope !== GLOBAL_SCOPE,
    ...(generateLimit > 0 ? { aiGenerate: { running: isGenerating(word.spelling), limit: generateLimit } } : {}),
  };
}

// 整个进程只要一份计数：API 路由与页面的服务端取数都用它，开发模式热更新也会重新执行本模块，
// 挂在 globalThis 上才不会各算各的（同 lib/db.ts 的 Prisma 单例）
const quotaHolder = globalThis as unknown as { aiwordDetailQuota?: ReturnType<typeof createDetailQuota> };
const detailQuota = (quotaHolder.aiwordDetailQuota ??= createDetailQuota());

/**
 * 登录后的详情：助记 / 词源与构词 / 易混词 / 常见错误四块（公开页不放，需求 3.7 P13）每个账号 24 小时有上限（需求 3.2.5），
 * 免得注册个账号就把它们批量拿走。本词这四块一块都没有的不计数；超了只去掉这四块、带上 limited，其余内容与打分照常。
 * 凡是把 buildWordDetail 的结果交给用户的地方（/api/words/[spelling]、详情页的服务端取数）都要过这一道
 */
export async function applyDetailQuota(user: { id: string; createdAt: Date }, detail: WordDetail): Promise<WordDetail> {
  const locked = lockedOf(detail.view);
  if (!hasLocked(locked)) return detail;
  const [perUser, perNewUser, newDays] = await Promise.all([
    getConfigInt("detail.daily_per_user"), getConfigInt("detail.daily_per_new_user"), getConfigInt("detail.new_user_days", 0),
  ]);
  const limit = Date.now() - user.createdAt.getTime() < newDays * 86_400_000 ? perNewUser : perUser;
  if (detailQuota.take(user.id, detail.id, limit)) return detail;
  return { ...detail, view: withoutLocked(detail.view), limited: { limit, locked } };
}

/** ---------- 打分（3.2.4） ---------- */

export type RateOutcome = Awaited<ReturnType<typeof rateWord>>;

/**
 * 打分：整段放在一个事务里，并按 (用户, 词) 加咨询锁——
 * 原来是「读进度 → 算 → 写」三步分开，同一个词的并发打分（离线补交、多标签页）会互相覆盖，
 * clientTs 幂等也是先查后插，并发时后到的那条撞唯一键变成 500（审计 F175）。
 * preview = true 时只算不写：守卫、调度都照常走，返回值与真打分一模一样，但进度与学习记录都不落库——
 * 单词列表的「加进度」靠它先拿到结果本地显示，撤销期过后再用同一个 clientTs 真正提交。
 * scope 是进度作用域（见 scopeOfBook）：读写哪一套进度、守卫看哪一套记录，都只在这个作用域里
 */
export async function rateWord(userId: string, wordId: string, result: RateResult, today: string, clientTs?: string, source: StudySource = "study", preview = false, scope: Scope = GLOBAL_SCOPE, lapsed = false, _practiceRated = false, offlineBaseReps?: number, easy = false, hard = false) {
  const opts = await schedulerOptions(userId);
  // 「今天」一律按客户端本地日期存的 study_date 算，不用服务器 UTC 时刻（审计 F035）
  const studyDate = toDate(today)!;
  try {
    return await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${userId}:${wordId}:${scope}`}))`;
      // 幂等：同一 clientTs 重复提交直接返回当前进度（幂等键按用户唯一，不分作用域；重复提交的作用域与原来一致）
      if (clientTs) {
        const dup = await tx.studyLog.findUnique({ where: { userId_clientTs: { userId, clientTs } } });
        if (dup) {
          const p = await tx.userWordProgress.findUnique({ where: { userId_wordId_scope: { userId, wordId, scope: dup.scope } } });
          return { progress: toProgressState(p), nextInterval: dup.nextInterval, requeueToday: dup.nextInterval === 0 && (dup.result === "fuzzy" || dup.result === "reset"), duplicate: true, skipped: null as string | null };
        }
      }
      const existing = await tx.userWordProgress.findUnique({ where: { userId_wordId_scope: { userId, wordId, scope } } });
      // Another device already advanced this snapshot. Do not advance it twice on reconnect.
      // A genuinely forgotten offline round can still shorten today's interval conservatively.
      const offlineConflict = offlineBaseReps != null && (existing?.reps ?? 0) > offlineBaseReps && (fromDate(existing?.lastReview ?? null) ?? "") >= today;
      if (offlineConflict && result === "know" && !lapsed) {
        return { progress: toProgressState(existing), nextInterval: existing?.interval ?? 0, requeueToday: false, duplicate: true, skipped: "offline_overlap" as string | null };
      }
      // 已移出 / 已掌握的词不能被一张过期的队列用「认识 / 模糊」悄悄拉回学习中（审计 F176）
      if ((result === "know" || result === "fuzzy") && (existing?.status === "removed" || existing?.status === "mastered")) {
        return { progress: toProgressState(existing), nextInterval: -1, requeueToday: false, duplicate: false, skipped: existing.status as string | null };
      }
      // 同一个词当天已经打过「认识 / 已掌握」，再打一次「认识」不重复记（多标签页、多设备用旧队列，审计 NU06）。
      // 只看今天最后一条记录：认识之后又「重新记」的词已经清成新卡，再打认识要照常记——
      // 原来只要今天有过一条认识就拦，重新记后的词在列表里是「未开始」，拖到「加进度」却被告知今天学过
      let alreadyFuzziedToday = false;
      if (result === "know") {
        const last = await tx.studyLog.findFirst({ where: { userId, wordId, studyDate, scope }, orderBy: { studiedAt: "desc" }, select: { result: true, nextInterval: true } });
        if (last && isDone(last.result) && !(offlineConflict && lapsed && (existing?.interval ?? 0) > 1)) {
          return { progress: toProgressState(existing), nextInterval: last.nextInterval, requeueToday: false, duplicate: true, skipped: null as string | null };
        }
        if (last && last.result === "fuzzy") alreadyFuzziedToday = true;
      } else if (result === "fuzzy") {
        const prevFuzzy = await tx.studyLog.findFirst({ where: { userId, wordId, studyDate, scope, result: "fuzzy" }, select: { id: true } });
        if (prevFuzzy) alreadyFuzziedToday = true;
      }
      // 补交上来的旧打分不能把更新的进度改回去：另一台设备已经在更晚的日期学过这个词了（审计 NU02）
      const lastReview = fromDate(existing?.lastReview ?? null);
      if ((result === "know" || result === "fuzzy") && lastReview && lastReview > today) {
        if (!preview) await tx.studyLog.create({ data: { userId, wordId, result, nextInterval: existing?.interval ?? 0, clientTs: clientTs ?? null, studyDate, source, scope } });
        return { progress: toProgressState(existing), nextInterval: existing?.interval ?? 0, requeueToday: false, duplicate: false, skipped: "stale" as string | null };
      }
      const outcome = applyRating(toProgressState(existing), result, today, { ...opts, lapsed, alreadyFuzziedToday, easy, hard });
      const p = outcome.progress;
      if (!preview) {
        const fields = { interval: p.interval, stability: p.stability, difficulty: p.difficulty, reps: p.reps, lapses: p.lapses, status: p.status, dueDate: toDate(p.dueDate), lastReview: toDate(p.lastReview) };
        await tx.userWordProgress.upsert({ where: { userId_wordId_scope: { userId, wordId, scope } }, create: { userId, wordId, scope, ...fields }, update: fields });
        await tx.studyLog.create({ data: { userId, wordId, result, nextInterval: outcome.nextInterval, clientTs: clientTs ?? null, studyDate, source, scope } });
        // 标为熟词或自动掌握后，自动从「我的生词」移出归为熟词
        if (p.status === "mastered") {
          const ownBooks = await tx.wordbook.findMany({ where: { ownerId: userId, type: { not: "builtin" } }, select: { id: true } });
          if (ownBooks.length) {
            const ids = ownBooks.map((b) => b.id);
            const del = await tx.wordbookWord.deleteMany({ where: { wordbookId: { in: ids }, wordId } });
            if (del.count > 0) {
              for (const id of ids) {
                const cnt = await tx.wordbookWord.count({ where: { wordbookId: id } });
                await tx.wordbook.update({ where: { id }, data: { wordCount: cnt } });
              }
            }
          }
        }
      }
      return { progress: p, nextInterval: outcome.nextInterval, requeueToday: outcome.requeueToday, duplicate: false, skipped: null as string | null };
    });
  } catch (e) {
    // wordId 不存在是外键错误，应当回 404 而不是 500（审计 F014）
    const code = e instanceof Prisma.PrismaClientKnownRequestError ? e.code : "";
    if (code === "P2003") throw new ApiError(404, "词条不存在或已被删除", "word_not_found");
    throw e;
  }
}

/** 批量打分里每个词的结果：字段与 rateWord 的返回值同义（加进度的预览靠它按词刷新各行） */
export type BatchRateItem = { wordId: string; progress: ProgressState; nextInterval: number; duplicate: boolean; skipped: string | null };

/** 兼容旧练习接口：FSRS 单核下不再由单题练习改写 difficulty，只返回当前真实进度。 */
export async function ratePractice(userId: string, wordId: string, _passed: boolean, _today: string, _clientTs: string, scope: Scope) {
  const existing = await prisma.userWordProgress.findUnique({ where: { userId_wordId_scope: { userId, wordId, scope } } });
  const p = toProgressState(existing);
  return { progress: p, nextInterval: p.interval, requeueToday: false };
}

/**
 * 单词列表的批量操作（3.3.5）：重新记 / 加进度 / 已掌握 / 移出，一次最多 500 个词。
 * 与 rateWord 的区别只在「一次事务处理一批」（性能优化 P1-7）：
 * 原来逐词调 rateWord，每个词一个事务、一次咨询锁、五六次往返，500 个词就是三千多次往返，
 * 在单核服务器上要好几秒。这里改成一个事务：一次性把这批词的锁全拿到、一次读出已有进度、
 * 逐词用同一个 applyRating 算（调度规则仍然只有这一份实现），最后一条 createMany 写学习记录。
 * 加进度（know）照 rateWord 的三条守卫逐词判断：已移出 / 已掌握的不拉回（F176）、今天最后一条已是认识 / 已掌握的不重复记（NU06）、
 * 别的设备在更晚的日期学过的只记日志不改进度（NU02）；另外三种结果不经过这些守卫，与 rateWord 一样。
 * preview = true 只算不写（多选「加进度」先拿结果本地显示，撤销期过后再真正提交）。
 * 不带 clientTs：真正提交时那条「今天已记过就不重复记」的守卫本身就让重复提交无害
 */
export async function rateWordsBatch(userId: string, wordIds: string[], result: Extract<RateResult, "know" | "master" | "reset" | "remove">, today: string, scope: Scope = GLOBAL_SCOPE, preview = false) {
  const ids = Array.from(new Set(wordIds)).sort();
  if (!ids.length) return { done: 0, items: [] as BatchRateItem[] };
  const opts = await schedulerOptions();
  const studyDate = toDate(today)!;
  try {
    return await prisma.$transaction(async (tx) => {
      // 锁的粒度与单词打分保持一致（按用户 + 词 + 作用域），否则批量与单词打分并发时锁不到同一把（审计 F175）。
      // 排序后一次性获取，避免两个批量互相等对方的锁
      const keys = ids.map((w) => `${userId}:${w}:${scope}`);
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(k)) FROM unnest(${keys}::text[]) AS t(k)`;
      const existing = await tx.userWordProgress.findMany({ where: { userId, wordId: { in: ids }, scope } });
      const byId = new Map(existing.map((p) => [p.wordId, p]));
      // 加进度要看每个词今天最后一条记录（按时间正序读，后面的覆盖前面的）
      const lastToday = new Map<string, { result: RateResult; nextInterval: number }>();
      if (result === "know") {
        const logs = await tx.studyLog.findMany({ where: { userId, wordId: { in: ids }, studyDate, scope }, orderBy: { studiedAt: "asc" }, select: { wordId: true, result: true, nextInterval: true } });
        for (const l of logs) lastToday.set(l.wordId, l);
      }
      const logs: Prisma.StudyLogCreateManyInput[] = [];
      const items: BatchRateItem[] = [];
      for (const wordId of ids) {
        const row = byId.get(wordId) ?? null;
        const cur = toProgressState(row);
        if (result === "know") {
          if (row?.status === "removed" || row?.status === "mastered") {
            items.push({ wordId, progress: cur, nextInterval: -1, duplicate: false, skipped: row.status });
            continue;
          }
          const last = lastToday.get(wordId);
          if (last && isDone(last.result)) {
            items.push({ wordId, progress: cur, nextInterval: last.nextInterval, duplicate: true, skipped: null });
            continue;
          }
          const lastReview = fromDate(row?.lastReview ?? null);
          if (lastReview && lastReview > today) {
            logs.push({ userId, wordId, result, nextInterval: row?.interval ?? 0, studyDate, source: "list", scope });
            items.push({ wordId, progress: cur, nextInterval: row?.interval ?? 0, duplicate: false, skipped: "stale" });
            continue;
          }
        }
        const outcome = applyRating(cur, result, today, opts);
        const p = outcome.progress;
        if (!preview) {
          const fields = { interval: p.interval, stability: p.stability, difficulty: p.difficulty, reps: p.reps, lapses: p.lapses, status: p.status, dueDate: toDate(p.dueDate), lastReview: toDate(p.lastReview) };
          await tx.userWordProgress.upsert({ where: { userId_wordId_scope: { userId, wordId, scope } }, create: { userId, wordId, scope, ...fields }, update: fields });
        }
        logs.push({ userId, wordId, result, nextInterval: outcome.nextInterval, studyDate, source: "list", scope });
        items.push({ wordId, progress: p, nextInterval: outcome.nextInterval, duplicate: false, skipped: null });
      }
      if (!preview && logs.length) await tx.studyLog.createMany({ data: logs });
      return { done: items.filter((i) => !i.duplicate && !i.skipped).length, items };
    }, { timeout: 120_000, maxWait: 10_000 });
  } catch (e) {
    // 整批是一个事务：某个词被并发删掉时整批回滚，前端会重新同步列表（审计 F014）
    const code = e instanceof Prisma.PrismaClientKnownRequestError ? e.code : "";
    if (code === "P2003") throw new ApiError(404, "词条不存在或已被删除", "word_not_found");
    throw e;
  }
}

/** ---------- 今日队列（3.2.1 / 3.2.3 / 开发计划 6） ---------- */

/** 今日队列携带个人进度、基础释义和首条例句，完整详情在后台预取。 */
export type ChoiceOption = { word: string; pos: string; zh: string; correct: boolean };
export type QueueItem = { wordId: string; spelling: string; display: string | null; kind: "review" | "new"; reps?: number; progress?: ProgressState; preview?: WordView; phonetic: { us: string; uk: string } | null; examples: string[]; choices?: ChoiceOption[] };

const cleanChoiceZh = (s: string) => s.replace(/\[[^\]]*\]\s*/g, "").replace(/【[^】]*】\s*/g, "").replace(/,\s*/g, "，").replace(/;\s*/g, "；").split(/[；]+/).map((x) => x.trim()).filter(Boolean).slice(0, 2).join("；");

/** 轻量编辑距离，用于从候选池挑出形近/易混干扰项 */
function editDist(a: string, b: string): number {
  const m = a.length, n = b.length;
  if (Math.abs(m - n) > 4) return 99;
  const dp = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
      prev = tmp;
    }
  }
  return dp[n];
}

/** 为小组内每个词生成 4 选 1 易混选项（1 正解 + 3 同前缀/形近/同词性易混干扰项，零 AI） */
async function attachChoices(items: QueueItem[], rawWords: Map<string, { translation?: string | null }>, bookId: string | null) {
  if (!items.length) return;
  const prefixes = Array.from(new Set(items.map((i) => i.spelling.toLowerCase().slice(0, 2)).filter((s) => s.length >= 2)));
  const [prefixRows, bookRows] = await Promise.all([
    prefixes.length
      ? prisma.word.findMany({
          where: {
            kind: "word",
            translation: { not: null },
            OR: prefixes.map((pf) => ({ spelling: { startsWith: pf } })),
          },
          select: { id: true, spelling: true, translation: true },
          take: 360,
          orderBy: { frq: { sort: "asc", nulls: "last" } },
        })
      : Promise.resolve([]),
    prisma.word.findMany({
      where: {
        kind: "word",
        translation: { not: null },
        ...(bookId ? { wordbooks: { some: { wordbookId: bookId } } } : {}),
      },
      select: { id: true, spelling: true, translation: true },
      take: 120,
      orderBy: { frq: { sort: "asc", nulls: "last" } },
    }),
  ]);

  const mergedMap = new Map<string, { id: string; spelling: string; translation: string | null }>();
  for (const r of [...prefixRows, ...bookRows]) mergedMap.set(r.id, r);
  const pool = [...mergedMap.values()].map((r) => {
    const c = wordCore({ translation: r.translation }, null);
    return { id: r.id, spelling: r.spelling.toLowerCase(), pos: c.pos, zh: cleanChoiceZh(c.def ?? "") };
  }).filter((p) => p.zh.length > 0);

  for (const it of items) {
    const meta = rawWords.get(it.wordId);
    const c = wordCore({ translation: meta?.translation }, null);
    const pos = c.pos;
    const zh = cleanChoiceZh(c.def ?? "");
    if (!zh) continue;
    const sp = it.spelling.toLowerCase();
    const scored = pool
      .filter((p) => {
        if (p.id === it.wordId || p.spelling === sp || p.zh === zh) return false;
        // 排除同一词的直接词形变化（如 constrain vs constrained / constraining）
        if (Math.min(sp.length, p.spelling.length) >= 4 && (p.spelling.startsWith(sp) || sp.startsWith(p.spelling))) return false;
        return true;
      })
      .map((p) => {
        const samePos = pos && p.pos && p.pos.split(".")[0] === pos.split(".")[0] ? 0 : 3.5;
        const pre3 = sp.length >= 3 && p.spelling.startsWith(sp.slice(0, 3)) ? -3.0 : 0;
        const pre2 = !pre3 && sp.length >= 2 && p.spelling.startsWith(sp.slice(0, 2)) ? -2.0 : 0;
        const pre1 = !pre3 && !pre2 && p.spelling[0] === sp[0] ? -0.8 : 0;
        const suf2 = sp.length >= 4 && p.spelling.length >= 4 && p.spelling.slice(-2) === sp.slice(-2) ? -1.2 : 0;
        const lenDiff = Math.abs(p.spelling.length - sp.length) * 0.6;
        const dist = Math.min(8, editDist(sp, p.spelling));
        return { p, score: samePos + pre3 + pre2 + pre1 + suf2 + lenDiff + dist + Math.random() * 1.2 };
      })
      .sort((a, b) => a.score - b.score);

    const distractors: ChoiceOption[] = [];
    const usedZh = new Set([zh]);
    for (const s of scored) {
      if (usedZh.has(s.p.zh)) continue;
      usedZh.add(s.p.zh);
      distractors.push({ word: s.p.spelling, pos: s.p.pos, zh: s.p.zh, correct: false });
      if (distractors.length >= 3) break;
    }
    if (distractors.length === 3) {
      it.choices = shuffle([{ word: it.display ?? it.spelling, pos, zh, correct: true }, ...distractors]);
    }
  }
}
/** 队列只取音标与例句两列（AI_CARD_SELECT），所以这里的 AI 行是窄类型 */
type AiCardRow = { phoneticUs: string | null; phoneticUk: string | null; examples: Prisma.JsonValue };
const cardOf = (w: DictPart & WordAiRelations<AiCardRow>, pref: AiPreference) => {
  const p = pickAi(w, pref);
  const v = wordView(w, p?.row, p?.provider ?? null);
  const preview = { ...v, examples: v.examples.slice(0, 1) };
  return { phonetic: v.phonetic, examples: preview.examples.map((e) => e.en), preview };
};

function shuffle<T>(arr: T[]): T[] {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

/**
 * 今日队列。`statsOnly` 只算首页要的那几个数字，不把词取回来（性能优化 P1-6）：
 * 首页只显示「待学新词 / 待复习 / 今日已完成」，但原来要把整条队列（含每个词的音标、例句）都算出来，
 * 每日新词量设得大、又选了随机顺序时，服务端实测要 230–330 ms。走的是同一套 where 条件与同一套
 * 配额算法，数字与真正进队列的条数一致。
 */
export async function buildTodayQueue(userId: string, today: string, opts: { extra?: number; statsOnly?: boolean; mode?: "all" | "learn" | "review" | "leech"; free?: boolean; groupSize?: number; poolSize?: number } = {}) {
  const leech = opts.mode === "leech";
  const globalLearning = { userId, scope: GLOBAL_SCOPE, status: "learning" } as const;
  // 列表用 difficulty.toFixed(1) 后判断 >= 7.5，对应原值 >= 7.45；稳定度 >= 15 天自动摘掉历史 lapses 顽固帽
  const leechWhere: Prisma.UserWordProgressWhereInput = {
    ...globalLearning,
    OR: [
      { difficulty: { gte: 7.45 }, reps: { gte: 1 } },
      { lapses: { gte: 2 }, OR: [{ stability: null }, { stability: { lt: 15 } }] },
    ],
  };
  const [settings, bookId, leechCount] = await Promise.all([
    getSettings(userId),
    // 空串随打分请求传回，避免 null 回退到当前词库的独立进度。
    leech ? GLOBAL_SCOPE : getCurrentWordbookId(userId),
    prisma.userWordProgress.count({ where: leechWhere }),
  ]);
  // 队列、到期复习、今日统计都只看当前词库的进度作用域：开了独立进度的词库不会把全局进度里到期的词混进来
  const scope = await scopeOfBook(userId, bookId);
  // 今天 = study_date 等于客户端本地日期；用服务器 UTC 时刻切会让时区不同的用户错开一天（审计 F035）
  const studyDate = toDate(today)!;
  const activeBookIds = settings.activeBookIds?.length ? settings.activeBookIds : (bookId ? [bookId] : []);
  const memberWhere = !leech && activeBookIds.length
    ? Prisma.validator<Prisma.WordbookWordWhereInput>()({ wordbookId: { in: activeBookIds }, word: { progress: { none: { userId, scope, status: { in: ["learning", "mastered", "removed"] } } } } })
    : null;

  // 并行拉取今日日志与未背新词集合，省掉 1 次跨洋 Neon RTT
  const [todayLogs, remainRows] = await Promise.all([
    prisma.studyLog.findMany({ where: { userId, studyDate, scope }, orderBy: { studiedAt: "asc" }, select: { wordId: true, result: true, source: true } }),
    memberWhere ? prisma.wordbookWord.findMany({ where: memberWhere, distinct: ["wordId"], select: { wordId: true } }) : Promise.resolve([]),
  ]);
  const doneToday = doneTodayIds(todayLogs);
  const doneStudying = new Set(todayLogs.filter((l) => l.source === "study" && l.result === "know").map((l) => l.wordId));
  const startedToday = new Set(todayLogs.filter((l) => l.source === "study" && (l.result === "know" || l.result === "fuzzy")).map((l) => l.wordId));

  // 复习：到期 learning 词，按 due 升序，受每日复习上限；今天刚学过/打过分的词最早明天再复习，不在当天立刻重现
  const skipReviewToday = Array.from(new Set([...doneToday, ...startedToday]));
  const dueWhere = Prisma.validator<Prisma.UserWordProgressWhereInput>()({ userId, scope, status: "learning", dueDate: { lte: toDate(today)! }, wordId: { notIn: skipReviewToday } });
  const reviewGroup = settings.reviewGroupSize || 20;
  const reviewLimit = leech ? reviewGroup : settings.reviewLimit;
  const leechCandidates = leechCount ? leechWhere : { ...globalLearning, difficulty: { gte: 7 } };
  const reviewWhere = leech ? leechCandidates : dueWhere;
  const [dueReviewsRaw, reviewCountRaw, reviewTotalRaw] = await Promise.all([
    opts.statsOnly
      ? Promise.resolve([])
      : prisma.userWordProgress.findMany({
          where: reviewWhere,
          orderBy: leech
            ? [{ lapses: "desc" }, { difficulty: { sort: "desc", nulls: "last" } }, { wordId: "asc" }]
            : { dueDate: "asc" },
          take: reviewLimit, include: { word: { include: AI_CARD_SELECT } },
        }),
    opts.statsOnly ? prisma.userWordProgress.count({ where: reviewWhere }) : Promise.resolve(0),
    opts.statsOnly || leech ? Promise.resolve(0) : prisma.userWordProgress.count({ where: { userId, scope, status: "learning", dueDate: { lte: toDate(today)! } } }),
  ]);
  // 复习队列按当前 FSRS 保持率 R(t) 从低到高排序（最接近遗忘的词优先抢救）
  const rOf = (row: (typeof dueReviewsRaw)[number]) => retrievability(toProgressState(row), {}, today) ?? 0;
  let reviewsRaw = leech ? dueReviewsRaw : [...dueReviewsRaw].sort((a, b) => rOf(a) - rOf(b));
  // 自由巩固模式（?mode=review&free=1）：今日到期词清零后，按当前保持率 R(t) 从低到高捞取未到期在学词，随时想背多少就背多少
  if (!opts.statsOnly && opts.mode === "review" && opts.free && reviewsRaw.length === 0) {
    const freeCandidates = await prisma.userWordProgress.findMany({
      where: { userId, scope, status: "learning", wordId: { notIn: skipReviewToday } },
      orderBy: { dueDate: "asc" },
      take: Math.max((settings.reviewGroupSize || 20) * 3, 60),
      include: { word: { include: AI_CARD_SELECT } },
    });
    reviewsRaw = freeCandidates
      .sort((a, b) => rOf(a) - rOf(b))
      .slice(0, settings.reviewGroupSize || 20);
  }
  const reviewCount = opts.statsOnly ? Math.min(reviewLimit, reviewCountRaw) : reviewsRaw.length;
  const reviewDeferred = opts.statsOnly ? 0 : Math.max(0, reviewTotalRaw - reviewCount);

  // 新词：当前词库中无 progress 的词（或 status=new，如重新记后），按 sort_order / 随机，补足配额
  let newsRaw: Array<{ wordId: string; word: DictPart & WordAiRelations<AiCardRow> & { spelling: string; display: string | null } }> = [];
  let newRemaining = 0;
  let newCount = 0;
  const learnGroup = settings.learnGroupSize || 10;
  let groupGoal = leech ? Math.min(reviewGroup, reviewsRaw.length) : learnGroup;
  if (activeBookIds.length && memberWhere) {
    newRemaining = remainRows.length;
    const effectiveLearnGoal = smartGroupGoal(newRemaining, learnGroup);
    // 流式词池多拉 20 个跨组新鲜词作为缓冲，避免标熟或背到后半段时词池见底、只剩一两个词打转
    const need = Math.max(effectiveLearnGoal + 20, opts.poolSize ?? 0);
    let pickedIds: string[];
    if (opts.statsOnly) {
      // 首页 Learn 直接显示整个在学词库剩余未背的词数
      newCount = newRemaining;
      pickedIds = [];
    } else if (activeBookIds.length > 1) {
      // 多本在学词库（如「我的生词」+「四级词汇」）：按词库轮询平分推送，保证每本词库均匀出现
      const bookTypes = await prisma.wordbook.findMany({ where: { id: { in: activeBookIds } }, select: { id: true, type: true } });
      const customBookSet = new Set(bookTypes.filter((b) => b.type !== "builtin").map((b) => b.id));
      const perBookLists = await Promise.all(
        activeBookIds.map(async (bid) => {
          const isCustom = customBookSet.has(bid);
          const rows = await prisma.wordbookWord.findMany({
            where: { wordbookId: bid, word: { progress: { none: { userId, scope, status: { in: ["learning", "mastered", "removed"] } } } } },
            ...(isCustom
              ? { orderBy: { sortOrder: "desc" as const }, take: need + doneToday.size + 30 }
              : settings.newOrder === "book"
                ? { orderBy: { sortOrder: "asc" as const }, take: need + doneToday.size + 30 }
                : {}),
            select: { wordId: true },
          });
          const ids = rows.map((r) => r.wordId).filter((id) => !doneToday.has(id));
          return isCustom ? ids : settings.newOrder === "random" ? shuffle(ids) : ids;
        }),
      );
      const pickedSet = new Set<string>();
      pickedIds = [];
      let round = 0;
      while (pickedIds.length < need) {
        let addedInRound = false;
        for (const list of perBookLists) {
          if (round < list.length) {
            const wid = list[round];
            if (!pickedSet.has(wid)) {
              pickedSet.add(wid);
              pickedIds.push(wid);
              if (pickedIds.length >= need) break;
            }
            addedInRound = true;
          }
        }
        if (!addedInRound) break;
        round++;
      }
    } else if (settings.newOrder === "random") {
      const singleBook = await prisma.wordbook.findUnique({ where: { id: activeBookIds[0] }, select: { type: true } });
      if (singleBook && singleBook.type !== "builtin") {
        const rows = await prisma.wordbookWord.findMany({ where: memberWhere, distinct: ["wordId"], orderBy: { sortOrder: "desc" }, take: need + doneToday.size + 50, select: { wordId: true } });
        pickedIds = rows.map((i) => i.wordId).filter((id) => !doneToday.has(id)).slice(0, need);
      } else {
        pickedIds = shuffle(remainRows.map((i) => i.wordId).filter((id) => !doneToday.has(id))).slice(0, need);
      }
    } else {
      const singleBook = await prisma.wordbook.findUnique({ where: { id: activeBookIds[0] }, select: { type: true } });
      const rows = await prisma.wordbookWord.findMany({ where: memberWhere, distinct: ["wordId"], orderBy: { sortOrder: singleBook && singleBook.type !== "builtin" ? "desc" : "asc" }, take: need + doneToday.size + 50, select: { wordId: true } });
      pickedIds = rows.map((r) => r.wordId).filter((id) => !doneToday.has(id)).slice(0, need);
    }
    if (!opts.statsOnly) {
      const picked = pickedIds.length
        ? await prisma.wordbookWord.findMany({ where: { wordbookId: { in: activeBookIds }, wordId: { in: pickedIds } }, distinct: ["wordId"], include: { word: { include: AI_CARD_SELECT } } })
        : [];
      const orderIndex = new Map(pickedIds.map((id, i) => [id, i]));
      newsRaw = picked.sort((a, b) => orderIndex.get(a.wordId)! - orderIndex.get(b.wordId)!);
      newCount = newRemaining;
      groupGoal = effectiveLearnGoal;
    }
  }

  const mode = opts.mode ?? "all";
  let effectivePoolSize = leech ? 0 : opts.groupSize ?? 0;
  if (!opts.statsOnly && !leech) {
    if (mode === "review") {
      groupGoal = opts.free ? Math.min(reviewCount, reviewGroup) : smartGroupGoal(reviewCount, reviewGroup);
      effectivePoolSize = groupGoal;
    } else if (mode === "learn") {
      groupGoal = smartGroupGoal(newRemaining, learnGroup);
      effectivePoolSize = groupGoal + 20;
    } else {
      groupGoal = smartGroupGoal(reviewCount + newRemaining, learnGroup);
      effectivePoolSize = groupGoal + 20;
    }
  }
  let items: QueueItem[] = [
    ...(mode === "learn" ? [] : reviewsRaw.map((r) => ({ wordId: r.wordId, spelling: r.word.spelling, display: r.word.display, kind: "review" as const, reps: r.reps, progress: toProgressState(r), ...cardOf(r.word, settings.aiProvider) }))),
    ...(mode === "review" ? [] : newsRaw.map((n) => ({ wordId: n.wordId, spelling: n.word.spelling, display: n.word.display, kind: "new" as const, ...cardOf(n.word, settings.aiProvider) }))),
  ];
  if (!opts.statsOnly && effectivePoolSize > 0) items = items.slice(0, Math.max(effectivePoolSize, opts.poolSize ?? 0));

  // 新词也可能已做过题内练习但尚未毕业，恢复其个人困难值。
  const newIds = items.filter((it) => it.kind === "new").map((it) => it.wordId);
  if (newIds.length) {
    const practiceProgress = await prisma.userWordProgress.findMany({ where: { userId, scope, wordId: { in: newIds } } });
    const byWord = new Map(practiceProgress.map((p) => [p.wordId, toProgressState(p)]));
    items = items.map((it) => it.kind === "new" ? { ...it, progress: byWord.get(it.wordId) ?? { ...NEW_PROGRESS } } : it);
  }

  if (!opts.statsOnly && items.length) {
    const rawMap = new Map<string, { translation?: string | null }>();
    for (const r of reviewsRaw) rawMap.set(r.wordId, { translation: r.word.translation });
    for (const n of newsRaw) rawMap.set(n.wordId, { translation: n.word.translation });
    await attachChoices(items, rawMap, bookId);
  }

  // 已在今天进入过队列但打了「模糊(今日)」的词也会再次出现：由客户端重排，这里不重复计算
  return {
    items,
    groupGoal,
    completedIds: leech ? [] : Array.from(doneToday),
    // 完整的当日可复习 ID 用于恢复旧组时剔除过期词、保留尚未完成的练习。
    ...((mode === "review" || leech) && !opts.statsOnly ? { reviewIds: reviewsRaw.map((r) => r.wordId) } : {}),
    stats: { newCount, reviewCount, leechCount, doneToday: doneStudying.size, reviewDeferred, newRemaining, startedToday: startedToday.size },
    settings,
    hasBook: leech || !!bookId,
    // 打分时原样传回：离线补交时当前词库可能已经换了，打分要落在队列拉出来时的那本上
    bookId,
  };
}

/** 首页数字：累计已学 / 已掌握——按当前词库的进度作用域算（开了独立进度就只数那本自己的） */
export async function totals(userId: string) {
  const scope = await scopeOfBook(userId);
  const [learned, mastered] = await Promise.all([
    prisma.userWordProgress.count({ where: { userId, scope, status: { in: ["learning", "mastered"] } } }),
    prisma.userWordProgress.count({ where: { userId, scope, status: "mastered" } }),
  ]);
  return { learned, mastered };
}

/** ---------- 跑步模式（需求 3.2.6） ---------- */

/** 一轮取多少个词：用户在跑步页选（设置 runWords，默认 50）；150 词、三条例句带译文一轮一个多小时、音频 20 MB 上下，再多手机内存与首次准备时间都不合适 */
export const RUN_WORD_OPTIONS = [30, 50, 100, 150] as const;
export const RUN_MAX_WORDS = 150;
export type RunWord = {
  /** 今日已学可能跨词库，打分沿用该词最近的学习作用域。 */
  studyScope?: string;
  wordId: string; spelling: string; display: string | null;
  /** 来源：今日队列里的复习 / 新词，或今天已在学习卡上完成的词 */
  kind: "review" | "new" | "done";
  phonetic: { us: string; uk: string } | null;
  /** 中文核心义：口径与单词列表行、列表小喇叭读的释义一致（wordCore），也就是登记过音频的那句 */
  def: string | null;
  /** 核心义的词性（n. / v. / adj. …，已归一；没有是空串），页面显示用，不进音频 */
  pos: string;
  /** 前 RUN_MAX_EXAMPLES 条例句（固定按 examples 原顺序取，不像详情页那样随机打乱），带中文译文；页面按设置再取前几条 */
  examples: Array<{ en: string; zh: string }>;
};
type AiRunRow = { phoneticUs: string | null; phoneticUk: string | null; core: string | null; corePos: string | null; examples: Prisma.JsonValue };

export type RunSource = "today" | "done" | "leech" | "mywords";

export async function buildRunList(userId: string, today: string, limit?: number, source: RunSource = "today") {
  const q = source === "today" ? await buildTodayQueue(userId, today) : null;
  const settings = q?.settings ?? await getSettings(userId);
  const max = Math.min(RUN_MAX_WORDS, limit ?? settings.runWords);
  const kinds = new Map<string, RunWord["kind"]>();
  const studyScopes = new Map<string, string>();
  let bookId: string | null = GLOBAL_SCOPE;
  const empty = { words: [] as RunWord[], total: 0, hasBook: false, bookId: null, source };
  if (q) {
    if (!q.hasBook) return empty;
    bookId = q.bookId;
    const scope = await scopeOfBook(userId, bookId);
    const todayLogs = await prisma.studyLog.findMany({ where: { userId, scope, studyDate: toDate(today)!, source: "study" }, orderBy: { studiedAt: "asc" }, select: { wordId: true, result: true } });
    for (const it of q.items) kinds.set(it.wordId, it.kind);
    for (const id of doneTodayIds(todayLogs)) if (!kinds.has(id)) kinds.set(id, "done");
  } else if (source === "done") {
    const logs = await prisma.studyLog.findMany({
      where: { userId, studyDate: toDate(today)!, source: "study", result: { in: ["know", "fuzzy", "master"] } },
      orderBy: [{ studiedAt: "desc" }, { id: "desc" }],
      select: { wordId: true, scope: true },
      distinct: ["wordId"],
    });
    if (logs.length) bookId = logs.every(l => l.scope === logs[0].scope) ? logs[0].scope : null;
    for (const log of logs) {
      kinds.set(log.wordId, "done");
      studyScopes.set(log.wordId, log.scope);
    }
  } else if (source === "leech") {
    const candidates = await prisma.userWordProgress.findMany({
      where: {
        userId,
        scope: GLOBAL_SCOPE,
        status: "learning",
        OR: [
          { lapses: { gte: 2 }, OR: [{ stability: null }, { stability: { lt: 15 } }] },
          { difficulty: { gte: 7 } },
        ],
      },
      orderBy: [{ lapses: "desc" }, { difficulty: { sort: "desc", nulls: "last" } }, { wordId: "asc" }],
      select: { wordId: true, lapses: true, difficulty: true, reps: true, stability: true },
    });
    const fallback: string[] = [];
    for (const p of candidates) {
      if (isLeechWord(p.difficulty, p.reps, p.lapses, p.stability)) kinds.set(p.wordId, "review");
      else fallback.push(p.wordId);
    }
    if (kinds.size < max) for (const id of fallback) kinds.set(id, "review");
  } else {
    // 与 /api/my-words 一致，汇总所有非内置词库，最早创建的作为主词库。
    const books = await prisma.wordbook.findMany({
      where: { ownerId: userId, type: { not: "builtin" } }, orderBy: { createdAt: "asc" }, select: { id: true },
    });
    if (!books.length) return empty;
    bookId = books[0].id;
    const entries = await prisma.wordbookWord.findMany({
      where: { wordbookId: { in: books.map(b => b.id) }, word: { progress: { none: { userId, scope: GLOBAL_SCOPE, status: "removed" } } } },
      orderBy: [{ sortOrder: "desc" }, { wordId: "asc" }],
      select: { wordId: true },
    });
    for (const entry of entries) kinds.set(entry.wordId, "new");
  }
  const picked = Array.from(kinds.keys()).slice(0, max);
  if (!picked.length) return { ...empty, hasBook: true, bookId };
  const rows = await prisma.word.findMany({ where: { id: { in: picked } }, include: AI_RUN_SELECT });
  const byId = new Map(rows.map((w) => [w.id, w]));
  const words: RunWord[] = [];
  for (const id of picked) {
    const w = byId.get(id);
    if (!w) continue;
    const p = pickAi<AiRunRow>(w, settings.aiProvider);
    const v = wordView(w, p?.row, p?.provider ?? null);
    const core = wordCore(w, p?.row);
    words.push({ wordId: w.id, studyScope: studyScopes.get(id), spelling: w.spelling, display: w.display, kind: kinds.get(id)!, phonetic: v.phonetic, def: core.def, pos: core.pos, examples: v.examples.slice(0, RUN_MAX_EXAMPLES).map((e) => ({ en: e.en, zh: e.zh })) });
  }
  return { words, total: kinds.size, hasBook: true, bookId, source };
}

function isLeechWord(difficulty: number | null, reps: number, lapses: number, stability?: number | null) {
  return (difficulty != null && Number(difficulty.toFixed(1)) >= 7.5 && reps >= 1) || (lapses >= 2 && (stability ?? 0) < 15);
}

/** ---------- 词库进度 / 单词列表（3.3.1 / 3.3.5） ---------- */

/**
 * 一次算出多本词库的已学 / 已掌握数：原来每本发两个 count，词库多了就是 2N 条并发查询（审计 F018）。
 */
/** 一本词库的进度：learned = 学习中 + 已掌握；removed 是移出学习的词，词库列表按四色状态分列数量时要用（其余 = 未开始） */
export type BookProgress = { learned: number; mastered: number; removed: number };

export async function wordbookProgressMany(userId: string, wordbookIds: string[]): Promise<Map<string, BookProgress>> {
  const out = new Map(wordbookIds.map((id) => [id, { learned: 0, mastered: 0, removed: 0 }]));
  if (!wordbookIds.length) return out;
  // 代价随「要算几本」增长：线上实测一本约 6 ms、22 本 17–25 ms（规划器顺序扫 wordbook_word，
  // 改写成小表驱动的嵌套循环实测并不更快，索引查找同样要读那 21 MB）。所以首页只问当前那一本，
  // 不要为了拿一本的进度把全部词库都算一遍（性能优化 P1-6）。
  // 每本按自己的进度作用域数：开了独立进度的只数 scope = 词库 id 的行，其余数全局（scope = ''）的行
  const rows = await prisma.$queryRaw<Array<{ wordbook_id: string; status: string; n: bigint }>>`
    SELECT ww.wordbook_id, p.status::text AS status, count(*) AS n
    FROM wordbook_word ww
    LEFT JOIN user_wordbook_setting s ON s.user_id = ${userId} AND s.wordbook_id = ww.wordbook_id
    JOIN user_word_progress p ON p.user_id = ${userId} AND p.word_id = ww.word_id
      AND p.scope = CASE WHEN s.own_progress THEN ww.wordbook_id ELSE '' END
    WHERE p.status IN ('learning', 'mastered', 'removed') AND ww.wordbook_id IN (${Prisma.join(wordbookIds)})
    GROUP BY 1, 2`;
  for (const r of rows) {
    const cur = out.get(r.wordbook_id);
    if (!cur) continue;
    if (r.status === "removed") { cur.removed += Number(r.n); continue; }
    cur.learned += Number(r.n);
    if (r.status === "mastered") cur.mastered += Number(r.n);
  }
  return out;
}

export async function wordbookProgress(userId: string, wordbookId: string): Promise<BookProgress> {
  return (await wordbookProgressMany(userId, [wordbookId])).get(wordbookId)!;
}

/** 单词列表一行：pos 是主释义的词性（没有就是空串），def 不再内嵌词性 */
export type ListRow = { id: string; spelling: string; display: string | null; phonetic: string; pos: string; def: string; status: WordStatus; pie: number; due: string | null; difficulty: number | null; lapses: number; isLeech: boolean };

/** 列表查询与书签定位共用的 SQL 片段：状态表达式、按厂商取的主释义、筛选条件、排序 */
function listQuery(userId: string, wordbookId: string, scope: Scope, pref: AiPreference, q: { status?: string; search?: string; sort?: string }) {
  // 四色状态：与 lib/status.ts 的 deriveStatus 一一对应，不看是不是当前词库
  const statusExpr = Prisma.sql`CASE
    WHEN p.status = 'mastered' THEN 'mastered'
    WHEN p.status = 'learning' THEN 'learning'
    WHEN p.status = 'removed' THEN 'none'
    ELSE 'new' END`;
  // 主释义取哪家：与 pickAi 一致——「自动」是挑第一家有行的（DeepSeek 优先），
  // 挑中的那家 core 为空也不再看另一家，只退回词典释义
  const col = (name: string) =>
    pref === "deepseek" ? Prisma.raw(`d.${name}`)
      : pref === "openai" ? Prisma.raw(`o.${name}`)
        : Prisma.raw(`CASE WHEN d.word_id IS NOT NULL THEN d.${name} ELSE o.${name} END`);
  const coreExpr = col("core");
  const aiJoin = Prisma.sql`
    LEFT JOIN word_ai_deepseek d ON d.word_id = ww.word_id
    LEFT JOIN word_ai_openai o ON o.word_id = ww.word_id`;
  const bookJoin = Prisma.sql`
    FROM wordbook_word ww
    JOIN word w ON w.id = ww.word_id
    LEFT JOIN user_word_progress p ON p.word_id = ww.word_id AND p.user_id = ${userId} AND p.scope = ${scope}`;

  // 搜索：拼写与显示词头按前缀，释义按包含。LIKE 的通配符用 ! 转义，避免 % _ 被当成模式
  const kw = q.search?.trim().toLowerCase();
  const esc = kw ? kw.replace(/[!%_]/g, (c) => `!${c}`) : "";
  const like = `%${esc}%`;
  /**
   * 核心义的匹配单独放进一个物化 CTE（性能优化 P1-4）：原来写成 `LEFT JOIN 两张 AI 表 … OR core ILIKE`，
   * 规划器会把整张 word_ai_deepseek（线上 8968 行 / 49 MB）拉进内存哈希，一次搜索 90–105 ms、读盘 14 MB，
   * 而且分页与总数两条查询各来一遍。物化之后这一步走 core 上的 trigram 索引，主查询只判断 word_id 在不在这个小集合里。
   * 命中哪家与 pickAi 一致：指定厂商只看那一家；auto 是「DeepSeek 优先，没有 DeepSeek 行才看 OpenAI」。
   */
  const aiHit = pref === "deepseek"
    ? Prisma.sql`SELECT word_id FROM word_ai_deepseek WHERE core ILIKE ${like} ESCAPE '!'`
    : pref === "openai"
      ? Prisma.sql`SELECT word_id FROM word_ai_openai WHERE core ILIKE ${like} ESCAPE '!'`
      : Prisma.sql`SELECT word_id FROM word_ai_deepseek WHERE core ILIKE ${like} ESCAPE '!'
          UNION
          SELECT o.word_id FROM word_ai_openai o WHERE o.core ILIKE ${like} ESCAPE '!'
            AND NOT EXISTS (SELECT 1 FROM word_ai_deepseek d2 WHERE d2.word_id = o.word_id)`;
  // 有搜索词时放在语句最前面；没有搜索就是空片段
  const cte = kw ? Prisma.sql`WITH ai_hit AS MATERIALIZED (${aiHit}) ` : Prisma.empty;
  const searchCond = kw
    ? Prisma.sql` AND (w.spelling LIKE ${`${esc}%`} ESCAPE '!' OR lower(w.display) LIKE ${`${esc}%`} ESCAPE '!'
        OR w.translation ILIKE ${like} ESCAPE '!' OR ww.word_id IN (SELECT word_id FROM ai_hit))`
    : Prisma.empty;
  const hasStatus = !!q.status && q.status !== "all";
  const statusCond = !hasStatus
    ? Prisma.empty
    : q.status === "leech"
      ? Prisma.sql` AND ((COALESCE(p.difficulty, 0) >= 7.5 AND COALESCE(p.reps, 0) >= 1) OR (COALESCE(p.lapses, 0) >= 2 AND COALESCE(p.stability, 0) < 15))`
      : Prisma.sql` AND (${statusExpr}) = ${q.status}`;
  const where = Prisma.sql` WHERE ww.wordbook_id = ${wordbookId}${statusCond}${searchCond}`;

  // 排序：字母 / 词频 / 下次复习都补上 spelling 兜底，翻页时同一批词不会因为并列而漂移
  // 随机排序（需求 3.3）：种子编码在 sort 里（random:<种子>），同一种子顺序固定——
  // 分页、书签定位（wordIndexIn 用的是同一段 orderBy）都要求顺序可复现，
  // 直接用 random() 每次结果都变，翻页会重复漏词。
  // 用 hashtext 而不是 md5：它产出 int4，整数排序比 32 字符的字符串排序快一倍，
  // 实测 9654 词的词库翻到第 100 页 6.7ms，比按字母排序（13.3ms）还快。
  // 倒序：排序值带 -desc 后缀（order-desc / alpha-desc / freq-desc / due-desc / difficulty-desc）。
  // 词频与下次复习时间两种倒序里，没有词频、没有到期日的词仍然排在最后（NULLS LAST 不跟着翻），
  // 否则「低频优先」第一屏全是词典没给词频的词。随机没有倒序，重选一次随机就是重新洗牌。
  const randomSeed = q.sort?.startsWith("random:") ? q.sort.slice(7) : null;
  const desc = !!q.sort?.endsWith("-desc");
  const key = desc ? q.sort!.slice(0, -5) : q.sort;
  const dir = Prisma.raw(desc ? "DESC" : "ASC");
  const orderBy = key === "alpha" ? Prisma.sql`w.spelling ${dir}`
    : key === "difficulty" ? Prisma.sql`p.difficulty ${dir} NULLS LAST, COALESCE(p.lapses, 0) ${dir}, w.spelling ASC`
      : key === "due" ? Prisma.sql`(CASE WHEN (${statusExpr}) = 'learning' THEN p.due_date END) ${dir} NULLS LAST, w.spelling ${dir}`
        : key === "freq" ? Prisma.sql`COALESCE(w.frq, w.bnc) ${dir} NULLS LAST, w.spelling ${dir}`
          : randomSeed ? Prisma.sql`hashtext(w.id || ${randomSeed}) ASC, w.id ASC`
            : Prisma.sql`ww.sort_order ${dir}, w.spelling ${dir}`;
  return { statusExpr, col, coreExpr, aiJoin, bookJoin, cte, where, orderBy, hasStatus, kw };
}

/**
 * 单词列表（3.3.5）：筛选、搜索、排序、分页与状态计数全部下推到数据库（审计 F017）。
 * 原来把整本词库读进内存再过滤排序，近万词的内置词库每翻一页、每切一次筛选都要重来一遍。
 */
export async function listWordbookWords(userId: string, wordbookId: string, q: { status?: string; search?: string; sort?: string; cursor?: number; limit?: number }) {
  const [currentId, settings, scope] = await Promise.all([getCurrentWordbookId(userId), getSettings(userId), scopeOfBook(userId, wordbookId)]);
  const isCurrent = currentId === wordbookId;
  const limit = Math.min(1000, q.limit ?? 100);
  const cursor = Math.max(0, q.cursor ?? 0);
  const master = await getConfigInt("study.master_interval");
  const { statusExpr, col, coreExpr, aiJoin, bookJoin, cte, where, orderBy, hasStatus, kw } = listQuery(userId, wordbookId, scope, settings.aiProvider, q);

  type PageRow = { id: string; spelling: string; display: string | null; phonetic: string | null; translation: string | null; core: string | null; core_pos: string | null; status: WordStatus; interval: number | null; stability: number | null; due_date: Date | null; difficulty: number | null; reps: number | null; lapses: number | null };
  const [rows, countRows, leechRows] = await Promise.all([
    prisma.$queryRaw<PageRow[]>`
      ${cte}SELECT ww.word_id AS id, w.spelling, w.display,
             COALESCE(w.phonetic, ${col(settings.accent === "uk" ? "phonetic_uk" : "phonetic_us")}, ${col(settings.accent === "uk" ? "phonetic_us" : "phonetic_uk")}) AS phonetic,
             w.translation, ${coreExpr} AS core, ${col("core_pos")} AS core_pos,
             (${statusExpr}) AS status, p.interval, p.stability, p.due_date, p.difficulty, p.reps, p.lapses
      ${bookJoin}${aiJoin}${where}
      ORDER BY ${orderBy} LIMIT ${limit} OFFSET ${cursor}`,
    // 状态计数按整本词库算，不受搜索与筛选影响（审计 F022）
    prisma.$queryRaw<Array<{ status: WordStatus; n: bigint }>>`
      SELECT (${statusExpr}) AS status, count(*)::bigint AS n
      FROM wordbook_word ww LEFT JOIN user_word_progress p ON p.word_id = ww.word_id AND p.user_id = ${userId} AND p.scope = ${scope}
      WHERE ww.wordbook_id = ${wordbookId} GROUP BY 1`,
    prisma.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*)::bigint AS n
      FROM wordbook_word ww JOIN user_word_progress p ON p.word_id = ww.word_id AND p.user_id = ${userId} AND p.scope = ${scope}
      WHERE ww.wordbook_id = ${wordbookId} AND ((COALESCE(p.difficulty, 0) >= 7.5 AND COALESCE(p.reps, 0) >= 1) OR (COALESCE(p.lapses, 0) >= 2 AND COALESCE(p.stability, 0) < 15))`,
  ]);

  const counts: Record<string, number> = { all: 0, new: 0, learning: 0, mastered: 0, none: 0, leech: Number(leechRows[0]?.n ?? 0) };
  for (const c of countRows) { counts[c.status] = Number(c.n); counts.all += Number(c.n); }
  const total = !hasStatus && !kw ? counts.all
    : rows.length < limit ? cursor + rows.length
      : Number((await prisma.$queryRaw<Array<{ n: bigint }>>`${cte}SELECT count(*)::bigint AS n ${bookJoin}${where}`)[0]?.n ?? 0);
  const out: ListRow[] = rows.map((r) => {
    const core = wordCore({ translation: r.translation }, { core: r.core, corePos: r.core_pos });
    const diff = r.difficulty != null ? Number(r.difficulty.toFixed(1)) : null;
    const lapses = r.lapses ?? 0;
    const reps = r.reps ?? 0;
    const isLeech = isLeechWord(diff, reps, lapses, r.stability);
    return {
      id: r.id, spelling: r.spelling, display: r.display, phonetic: r.phonetic ?? "", pos: core.pos, def: core.def ?? "暂无释义", status: r.status,
      pie: pieProgress(r.status, r.stability ?? r.interval ?? 0, master),
      due: r.status === "learning" ? fromDate(r.due_date) : null,
      difficulty: diff,
      lapses,
      isLeech,
    };
  });
  return { rows: out, total, counts, nextCursor: cursor + limit < total ? cursor + limit : null, isCurrent, ownProgress: scope !== GLOBAL_SCOPE };
}

/**
 * 某个词在「给定筛选 + 排序」下排第几（0 开始）；不在结果里返回 null。
 * 书签用它算出要从第几行开始加载，与列表用的是同一套条件与排序，不会错位。
 */
export async function wordIndexIn(userId: string, wordbookId: string, wordId: string, q: { status?: string; search?: string; sort?: string }): Promise<number | null> {
  const [settings, scope] = await Promise.all([getSettings(userId), scopeOfBook(userId, wordbookId)]);
  const { bookJoin, cte, where, orderBy } = listQuery(userId, wordbookId, scope, settings.aiProvider, q);
  const rows = await prisma.$queryRaw<Array<{ idx: bigint }>>`
    ${cte}SELECT idx FROM (
      SELECT ww.word_id AS wid, row_number() OVER (ORDER BY ${orderBy}) - 1 AS idx
      ${bookJoin}${where}
    ) t WHERE wid = ${wordId}`;
  return rows.length ? Number(rows[0].idx) : null;
}

/** ---------- 词库书签（3.3.5） ---------- */

/** 书签记下的浏览条件：状态筛选、搜索词、排序、显示模式 */
export type BookmarkView = { filter: string; q: string; sort: string; mode: string };
export type Bookmark = BookmarkView & {
  wordId: string; spelling: string; display: string | null;
  /** 在书签条件下排第几（0 开始）；条件变了导致这个词不在结果里时为 null */
  index: number | null;
  updatedAt: string;
};

/** 读书签：一并算出它在自己记下的那套条件里排第几，前端据此决定从哪一行开始加载 */
export async function getBookmark(userId: string, wordbookId: string): Promise<Bookmark | null> {
  const b = await prisma.wordbookBookmark.findUnique({
    where: { userId_wordbookId: { userId, wordbookId } },
    include: { word: { select: { spelling: true, display: true } } },
  });
  if (!b) return null;
  const view = { filter: b.filter, q: b.q, sort: b.sort, mode: b.mode };
  const index = await wordIndexIn(userId, wordbookId, b.wordId, { status: b.filter, search: b.q, sort: b.sort });
  return { ...view, wordId: b.wordId, spelling: b.word.spelling, display: b.word.display, index, updatedAt: b.updatedAt.toISOString() };
}

/** 设书签：一本词库只有一个，新的覆盖旧的 */
export async function setBookmark(userId: string, wordbookId: string, wordId: string, view: BookmarkView): Promise<Bookmark> {
  const inBook = await prisma.wordbookWord.findUnique({ where: { wordbookId_wordId: { wordbookId, wordId } }, select: { wordId: true } });
  if (!inBook) throw new ApiError(404, "这个词不在该词库里");
  const data = { filter: view.filter, q: view.q, sort: view.sort, mode: view.mode };
  await prisma.wordbookBookmark.upsert({
    where: { userId_wordbookId: { userId, wordbookId } },
    create: { userId, wordbookId, wordId, ...data },
    update: { wordId, ...data },
  });
  return (await getBookmark(userId, wordbookId))!;
}

export async function clearBookmark(userId: string, wordbookId: string) {
  await prisma.wordbookBookmark.deleteMany({ where: { userId, wordbookId } });
}

/** ---------- 「我的词库」本数上限（需求 3.3.1） ---------- */

/** 自己有几本词库（导入 + 自建，内置的不算）、最多几本 */
export async function ownBookQuota(userId: string, db: Prisma.TransactionClient = prisma): Promise<BookQuota> {
  const [used, max] = await Promise.all([db.wordbook.count({ where: { ownerId: userId } }), getConfigInt("wordbook.max_per_user")]);
  return { used, max };
}

/** 满了抛 409；导入在建词条之前先查一次，免得白建一堆词条才发现建不了词库 */
export async function assertOwnBookRoom(userId: string, db: Prisma.TransactionClient = prisma) {
  const q = await ownBookQuota(userId, db);
  if (quotaFull(q)) throw new ApiError(409, quotaFullMessage(q.max), "wordbook_limit");
}

/**
 * 新建一本自己的词库（新建词库页、选择框里的「新建并加入」、导入共用），在事务里调：
 * 先按用户拿咨询锁再数本数——同一个用户并发的两次新建排队进来，不会都看到「还差一本」一起建成
 */
export async function createOwnWordbook(tx: Prisma.TransactionClient, userId: string, data: { name: string; type: "custom" | "import"; wordCount?: number }) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`wordbook-quota:${userId}`}))`;
  await assertOwnBookRoom(userId, tx);
  return tx.wordbook.create({ data: { ...data, ownerId: userId } });
}

/** ---------- 自建词库增删词（需求 3.3.1 / 3.3.4 / 3.3.5） ---------- */

/**
 * 把一批词追加到词库末尾（手动添加、「加入我的词库」、单词列表多选批量加入共用，需求 3.3.4）：
 * 已经在这本里的跳过（自动去重），其余按传入顺序排在最后；词数按实际插入条数累加——
 * skipDuplicates 让并发的两次加词不撞唯一键、word_count 不漂移（审计 F015）。
 * 返回新加的与本来就有的词 id；不在 word 表里的 id 两边都不算。调用方先确认词库是本人的自建词库
 */
export async function appendToWordbook(wordbookId: string, wordIds: string[]) {
  const ids = [...new Set(wordIds)];
  const [known, members] = await Promise.all([
    prisma.word.findMany({ where: { id: { in: ids } }, select: { id: true } }),
    prisma.wordbookWord.findMany({ where: { wordbookId, wordId: { in: ids } }, select: { wordId: true } }),
  ]);
  const exists = new Set(known.map((k) => k.id));
  const inBook = new Set(members.map((m) => m.wordId));
  const fresh = ids.filter((w) => exists.has(w) && !inBook.has(w));
  if (fresh.length) {
    const last = await prisma.wordbookWord.aggregate({ where: { wordbookId }, _max: { sortOrder: true } });
    const base = (last._max.sortOrder ?? -1) + 1;
    await prisma.$transaction(async (tx) => {
      const r = await tx.wordbookWord.createMany({ data: fresh.map((wordId, k) => ({ wordbookId, wordId, sortOrder: base + k })), skipDuplicates: true });
      if (r.count) await tx.wordbook.update({ where: { id: wordbookId }, data: { wordCount: { increment: r.count } } });
    });
  }
  return { added: fresh, existed: ids.filter((w) => inBook.has(w)) };
}

/**
 * 这批词里只在这本词库出现的（用户自己的其它词库与内置词库都不含）：删掉这本词库、或把词从这本里删掉时，
 * 这些词的个人记录跟着清掉；还在别的词库里的词记录保留，以免删一本词库连带清空内置词库的进度
 */
export async function wordsOnlyIn(userId: string, wordbookId: string, wordIds: string[]): Promise<string[]> {
  if (!wordIds.length) return [];
  const elsewhere = await prisma.wordbookWord.findMany({ where: { wordId: { in: wordIds }, wordbookId: { not: wordbookId }, wordbook: { OR: [{ type: "builtin" }, { ownerId: userId }] } }, select: { wordId: true } });
  const keep = new Set(elsewhere.map((e) => e.wordId));
  return wordIds.filter((w) => !keep.has(w));
}

/**
 * 从自建词库删掉一批词（需求 3.3.5）：去掉成员、词数按实际删掉的条数减；
 * 只在这本里的词清掉个人记录（进度、备注、学习记录，与删除整本词库同一条规则），
 * 这本的独立进度（scope = 词库 id）里这些词的进度与学习记录也删掉——作用域列没有外键，不删会留着孤儿行、
 * 到期复习还会把它们排进这本的队列；书签正指着其中一个词的话一并删掉。调用方先确认词库是本人的自建词库
 */
export async function removeFromWordbook(userId: string, wordbookId: string, wordIds: string[]) {
  const members = await prisma.wordbookWord.findMany({ where: { wordbookId, wordId: { in: wordIds } }, select: { wordId: true } });
  const ids = members.map((m) => m.wordId);
  if (!ids.length) return { removed: 0, clearedWords: 0 };
  const onlyHere = await wordsOnlyIn(userId, wordbookId, ids);
  const mine = { userId, OR: [{ wordId: { in: onlyHere } }, { scope: wordbookId, wordId: { in: ids } }] };
  return prisma.$transaction(async (tx) => {
    // 并发的两次删除都查到了同一批成员：按实际删掉的条数减词数，不会减过头（同审计 F015 的加词）
    const r = await tx.wordbookWord.deleteMany({ where: { wordbookId, wordId: { in: ids } } });
    if (r.count) await tx.wordbook.update({ where: { id: wordbookId }, data: { wordCount: { decrement: r.count } } });
    await tx.userWordProgress.deleteMany({ where: mine });
    await tx.userWordNote.deleteMany({ where: { userId, wordId: { in: onlyHere } } });
    await tx.studyLog.deleteMany({ where: mine });
    await tx.studyPractice.deleteMany({ where: mine });
    await tx.wordbookBookmark.deleteMany({ where: { wordbookId, wordId: { in: ids } } });
    return { removed: r.count, clearedWords: onlyHere.length };
  });
}

export const wordbookInclude = Prisma.validator<Prisma.WordbookDefaultArgs>()({ select: { id: true, name: true, type: true, wordCount: true, createdAt: true } });

export type SmartReviewTier = "due" | "today_new" | "consolidate";

export type SmartReviewPreviewD = {
  know: number | null;
  hard: number | null;
  easy: number | null;
  fuzzy: number | null;
};

export type SmartReviewFeedItem = {
  wordId: string;
  spelling: string;
  display: string;
  phonetic: unknown;
  def: string;
  exEn: string;
  exZh: string;
  kind: "review";
  difficulty: number;
  lapses: number;
  tier: SmartReviewTier;
  doneToday: boolean;
  previewD: SmartReviewPreviewD;
};

/**
 * 桌面任务栏三层 FSRS 智能复习出词引擎：
 * Tier 1: 今日到期急词（按 1-R(t) 遗忘风险 + 专属难度 D + 遗忘次数综合加权）
 * Tier 2: 到期清零后优先抽取当日新学/当日遗忘词（黄金巩固窗口，避开 10 分钟内刚背过的词）
 * Tier 3: 其余在学词按 0.65*(1-R(t)) + 0.25*(D/10) + 0.02*min(lapses,5) 综合加权轮播
 */
export async function buildSmartReviewFeed(userId: string, today: string, limit = 50, excludeIds?: readonly string[]): Promise<{
  freeReview: boolean;
  reviewCount: number;
  newCount: number;
  fastEasy: boolean;
  items: SmartReviewFeedItem[];
}> {
  const scope = GLOBAL_SCOPE;
  const todayDate = toDate(today)!;
  const excludeSet = new Set((excludeIds ?? []).filter(Boolean));
  const [settings, schedOpts, dueRows, todayLogs, learnStats] = await Promise.all([
    getSettings(userId),
    schedulerOptions(userId),
    prisma.userWordProgress.findMany({
      where: { userId, scope, status: "learning", dueDate: { lte: todayDate } },
      include: { word: { include: AI_CARD_SELECT } },
    }),
    prisma.studyLog.findMany({
      where: { userId, scope, studyDate: todayDate, result: { in: ["know", "fuzzy", "master"] } },
      select: { wordId: true, result: true, studiedAt: true },
      orderBy: { studiedAt: "asc" },
    }),
    buildTodayQueue(userId, today, { mode: "learn", statsOnly: true }),
  ]);

  const lastResultToday = new Map<string, string>();
  for (const l of todayLogs) lastResultToday.set(l.wordId, l.result);

  const newCount = learnStats.stats.newCount;
  const roundD = (v: number | null | undefined) =>
    v != null ? Number(Math.max(1, Math.min(10, v)).toFixed(1)) : null;

  const mapRow = (row: (typeof dueRows)[number], tier: SmartReviewTier): SmartReviewFeedItem => {
    const card = cardOf(row.word, settings.aiProvider);
    const meanings = card.preview?.meanings ?? [];
    const def = meanings
      .slice(0, 3)
      .map((m) => `${m.pos ? m.pos + " " : ""}${m.senses.slice(0, 2).map((s) => s.zh).join("；")}`)
      .filter(Boolean)
      .join("  ");
    const ex = card.preview?.examples?.[0];
    const pState = toProgressState(row);
    const curD = roundD(row.difficulty ?? 5) ?? 5;
    const lastR = lastResultToday.get(row.wordId);
    const doneToday = lastR === "know" || lastR === "master";
    const previewD: SmartReviewPreviewD = {
      know: doneToday ? curD : roundD(applyRating(pState, "know", today, schedOpts).progress.difficulty),
      hard: doneToday ? curD : roundD(applyRating(pState, "know", today, { ...schedOpts, hard: true }).progress.difficulty),
      easy: doneToday ? curD : roundD(applyRating(pState, "know", today, { ...schedOpts, easy: true }).progress.difficulty),
      fuzzy: roundD(applyRating(pState, "fuzzy", today, schedOpts).progress.difficulty),
    };
    return {
      wordId: row.wordId,
      spelling: row.word.spelling,
      display: row.word.display ?? row.word.spelling,
      phonetic: card.phonetic,
      def,
      exEn: ex?.en ?? "",
      exZh: ex?.zh ?? "",
      kind: "review",
      difficulty: curD,
      lapses: row.lapses,
      tier,
      doneToday,
      previewD,
    };
  };

  const scoreOf = (row: (typeof dueRows)[number], rWeight: number, dWeight: number) => {
    const r = retrievability(toProgressState(row), schedOpts, today) ?? 0;
    const dNorm = Math.max(1, Math.min(10, row.difficulty || 5)) / 10;
    const lBoost = Math.min(row.lapses, 5) * 0.02;
    return (1 - r) * rWeight + dNorm * dWeight + lBoost;
  };

  // Tier 1: 今日到期急词（优先排在词流最前面；若不足 limit，则无缝衔接 Tier 2 / Tier 3，彻底消灭分组断层）
  const dueFiltered = dueRows.filter((r) => !excludeSet.has(r.wordId));
  const tier1Rows = [...dueFiltered]
    .sort((a, b) => scoreOf(b, 0.75, 0.2) - scoreOf(a, 0.75, 0.2))
    .slice(0, limit);

  if (tier1Rows.length >= limit) {
    return {
      freeReview: false,
      reviewCount: dueRows.length,
      newCount,
      fastEasy: settings.fastEasy !== false,
      items: tier1Rows.map((r) => mapRow(r, "due")),
    };
  }

  // Tier 2 + Tier 3: 无缝补足至 limit（排除本轮已刷过的词，全部在学词刷完一轮后自动放开重新循环）
  const lastStudiedAt = new Map<string, number>();
  const lapsedToday = new Set<string>();
  for (const log of todayLogs) {
    const ts = log.studiedAt.getTime();
    const prev = lastStudiedAt.get(log.wordId) ?? 0;
    if (ts > prev) lastStudiedAt.set(log.wordId, ts);
    if (log.result === "fuzzy") lapsedToday.add(log.wordId);
  }
  const todayIds = [...lastStudiedAt.keys()];
  const cooldownCutoff = Date.now() - 10 * 60 * 1000;
  const needMore = Math.max(0, limit - tier1Rows.length);

  const [todayLearningRows, generalLearningRows] = await Promise.all([
    todayIds.length
      ? prisma.userWordProgress.findMany({
          where: { userId, scope, status: "learning", wordId: { in: todayIds } },
          include: { word: { include: AI_CARD_SELECT } },
        })
      : Promise.resolve([]),
    prisma.userWordProgress.findMany({
      where: {
        userId,
        scope,
        status: "learning",
        ...(excludeSet.size > 0 ? { wordId: { notIn: [...excludeSet] } } : {}),
      },
      orderBy: [{ dueDate: "asc" }, { difficulty: "desc" }],
      take: Math.max(needMore * 3, 150),
      include: { word: { include: AI_CARD_SELECT } },
    }),
  ]);

  // 若用户已把全部在学词刷完一轮，放开 excludeSet 自动无缝开启新一轮巩固
  const poolGeneral =
    generalLearningRows.length > 0 || excludeSet.size === 0
      ? generalLearningRows
      : await prisma.userWordProgress.findMany({
          where: { userId, scope, status: "learning" },
          orderBy: [{ difficulty: "desc" }, { lapses: "desc" }, { dueDate: "asc" }],
          take: Math.max(needMore * 3, 150),
          include: { word: { include: AI_CARD_SELECT } },
        });

  const pickedIds = new Set<string>(tier1Rows.map((r) => r.wordId));

  // Tier 2: 当日新学/忘词黄金巩固（避开 10 分钟内刚背过及 excludeSet，较早学的词优先）
  const tier2Cap = Math.min(15, Math.ceil(needMore * 0.4));
  const tier2Rows = todayLearningRows
    .filter((r) => !pickedIds.has(r.wordId) && !excludeSet.has(r.wordId) && (r.reps <= 2 || r.lapses > 0 || r.interval <= 1 || lapsedToday.has(r.wordId)))
    .sort((a, b) => {
      const aCool = (lastStudiedAt.get(a.wordId) ?? 0) >= cooldownCutoff ? 1 : 0;
      const bCool = (lastStudiedAt.get(b.wordId) ?? 0) >= cooldownCutoff ? 1 : 0;
      if (aCool !== bCool) return aCool - bCool;
      const aLap = lapsedToday.has(a.wordId) ? 1 : 0;
      const bLap = lapsedToday.has(b.wordId) ? 1 : 0;
      if (aLap !== bLap) return bLap - aLap;
      const bd = b.difficulty ?? 5;
      const ad = a.difficulty ?? 5;
      if (Math.abs(bd - ad) >= 0.4) return bd - ad;
      return (lastStudiedAt.get(a.wordId) ?? 0) - (lastStudiedAt.get(b.wordId) ?? 0);
    })
    .slice(0, tier2Cap);

  for (const r of tier2Rows) pickedIds.add(r.wordId);

  // Tier 3: 其余在学词按遗忘风险 + 专属难度 + 遗忘次数综合加权
  const tier3Rows = poolGeneral
    .filter((r) => !pickedIds.has(r.wordId))
    .sort((a, b) => {
      const aCool = (lastStudiedAt.get(a.wordId) ?? 0) >= cooldownCutoff ? 1 : 0;
      const bCool = (lastStudiedAt.get(b.wordId) ?? 0) >= cooldownCutoff ? 1 : 0;
      if (aCool !== bCool) return aCool - bCool;
      return scoreOf(b, 0.65, 0.25) - scoreOf(a, 0.65, 0.25);
    })
    .slice(0, Math.max(0, needMore - tier2Rows.length));

  const items: SmartReviewFeedItem[] = [
    ...tier1Rows.map((r) => mapRow(r, "due")),
    ...tier2Rows.map((r) => mapRow(r, "today_new")),
    ...tier3Rows.map((r) => mapRow(r, "consolidate")),
  ];

  return {
    freeReview: dueRows.length === 0 && items.length > 0,
    reviewCount: dueRows.length,
    newCount,
    fastEasy: settings.fastEasy !== false,
    items,
  };
}

/** 导出：词库、进度、备注、日志 */
export async function exportUserData(userId: string) {
  const [user, wordbooks, progress, notes, logs, feedback, bookmarks, bookSettings, settings, currentId, practice] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { email: true, createdAt: true } }),
    prisma.wordbook.findMany({ where: { ownerId: userId }, include: { words: { include: { word: { select: { spelling: true } } }, orderBy: { sortOrder: "asc" } } } }),
    prisma.userWordProgress.findMany({ where: { userId }, include: { word: { select: { spelling: true } } } }),
    prisma.userWordNote.findMany({ where: { userId }, include: { word: { select: { spelling: true } } } }),
    prisma.studyLog.findMany({ where: { userId }, include: { word: { select: { spelling: true } } }, orderBy: [{ studyDate: "asc" }, { studiedAt: "asc" }] }),
    prisma.wordFeedback.findMany({ where: { userId }, include: { word: { select: { spelling: true } } }, orderBy: { createdAt: "asc" } }),
    prisma.wordbookBookmark.findMany({ where: { userId }, include: { word: { select: { spelling: true } }, wordbook: { select: { name: true } } } }),
    prisma.userWordbookSetting.findMany({ where: { userId }, include: { wordbook: { select: { name: true } } } }),
    getSettings(userId),
    getCurrentWordbookId(userId),
    prisma.studyPractice.findMany({ where: { userId }, include: { word: { select: { spelling: true } } }, orderBy: { studyDate: "asc" } }),
  ]);
  const currentBook = currentId ? await prisma.wordbook.findUnique({ where: { id: currentId }, select: { name: true } }) : null;
  // 独立进度的行标上词库名（全局的为 null）；词库已删但行还在的极端情况写 id
  const scopeNames = new Map(bookSettings.map((s) => [s.wordbookId, s.wordbook.name]));
  const scopeName = (scope: string) => scope ? scopeNames.get(scope) ?? scope : null;
  return {
    // 导出的是生效后的设置（含默认值），不是库里那份可能残缺的原始 JSON；并补上当前学习词库与建库时间（审计 F170）
    exportedAt: new Date().toISOString(),
    user: { ...user, settings },
    currentWordbook: currentBook?.name ?? null,
    wordbooks: wordbooks.map((b) => ({ name: b.name, type: b.type, createdAt: b.createdAt, words: b.words.map((w) => w.word.spelling) })),
    progress: progress.map((p) => ({ word: p.word.spelling, wordbook: scopeName(p.scope), interval: p.interval, stability: p.stability, difficulty: p.difficulty, reps: p.reps, lapses: p.lapses, status: p.status, dueDate: fromDate(p.dueDate), lastReview: fromDate(p.lastReview) })),
    notes: notes.map((n) => ({ word: n.word.spelling, note: n.note, updatedAt: n.updatedAt })),
    studyLog: logs.map((l) => ({ word: l.word.spelling, wordbook: scopeName(l.scope), result: l.result, nextInterval: l.nextInterval, studyDate: fromDate(l.studyDate), studiedAt: l.studiedAt })),
    practice: practice.map((p) => ({ word: p.word.spelling, wordbook: scopeName(p.scope), result: p.result, difficultyDelta: p.difficultyDelta, studyDate: fromDate(p.studyDate) })),
    ownProgress: bookSettings.filter((s) => s.ownProgress).map((s) => s.wordbook.name),
    feedback: feedback.map((f) => ({ word: f.word.spelling, content: f.content, createdAt: f.createdAt })),
    bookmarks: bookmarks.map((b) => ({ wordbook: b.wordbook.name, word: b.word.spelling, filter: b.filter, q: b.q, sort: b.sort, mode: b.mode, updatedAt: b.updatedAt })),
  };
}
