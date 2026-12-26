"use client";
import { Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import WordDetail from "@/components/WordDetail";
import DifficultyBadge from "@/components/DifficultyBadge";
import SyncBadge from "@/components/SyncBadge";
import WordTokens, { PickCtx } from "@/components/WordTokens";
import WordPeek from "@/components/WordPeek";
import { SearchPanel } from "@/components/WordSearch";
import StudySummary, { type SavedSummary } from "@/components/StudySummary";
import CollectModal, { type CollectTarget } from "@/components/CollectModal";
import { IconSearch, IconSpeaker, IconTap } from "@/components/Icons";
import { useToast } from "@/components/Toast";
import { api, localToday } from "@/lib/client/api";
import { invalidateSwr } from "@/lib/client/swr-store";
import { invalidateStudyQueues, studyQueueUrl, takeStudyQueue } from "@/lib/client/prefetch";
import { flushPendingRates, isRetriableRateError, stashPendingRate, readPendingRates, removePendingRate } from "@/lib/client/pending-rates";
import { useMe } from "@/lib/client/useMe";
import { onWordChanged } from "@/lib/client/word-events";
import { useUser } from "@/components/UserContext";
import { navigateStudy } from "@/lib/client/offline";
import { playStudySound, type StudySound } from "@/lib/client/study-sounds";
import { setSpeechRate, preloadAudio, speakSequence, speakSentence, speakWord, stopSpeaking, voiceKeyOf } from "@/lib/client/speech";
import type { ChoiceOption, WordDetail as Detail, QueueItem } from "@/lib/study";
import { applyRating, NEW_PROGRESS, type ProgressState, type RateResult } from "@/lib/scheduler";
import { practiceDifficulty, correctPracticeDifficulty, INITIAL_DIFFICULTY, reviewTask } from "@/lib/study-practice";
import { reconcileReviewGroup } from "@/lib/study-group";
import "./study.css";

type TaskType = "choice" | "context" | "listen" | "bare" | "blind" | "spell";
type AnswerOutcome = "pass" | "fail" | "master";
type Item = {
  wordId: string;
  spelling: string;
  display?: string | null;
  kind: "review" | "new";
  reps?: number;
  progress?: ProgressState;
  preview?: QueueItem["preview"];
  practiceRated?: boolean;
  phonetic: { us: string; uk: string } | null;
  examples: string[];
  choices?: ChoiceOption[];
  /** 组内进度：新词 0→1→2→3→4(或 5 若开启新词追加默写)，复习词 0→1(过关) */
  stage: number;
  /** 本次复习是否已记过一次遗忘 */
  lapsed?: boolean;
  /** 流式调度字段：是否已进入活跃学习窗口、下次可出场步数、是否已毕业/标熟 */
  active: boolean;
  dueAt: number;
  graduated: boolean;
  mastered: boolean;
};
type TodayResp = {
  items: Array<Omit<Item, "stage" | "active" | "dueAt" | "graduated" | "mastered">>;
  groupGoal?: number;
  reviewIds?: string[];
  completedIds?: string[];
  settings?: { reviewGroupSize: number };
  stats: { newCount: number; reviewCount: number };
  hasBook: boolean;
  bookId: string | null;
};

const ACTIVE_WINDOW = 5;

function invalidateProgress(userId?: string) {
  invalidateSwr("home:today", userId);
  invalidateSwr("stats:", userId);
  invalidateStudyQueues();
}

const sessionKeyOf = (mode: string, extra: boolean, userId?: string) => `voca_active_group_${mode}_${extra ? "extra" : "std"}_${userId || "anonymous"}`;
type Availability = Pick<TodayResp, "stats" | "reviewIds" | "completedIds">;

function isEditingTarget(target: EventTarget | null) {
  return target instanceof Element && !!target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"]');
}
function useHintShortcut(enabled: boolean, toggle: () => void) {
  const action = useRef(toggle); action.current = toggle;
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat || e.isComposing || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey || e.key !== "Tab") return;
      if (isEditingTarget(e.target) || document.querySelector(".modal-backdrop.open")) return;
      e.preventDefault(); action.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [enabled]);
}
function HintButton({ shown, onToggle }: { shown: boolean; onToggle: () => void }) {
  return <button type="button" className="bubei-bulb-wrap" aria-pressed={shown} aria-keyshortcuts="Tab" title={`${shown ? "收起提示" : "提示一下"}（Tab）`} onClick={(e) => { e.stopPropagation(); onToggle(); }}><span className="bubei-bulb"><IconTap /></span><span>{shown ? "收起提示" : "提示一下"}</span></button>;
}

/** 递增检索间隔（Expanding Retrieval）：越熟隔越远，答错趁热 2~3 步后立刻补考 */
function nextGap(nextStage: number, step: number, failed: boolean): number {
  if (failed) return 2 + (step % 2);        // 2~3 步
  if (nextStage === 1) return 3 + (step % 2); // 3~4 步
  if (nextStage === 2) return 5 + (step % 3); // 5~7 步
  return 8 + (step % 3);                      // 8~10 步
}

/** 流式动态挑词：优先到期活跃词 → 活跃词未到期则从跨组词池引入新鲜词 → 兜底最近到期词 */
function pickNextWord(pool: Item[], step: number, lastWordId: string | null): { nextPool: Item[]; nextId: string | null } {
  const remaining = pool.filter((x) => !x.graduated && !x.mastered);
  if (!remaining.length) return { nextPool: pool, nextId: null };

  const active = remaining.filter((x) => x.active);
  const unseen = remaining.filter((x) => !x.active);

  // 1. 到期的活跃词（尽量不连续出同一个词）
  const due = active.filter((x) => x.dueAt <= step).sort((a, b) => a.dueAt - b.dueAt);
  const dueNotLast = due.find((x) => x.wordId !== lastWordId);
  if (dueNotLast) return { nextPool: pool, nextId: dueNotLast.wordId };

  // 2. 活跃词还没到回顾间隔 → 引入一个跨组新鲜词，拉大间隔、保持新鲜感
  if (unseen.length > 0 && active.length < ACTIVE_WINDOW) {
    const fresh = unseen[0];
    const nextPool = pool.map((x) => (x.wordId === fresh.wordId ? { ...x, active: true } : x));
    return { nextPool, nextId: fresh.wordId };
  }

  // 3. 活跃窗口已满或无更多新词 → 挑距离到期最近且非上一词的活跃词
  const sortedActive = [...active].sort((a, b) => a.dueAt - b.dueAt);
  const pick = sortedActive.find((x) => x.wordId !== lastWordId) ?? sortedActive[0] ?? due[0];
  if (pick) return { nextPool: pool, nextId: pick.wordId };

  // 4. 只剩 unseen
  const fresh = unseen[0];
  const nextPool = pool.map((x) => (x.wordId === fresh.wordId ? { ...x, active: true } : x));
  return { nextPool, nextId: fresh.wordId };
}

/** 按 FSRS 记忆稳定性 S 开放复习题型，新词与遗忘词保留 4 轮辅助学习：
 * - 复习词：S < 4 天看词例句回忆 → 4 ≤ S < 15 天盲听 → S ≥ 15 天听音默写
 * - 新词 / 复习遗忘词：0=看词选义 → 1=例句回忆 → 2=听音辨义 → 3=纯看词回忆
 */
function taskOf(item: Item, leech = false): TaskType {
  if (item.kind === "review" && item.lapsed) {
    // 忘词 2 阶渐进回炉：stage 2（第 1 阶）给例句语境破冰，stage 3（第 2 阶终验）纯看词无提示独立验收
    return item.stage <= 2 ? "context" : "bare";
  }
  if (leech) return (item.progress?.stability ?? 0) >= 15 ? "spell" : "blind";
  const hasChoices = (item.choices?.length ?? 0) === 4;
  if (item.kind === "review" && !item.lapsed) {
    const base = reviewTask(item.progress?.stability);
    if ((item.progress?.lapses ?? 0) >= 2 && base !== "spell") return "context";
    return base;
  }
  if (item.stage === 0) return hasChoices ? "choice" : "context";
  if (item.stage === 1) return "context";
  if (item.stage === 2) return hasChoices ? "listen" : "bare";
  return "bare";
}

/** 流式词池无需固定插队函数 */

function StudySession({ onRestart }: { onRestart?: () => void }) {
  const params = useSearchParams();
  const extra = params.get("extra") === "1";
  const free = params.get("free") === "1";
  const modeParam = params.get("mode");
  const mode = modeParam === "learn" || modeParam === "review" || modeParam === "leech" ? modeParam : "all";
  const userId = useUser()?.id;
  const sk = sessionKeyOf(free ? "free_" + mode : mode, extra, userId);
  return <Study key={sk} {...{ sk, userId, mode, extra, free, onRestart }} />;
}

function Study({ sk, userId, mode, extra, free, onRestart }: {
  sk: string;
  userId?: string;
  mode: "all" | "learn" | "review" | "leech";
  extra: boolean;
  free: boolean;
  onRestart?: () => void;
}) {
  const router = useRouter();
  const { settings, loading: meLoading } = useMe();
  useEffect(() => { setSpeechRate(settings.studySpeed ?? 1.15); }, [settings.studySpeed]);
  const sound = useCallback((cue: StudySound) => {
    if (settings.studySounds !== false) playStudySound(cue);
  }, [settings.studySounds]);
  const CARRY_KEY = `voca_carry_stages_${userId || "anonymous"}`;
  const { toast } = useToast();
  const [pool, setPool] = useState<Item[]>([]);
  const [curId, setCurId] = useState<string | null>(null);
  const [step, setStep] = useState(0);
  const [done, setDone] = useState(0);
  const [total, setTotal] = useState(0);
  const [screen, setScreen] = useState<"front" | "answer">("front");
  const [answerHard, setAnswerHard] = useState(false);
  const [answerEasy, setAnswerEasy] = useState(false);
  const [answerOutcome, setAnswerOutcome] = useState<AnswerOutcome>("pass");
  const [searchOpen, setSearchOpen] = useState(false);
  const [quickSpellOpen, setQuickSpellOpen] = useState(false);
  const [quickSpellSeq, setQuickSpellSeq] = useState(0);
  const [summaryData, setSummaryData] = useState<SavedSummary | null>(null);
  const [gestureHint, setGestureHint] = useState<{ dir: "down" | "right"; progress: number; ready: boolean } | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const studyRootRef = useRef<HTMLDivElement>(null);
  const gestureRef = useRef<{ x: number; y: number; scrollTop: number; blockRight: boolean; lock: "down" | "right" | null; ready: boolean } | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "empty" | "nobook" | "error">("loading");
  const [detailErr, setDetailErr] = useState("");
  const [checked, setChecked] = useState(false);
  const [frontDetail, setFrontDetail] = useState<Detail | null>(null);
  const [exFromTop, setExFromTop] = useState<number | null>(null);
  const [autoPlayingEx, setAutoPlayingEx] = useState(false);
  const frontExRef = useRef<HTMLDivElement | null>(null);
  const alive = useRef(true);
  const busy = false;
  const cache = useRef(new Map<string, Detail>());
  const inFlightDetails = useRef(new Map<string, Promise<Detail>>());
  const progressCache = useRef(new Map<string, ProgressState>());
  const rateVersions = useRef(new Map<string, number>());
  const rateChain = useRef<Promise<unknown>>(Promise.resolve());
  const availabilityRef = useRef<Availability | null>(null);
  const practiceAttempt = useRef<{ key: string; clientTs: string; passed: boolean; delta: number } | null>(null);
  const counts = useRef({ know: 0, all: 0, newN: 0, reviewN: 0, masterN: 0 });
  const summaryRef = useRef<Array<{
    spelling: string;
    display: string | null;
    phonetic: { us: string; uk: string } | null;
    meanings: Array<{ pos: string; defs: string[] }>;
    reviewLabel: string;
    sortDays: number;
    mastered?: boolean;
  }>>([]);
  const [myWordIds, setMyWordIds] = useState<Set<string>>(() => new Set());
  const [starPop, setStarPop] = useState(false);
  const [masterFlash, setMasterFlash] = useState(false);
  const [canUndo, setCanUndo] = useState(false);
  const [undoPop, setUndoPop] = useState(false);
  // 本组新词全部学完后的「整组听音拼写巩固」队列（必须全部一次拼对才结束，错词自动进下一轮循环）
  const [spellQueue, setSpellQueue] = useState<Item[]>([]);
  const [spellPassed, setSpellPassed] = useState<boolean[]>([]);
  const [spellIdx, setSpellIdx] = useState(0);
  const [spellRound, setSpellRound] = useState(0);
  const inGroupSpell = spellQueue.length > 0;
  const pendingSummaryRef = useRef<{ nextPool: Item[]; nextDone: number; nextGoal: number } | null>(null);
  const masterTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const completedRef = useRef(false);
  const answerEnteredAtRef = useRef(0);
  const answerRequestRef = useRef(0);
  const undoSnapRef = useRef<{
    pool: Item[];
    curId: string | null;
    step: number;
    done: number;
    total: number;
    prevWord: Item;
    prevDetail: Detail | null;
    prevOutcome: AnswerOutcome;
    prevCounts: typeof counts.current;
    prevSummary: typeof summaryRef.current;
    hadServerSubmit: boolean;
    practice: typeof practiceAttempt.current;
  } | null>(null);
  const cur = inGroupSpell ? spellQueue[spellIdx] : (curId ? pool.find((x) => x.wordId === curId) : undefined);
  const poolRef = useRef(pool);
  poolRef.current = pool;
  const curRef = useRef(cur);
  curRef.current = cur;
  const frontView = (cur && frontDetail?.spelling === cur.spelling ? frontDetail.view : null) ?? cur?.preview;
  const frontExamples = cur?.preview?.examples.length ? cur.preview.examples : (frontView?.examples ?? cur?.examples.map((en) => ({ en })) ?? []);
  const frontKeywords = (frontView?.meanings.flatMap((m) => m.senses.map((s) => s.zh)).join("，") ?? "").split(/[，,；;、（）()…\s]+/).map((s) => s.trim()).filter((s) => s.length >= 2 && s.length <= 8);
  const frontHintZh = frontView?.meanings.slice(0, 2).map((m) => `${m.pos ? m.pos + " " : ""}${m.senses.slice(0, 2).map((s) => s.zh).join("，")}`).join("；") || frontView?.core || "";
  const bookRef = useRef<string | null>(null);
  const refillingRef = useRef(false);
  const exhaustedRef = useRef(false);
  useEffect(() => {
    router.prefetch("/study/done");
  }, [router]);

  useEffect(() => () => {
    stopSpeaking();
    if (masterTimerRef.current) clearTimeout(masterTimerRef.current);
  }, []);

  const fetchDetail = useCallback(async (spelling: string) => {
    const expectedId = poolRef.current.find((it) => it.spelling === spelling)?.wordId;
    const hit = cache.current.get(spelling);
    if (hit && hit.spelling === spelling && (!expectedId || hit.id === expectedId)) return hit;
    const pending = inFlightDetails.current.get(spelling);
    if (pending) return pending;
    const request = api<Detail>(`/api/words/${encodeURIComponent(spelling)}?date=${localToday()}${bookRef.current ? `&book=${bookRef.current}` : ""}`).then((d) => {
      if (d.spelling !== spelling || (expectedId && d.id !== expectedId)) throw new Error("词条响应与当前单词不匹配，请重试");
      const progress = progressCache.current.get(d.id);
      const first = poolRef.current.find((it) => it.wordId === d.id)?.preview?.examples[0];
      const view = first ? { ...d.view, examples: [first, ...d.view.examples.filter((e) => e.en !== first.en)] } : d.view;
      const merged = { ...d, view, ...(progress ? { progress } : {}) };
      cache.current.set(spelling, merged);
      return merged;
    }).finally(() => { inFlightDetails.current.delete(spelling); });
    inFlightDetails.current.set(spelling, request);
    return request;
  }, []);

  const progressForItem = useCallback((item: Item, loaded?: Detail | null): ProgressState => {
    const hit = cache.current.get(item.spelling);
    const matches = (d: Detail | null | undefined) => d?.id === item.wordId && d.spelling === item.spelling;
    return progressCache.current.get(item.wordId)
      ?? (matches(loaded) ? loaded!.progress : undefined)
      ?? (matches(hit) ? hit!.progress : undefined)
      ?? item.progress ?? NEW_PROGRESS;
  }, []);

  useLayoutEffect(() => {
    let cancelled = false;
    let displayed = false;
    let interacted = false;
    const markInteraction = () => { if (displayed) interacted = true; };
    window.addEventListener("pointerdown", markInteraction, true);
    window.addEventListener("keydown", markInteraction, true);

    type StudySnap = {
      date: string;
      bookId: string | null;
      pool: Item[];
      curId: string | null;
      step: number;
      done: number;
      total: number;
      updatedAt?: number;
      summary?: typeof summaryRef.current;
      counts?: typeof counts.current;
      availability?: Availability;
    };
    type SyncResp = {
      sessions?: Record<string, StudySnap>;
      clearedAt?: Record<string, number>;
      carry?: { items?: Item[]; updatedAt?: number } | null;
    };

    const readLocalSnap = (): StudySnap | null => {
      try {
        const raw = localStorage.getItem(sk);
        return raw ? (JSON.parse(raw) as StudySnap) : null;
      } catch {
        return null;
      }
    };

    const isUsableSnap = (snap: StudySnap | null | undefined): snap is StudySnap => {
      if (!snap || snap.date !== localToday() || !snap.curId || snap.done >= snap.total) return false;
      return Array.isArray(snap.pool) && snap.pool.some((x) => x.wordId === snap.curId && !x.graduated && !x.mastered);
    };

    const applySnap = (snap: StudySnap) => {
      bookRef.current = snap.bookId;
      setPool(snap.pool);
      setCurId(snap.curId);
      setStep(snap.step);
      setDone(snap.done);
      setTotal(snap.total);
      summaryRef.current = snap.summary ?? [];
      counts.current = snap.counts ?? { know: 0, all: 0, newN: 0, reviewN: 0, masterN: 0 };
      setStatus("ready");
    };

    const startGroup = (r: TodayResp, cloudSync: SyncResp | null) => {
      setDone(0);
      summaryRef.current = [];
      counts.current = { know: 0, all: 0, newN: 0, reviewN: 0, masterN: 0 };
      availabilityRef.current = r;
      if (!r.hasBook || !r.items.length) { setPool([]); setCurId(null); }
      if (!r.hasBook) { setStatus("nobook"); return; }
      bookRef.current = r.bookId;
      if (!r.items.length) { setStatus("empty"); return; }
      let carryItems: Item[] = [];
      let carryMap: Record<string, { stage: number; lapsed?: boolean }> = {};
      if (mode !== "review" && mode !== "leech") {
        let localCarryItems: Item[] = [];
        let localCarryAt = 0;
        try {
          const rawCarry = localStorage.getItem(CARRY_KEY);
          if (rawCarry) {
            const parsed = JSON.parse(rawCarry) as { items?: Item[]; updatedAt?: number; stages?: Record<string, { stage: number; lapsed?: boolean }> } | Record<string, { stage: number; lapsed?: boolean }>;
            if (parsed && Array.isArray((parsed as { items?: Item[] }).items)) {
              localCarryAt = Number((parsed as { updatedAt?: number }).updatedAt ?? 0);
              localCarryItems = ((parsed as { items: Item[] }).items);
            } else if (parsed && typeof parsed === "object") {
              carryMap = parsed as Record<string, { stage: number; lapsed?: boolean }>;
            }
          }
        } catch { /* ignore */ }

        const cloudCarryAt = Number(cloudSync?.carry?.updatedAt ?? 0);
        const cloudCarryItems = Array.isArray(cloudSync?.carry?.items) ? cloudSync!.carry!.items! : [];
        const pickedCarry = cloudCarryAt >= localCarryAt && cloudCarryItems.length > 0 ? cloudCarryItems : localCarryItems;
        carryItems = pickedCarry
          .filter((x) => x && x.wordId && x.spelling && !x.graduated && !x.mastered)
          .map((x) => ({ ...x, stage: Math.min(3, x.stage || 0), active: true, dueAt: 0, graduated: false, mastered: false }));
      }
      const seenIds = new Set(carryItems.map((x) => x.wordId));
      const fetched: Item[] = r.items
        .filter((it) => !seenIds.has(it.wordId))
        .map((it) => {
          const saved = carryMap[it.wordId];
          return {
            ...it,
            stage: saved ? Math.min(3, saved.stage) : 0,
            lapsed: saved?.lapsed,
            active: !!saved,
            dueAt: 0,
            graduated: false,
            mastered: false,
          };
        });
      const initial: Item[] = [...carryItems, ...fetched];
      const first = pickNextWord(initial, 0, null);
      setPool(first.nextPool);
      setCurId(first.nextId);
      setStep(0);
      const goal = Math.min(r.groupGoal ?? 10, initial.length);
      setTotal(goal);
      setStatus("ready");
    };

    const localSnap = readLocalSnap();
    let localClearedAt = 0;
    try { localClearedAt = Number(localStorage.getItem(`${sk}:clearedAt`) ?? 0); } catch { /* ignore */ }
    const localAt = Number(localSnap?.updatedAt ?? 0);
    const resumedLocal = isUsableSnap(localSnap) && localAt > localClearedAt;
    const url = studyQueueUrl(mode, extra, free);
    if (resumedLocal) {
      availabilityRef.current = localSnap.availability ?? null;
      applySnap(localSnap);
      displayed = true;
    }

    // 新组立即消费预取；同一个结果也用于后续复习断点比对。
    let previewAllowed = true;
    const queue = resumedLocal ? null : Promise.resolve().then(async () => {
      if (cancelled) return null;
      const r = await takeStudyQueue<TodayResp>(url);
      if (previewAllowed && !cancelled && r.hasBook && r.items.length) {
        startGroup(r, null);
        displayed = true;
      }
      return r;
    }).catch(() => null);

    (async () => {
      const pending = userId && readPendingRates(userId).length > 0;
      if (userId) {
        const flush = flushPendingRates(userId).catch(() => {});
        rateChain.current = flush;
        await flush;
        if (pending) invalidateProgress(userId);
      }
      if (cancelled) return;
      const [cloudSync, initialQueue] = await Promise.all([
        api<SyncResp>("/api/study/session").catch(() => null),
        (mode === "review" || mode === "leech") && (resumedLocal || pending) ? api<TodayResp>(url).catch(() => null) : queue,
      ]);
      if (cancelled || completedRef.current || pendingSummaryRef.current) return;
      previewAllowed = false;
      const reviewQueue = (mode === "review" || mode === "leech") ? initialQueue : null;
      const legacyKey = `voca_active_group_${mode}_${extra ? "extra" : "std"}`;
      const cloudSnap = cloudSync?.sessions?.[sk] ?? (free ? null : cloudSync?.sessions?.[legacyKey]) ?? null;
      const cloudClearedAt = Number(cloudSync?.clearedAt?.[sk] ?? 0);
      const effectiveClearedAt = Math.max(cloudClearedAt, localClearedAt);
      const cloudAt = Number(cloudSnap?.updatedAt ?? 0);
      const cloudValid = isUsableSnap(cloudSnap) && cloudAt > effectiveClearedAt && (!reviewQueue || cloudSnap.bookId === reviewQueue.bookId);
      const localValid = isUsableSnap(localSnap) && localAt > effectiveClearedAt && (!reviewQueue || localSnap.bookId === reviewQueue.bookId);
      // 已进入答题流程时保留当前卡。仅触碰过页面时允许明确更新的跨设备进度接管。
      const canSwitch = () => !cancelled && !completedRef.current && !pendingSummaryRef.current &&
        !answerRequestRef.current && (!interacted || (resumedLocal &&
          ((cloudValid && cloudAt > localAt + 2000) || cloudClearedAt > localAt)));
      if (!canSwitch()) return;
      if (reviewQueue) availabilityRef.current = reviewQueue;
      const saved = cloudValid && (!localValid || cloudAt >= localAt) ? cloudSnap : localValid ? localSnap : null;
      if (saved) {
        if (!reviewQueue) {
          availabilityRef.current = saved.availability ?? null;
          if (!saved.availability && initialQueue) availabilityRef.current = initialQueue;
          else if (!saved.availability) void api<TodayResp>(url).then((r) => { if (!cancelled) availabilityRef.current = r; }).catch(() => {});
          if (saved !== localSnap) applySnap(saved);
          return;
        }
        if (reviewQueue.hasBook) {
          const fresh: Item[] = reviewQueue.items.map((it) => ({ ...it, stage: 0, active: false, dueAt: 0, graduated: false, mastered: false }));
          const resumed = reconcileReviewGroup(
            saved,
            fresh,
            reviewQueue.reviewIds ?? fresh.map((it) => it.wordId),
            reviewQueue.settings?.reviewGroupSize ?? 20,
            !free,
          );
          const next = resumed.curId
            ? { nextPool: resumed.pool, nextId: resumed.curId }
            : pickNextWord(resumed.pool, saved.step, null);
          if (next.nextId && resumed.total > saved.done) {
            applySnap({ ...saved, pool: next.nextPool, curId: next.nextId, total: resumed.total });
            return;
          }
        }
      }
      if (displayed && !resumedLocal && !pending && ((mode === "review" || mode === "leech") || !cloudSync?.carry?.items?.length)) return;
      if (resumedLocal && cloudClearedAt >= localAt) {
        try {
          localStorage.setItem(`${sk}:clearedAt`, String(cloudClearedAt));
          localStorage.removeItem(sk);
        } catch { /* ignore */ }
        displayed = false;
        setStatus("loading");
        setPool([]);
        setCurId(null);
      }
      const r = pending && (mode !== "review" && mode !== "leech") ? await api<TodayResp>(url) : initialQueue ?? await takeStudyQueue<TodayResp>(url);
      if (canSwitch()) startGroup(r, cloudSync);
    })().catch((e) => {
      if (!cancelled && !displayed) { setStatus("error"); toast((e as Error).message); }
    }).finally(() => {
      if (!cancelled) setChecked(true);
    });

    return () => {
      cancelled = true;
      window.removeEventListener("pointerdown", markInteraction, true);
      window.removeEventListener("keydown", markInteraction, true);
    };
  }, [extra, free, mode, toast, sk, userId, CARRY_KEY]);

  // Refresh near the end, while the learner is still answering. Pending local completions
  // are subtracted at navigation time, so the summary never waits for a rating request.
  useEffect(() => {
    if (status !== "ready" || total <= 0 || done < total - 2) return;
    if (inGroupSpell && spellIdx < spellQueue.length - 2) return;
    let cancelled = false;
    void api<TodayResp>(`/api/study/today?date=${localToday()}&mode=${mode}&statsOnly=1`).then((r) => {
      if (!cancelled && r.bookId === bookRef.current) availabilityRef.current = r;
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [status, done, total, mode, inGroupSpell, spellIdx, spellQueue.length]);

  // 流式后台补词：学习模式下若未见缓冲词降到 ≤ 5 个，静默拉取下一批新词线性追加，避免背到末尾只剩一两个词打转或标熟导致总数缩水
  useEffect(() => {
    if (status !== "ready" || (mode === "review" || mode === "leech") || done >= total || refillingRef.current || exhaustedRef.current) return;
    const unseenCount = pool.filter((x) => !x.active && !x.graduated && !x.mastered).length;
    if (unseenCount > 5) return;
    refillingRef.current = true;
    const url = studyQueueUrl(mode, extra, free);
    api<TodayResp>(url).then((r) => {
      if (!alive.current) return;
      setPool((prev) => {
        const existingIds = new Set(prev.map((x) => x.wordId));
        const additions: Item[] = r.items
          .filter((it) => it.kind === "new" && !existingIds.has(it.wordId))
          .map((it) => ({
            ...it,
            stage: 0,
            active: false,
            dueAt: 0,
            graduated: false,
            mastered: false,
          }));
        if (!additions.length) {
          exhaustedRef.current = true;
          return prev;
        }
        return [...prev, ...additions];
      });
    }).catch(() => {}).finally(() => {
      refillingRef.current = false;
    });
  }, [status, mode, extra, free, pool, done, total]);

  // 实时保存本组断点进度：同步写 localStorage（0ms）+ 后台静默同步云端（电脑与手机无缝续背）
  useEffect(() => {
    if (completedRef.current || status !== "ready" || !pool.length || !curId || done >= total || inGroupSpell) return;

    // 核对前不刷新旧断点的时间戳，真实作答仍立即保存。
    if (!checked && !answerRequestRef.current) return;
    const snapshot = {
      date: localToday(),
      bookId: bookRef.current,
      pool,
      curId,
      step,
      done,
      total,
      updatedAt: Date.now(),
      summary: summaryRef.current,
      counts: counts.current,
      availability: availabilityRef.current ? { stats: availabilityRef.current.stats, reviewIds: availabilityRef.current.reviewIds, completedIds: availabilityRef.current.completedIds } : undefined,
    };
    try {
      localStorage.setItem(sk, JSON.stringify(snapshot));
    } catch { /* ignore */ }
    const payload = JSON.stringify({ key: sk, snapshot });
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null;
      if (completedRef.current) return;
      fetch("/api/study/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
        keepalive: true,
      }).catch(() => {});
    }, 350);
    return () => {
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
  }, [status, pool, curId, step, done, total, sk, inGroupSpell, checked]);

  useEffect(() => onWordChanged((s) => { cache.current.delete(s); }), []);
  useEffect(() => { alive.current = true; return () => { alive.current = false; stopSpeaking(); }; }, []);
  useEffect(() => {
    api<{ words: Array<{ wordId: string }> }>("/api/my-words")
      .then((r) => { if (alive.current) setMyWordIds(new Set(r.words.map((w) => w.wordId))); })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!cur) return;
    let on = true;
    const hit = cache.current.get(cur.spelling);
    setFrontDetail(hit ?? null);
    fetchDetail(cur.spelling).then((d) => {
      if (!on) return;
      setFrontDetail(d);
    }).catch(() => {});
    return () => { on = false; };
  }, [cur, fetchDetail]);

  useEffect(() => {
    if (!pool.length) return;
    const vk = voiceKeyOf(settings.accent, settings.voice);
    const remaining = pool.filter((x) => !x.graduated && !x.mastered);
    const upcoming = [
      ...remaining.filter((x) => x.wordId === curId),
      ...remaining.filter((x) => x.wordId !== curId && x.active).sort((a, b) => a.dueAt - b.dueAt),
      ...remaining.filter((x) => !x.active),
    ].slice(0, ACTIVE_WINDOW + 3);
    const wordsToPreload = upcoming.flatMap((it) => [it.spelling, ...(it.choices?.map((c) => c.word) ?? [])]);
    preloadAudio(wordsToPreload, [], vk);
    upcoming.forEach((it) => {
      fetchDetail(it.spelling).then((d) => {
        const ex = d.view.examples[0]?.en?.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s*\([^)]*\)/g, "").trim();
        if (ex) preloadAudio([], [ex], vk);
      }).catch(() => {});
    });
  }, [pool, curId, step, fetchDetail, settings.accent, settings.voice]);

  // 正面出现时「听音辨义」和「盲听复习」自动发音；看词选义和普通回忆页不点击不自动读
  useEffect(() => {
    if (screen !== "front" || !cur || meLoading || inGroupSpell) return;
    const t = taskOf(cur, mode === "leech");
    if (t === "listen" || t === "blind") {
      speakWord(cur.spelling, voiceKeyOf(settings.accent, settings.voice));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cur?.wordId, cur?.stage, step, screen, meLoading, inGroupSpell, mode]);

  type RateResponse = { wordId?: string; scope?: string; nextInterval?: number; progress: ProgressState; labels: Detail["labels"] };
  const sendRate = useCallback((body: object): Promise<RateResponse | null> => {
    // 先持久化，再后台发送；快速退出或刷新时，尚未发出的练习也能按原顺序补交。
    const serialized = JSON.stringify(body);
    if (userId) stashPendingRate(userId, body);
    const persisted = userId && readPendingRates(userId).some((x) => JSON.stringify(x) === serialized);
    const request = rateChain.current.then(async () => {
      try {
        if (persisted && userId && JSON.stringify(readPendingRates(userId)[0]) !== serialized) return null;
        const result = await api<RateResponse>("/api/study/rate", { method: "POST", json: body });
        if (userId) removePendingRate(userId, body);
        invalidateProgress(userId);
        return result;
      } catch (e) {
        if (!isRetriableRateError(e)) { if (userId) removePendingRate(userId, body); toast(`保存失败：${(e as Error).message}`); }
        return null;
      }
    });
    rateChain.current = request;
    return request;
  }, [toast, userId]);

  const submitServerRate = useCallback(async (item: Item, r: RateResult, lapsed = false, easy = false, hard = false) => {
    const version = (rateVersions.current.get(item.wordId) ?? 0) + 1;
    rateVersions.current.set(item.wordId, version);
    const res = await sendRate({ wordId: item.wordId, result: r, date: localToday(), clientTs: crypto.randomUUID(), wordbookId: bookRef.current ?? undefined, ...(lapsed ? { lapsed: true } : {}), ...(easy ? { easy: true } : {}), ...(hard ? { hard: true } : {}) });
    if (res && res.wordId === item.wordId && rateVersions.current.get(item.wordId) === version) {
      const progress = res.progress;
      progressCache.current.set(item.wordId, progress);
      const hit = cache.current.get(item.spelling);
      if (hit) cache.current.set(item.spelling, { ...hit, progress, labels: res.labels });
      if (alive.current) {
        const sync = (x: Item) => x.wordId === item.wordId ? { ...x, progress } : x;
        setPool((prev) => prev.map(sync));
        setSpellQueue((prev) => prev.map(sync));
        setDetail((d) => d?.id === item.wordId ? { ...d, progress, labels: res.labels } : d);
      }
    }
    return res;
  }, [sendRate]);

  // FSRS 单核下不再由单题练习直接改写 difficulty，避免污染 FSRS 曲线
  const recordPractice = useCallback((_passed: boolean) => {}, []);

  const markWrong = useCallback(() => {
    sound("retry");
    recordPractice(false);
    setAnswerOutcome("fail");
  }, [recordPractice, sound]);

  const recordSummary = useCallback((item: Item, d: Detail | null, nextInterval?: number, mastered = false, manualMaster = false) => {
    const isMastered = mastered || manualMaster || nextInterval === -1;
    const reviewLabel = manualMaster
      ? "已标熟"
      : isMastered
        ? "已掌握"
        : nextInterval == null || nextInterval <= 0
          ? "1 天后复习"
          : `${nextInterval} 天后复习`;
    const sortDays = isMastered ? 99999 : Math.max(1, nextInterval ?? 1);
    const entry = {
      spelling: item.spelling,
      display: item.display ?? d?.display ?? null,
      phonetic: d?.view.phonetic ?? item.phonetic ?? null,
      meanings: (d?.view.meanings ?? []).map((m) => ({ pos: m.pos, defs: m.senses.map((s) => s.zh) })),
      reviewLabel,
      sortDays,
      mastered: isMastered,
    };
    const list = summaryRef.current;
    const exist = list.findIndex((x) => x.spelling === item.spelling);
    if (exist >= 0) list[exist] = entry;
    else list.push(entry);
  }, []);

  const estimateNextDays = useCallback((item: Item, d: Detail | null): number => {
    if (item.kind === "new" || item.lapsed) return 1;
    const lbl = d?.labels?.know ?? "";
    if (lbl.includes("已掌握")) return -1;
    const m = lbl.match(/(\d+)/);
    return m ? Number(m[1]) : 1;
  }, []);

  const showAnswer = useCallback(async (outcome: AnswerOutcome, usedHint = false, fastEasy = false) => {
    if (screen !== "front" || !cur) return;
    setAnswerHard(usedHint);
    setAnswerEasy(fastEasy && !usedHint && settings.fastEasy !== false);
    const forWord = cur.spelling;
    const requestId = ++answerRequestRef.current;
    if (outcome !== "master") recordPractice(outcome === "pass");
    const cached = cache.current.get(forWord);
    const hit = cached?.id === cur.wordId && cached.spelling === forWord ? cached : null;
    const progress = progressForItem(cur, hit);
    const preview: Detail | null = hit ?? (cur.preview ? {
      id: cur.wordId, spelling: forWord, display: cur.display ?? null, view: cur.preview,
      aiAvailable: [], freq: { frq: null, bnc: null, collins: null, oxford: false, tags: [] }, categories: [],
      status: cur.kind === "new" ? "new" : "learning", progress, labels: { know: cur.kind === "new" || cur.lapsed ? "1 天后" : "", fuzzy: "今日再见" },
      note: null, history: [], bookId: bookRef.current, bookName: null, bookIsCurrent: true, ownProgress: false,
    } : null);
    const vk = voiceKeyOf(settings.accent, settings.voice);
    const playAnswer = (d: Detail) => {
      const firstExEn = d.view.examples[0]?.en?.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s*\([^)]*\)/g, "").trim();
      speakSequence(d.spelling, firstExEn ? [firstExEn] : [], vk, 150, {
        onSentenceStart: () => { if (alive.current && answerRequestRef.current === requestId) setAutoPlayingEx(true); },
        onSentenceEnd: () => { if (alive.current && answerRequestRef.current === requestId) setAutoPlayingEx(false); },
      });
    };
    setAutoPlayingEx(false);
    const wordPlayback = preview ? (playAnswer(preview), null) : speakWord(forWord, vk);
    setDetail(preview);
    const rect = frontExRef.current?.getBoundingClientRect();
    setExFromTop(rect ? rect.top : null);
    answerEnteredAtRef.current = Date.now();
    setAnswerOutcome(outcome);
    setScreen("answer");
    setDetailErr("");
    window.scrollTo(0, 0);
    try {
      const d = await fetchDetail(forWord);
      if (!alive.current || answerRequestRef.current !== requestId || forWord !== curRef.current?.spelling || d.id !== curRef.current?.wordId) return;
      setDetail(d);
      if (!preview) {
        await wordPlayback;
        await new Promise((resolve) => setTimeout(resolve, 150));
        if (!alive.current || answerRequestRef.current !== requestId || forWord !== curRef.current?.spelling || d.id !== curRef.current?.wordId) return;
        const firstExEn = d.view.examples[0]?.en?.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s*\([^)]*\)/g, "").trim();
        if (firstExEn) {
          setAutoPlayingEx(true);
          try { await speakSentence(firstExEn, vk); }
          finally { if (alive.current && answerRequestRef.current === requestId) setAutoPlayingEx(false); }
        }
      }
    } catch (e) {
      if (alive.current && answerRequestRef.current === requestId && !preview) setDetailErr((e as Error).message || "加载失败");
    }
  }, [screen, cur, fetchDetail, settings, recordPractice, progressForItem]);

  // Front and answer use the same saved progress, matched to the current word.
  const currentDetail = cur && detail?.id === cur.wordId && detail.spelling === cur.spelling ? detail : null;
  const ratingBase = cur ? progressForItem(cur, currentDetail) : NEW_PROGRESS;
  const previewDifficulty =
    screen === "answer" && cur && ratingBase.difficulty != null && answerOutcome !== "master"
      ? applyRating(ratingBase, answerOutcome === "fail" ? "fuzzy" : "know", localToday(), {
          lapsed: !!cur.lapsed,
          easy: answerOutcome === "pass" && taskOf(cur) === "spell",
          hard: answerOutcome === "pass" && answerHard && !cur.lapsed,
        }).progress.difficulty
      : ratingBase.difficulty;
  const displayItem = cur ? { ...cur, progress: ratingBase } : cur;
  const shownDetail = currentDetail
    ? { ...currentDetail, progress: { ...ratingBase, difficulty: previewDifficulty } }
    : null;

  const goSummary = useCallback((finalPool: Item[], finalDone: number, finalGoal: number) => {
    if (!completedRef.current && finalDone > 0) sound("complete");
    completedRef.current = true;
    invalidateProgress(userId);
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    setDone(finalDone);
    setTotal(finalGoal);
    const sortedItems = [...summaryRef.current].sort((a, b) => (a.sortDays ?? 9999) - (b.sortDays ?? 9999));
    const rateStr = counts.current.all ? Math.round((counts.current.know / counts.current.all) * 100) + "%" : "100%";
    const available = availabilityRef.current;
    const finished = new Set(finalPool.filter((it) => it.graduated || it.mastered).map((it) => it.wordId));
    const alreadyCompleted = new Set(available?.completedIds ?? []);
    const newlyFinished = finalPool.filter((it) => finished.has(it.wordId) && !alreadyCompleted.has(it.wordId));
    const remainingNew = available ? Math.max(0, available.stats.newCount - newlyFinished.filter((it) => it.kind === "new").length) : finalPool.filter((it) => it.kind === "new" && !finished.has(it.wordId)).length;
    const remainingReview = available?.reviewIds
      ? available.reviewIds.filter((id) => !finished.has(id)).length
      : available ? Math.max(0, available.stats.reviewCount - newlyFinished.filter((it) => it.kind === "review").length) : finalPool.filter((it) => it.kind === "review" && !finished.has(it.wordId)).length;
    const hasMore = (mode === "review" || mode === "leech") ? remainingReview > 0 : mode === "learn" ? remainingNew > 0 : remainingNew + remainingReview > 0;
    const payload: SavedSummary = {
      items: sortedItems,
      totalDone: finalDone,
      mode,
      masteredCount: counts.current.masterN,
      hasMore,
      newN: counts.current.newN,
      reviewN: counts.current.reviewN,
      rate: rateStr,
      extra,
    };
    try {
      const now = Date.now();
      const carryItems = (mode === "review" || mode === "leech")
        ? []
        : finalPool.filter((it) => it.active && !it.graduated && !it.mastered && it.stage > 0);
      localStorage.removeItem(sk);
      localStorage.setItem(`${sk}:clearedAt`, String(now));
      localStorage.setItem(CARRY_KEY, JSON.stringify({ items: carryItems, updatedAt: now }));
      fetch("/api/study/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          key: sk,
          clear: true,
          clearedAt: now,
          carry: (mode === "review" || mode === "leech") ? undefined : { items: carryItems, updatedAt: now },
        }),
        keepalive: true,
      }).catch(() => {});
      sessionStorage.setItem("voca_last_summary", JSON.stringify(payload));
    } catch { /* ignore */ }
    // 原地 0ms 瞬切小结组件，彻底消除 /study/done 跨网动态 RSC 请求延迟
    setSpellQueue([]);
    setSearchOpen(false);
    setQuickSpellOpen(false);
    setSummaryData(payload);
    window.scrollTo(0, 0);
    router.prefetch("/home");
  }, [router, extra, mode, userId, sk, CARRY_KEY, sound]);

  const finishOrAdvance = useCallback((nextPool: Item[], nextDone: number, nextGoal: number, lastWordId: string) => {
    setAnswerHard(false);
    answerRequestRef.current++;
    nextPool = nextPool.map((it) => {
      const progress = progressCache.current.get(it.wordId);
      return progress ? { ...it, progress, practiceRated: true } : it;
    });
    stopSpeaking();
    setAutoPlayingEx(false);
    if (!alive.current) return;

    const remainingCount = nextPool.filter((x) => !x.graduated && !x.mastered).length;
    if (nextDone >= nextGoal || remainingCount === 0) {
      // 新词模式开启「新词学完追加默写」时，先对本组刚毕业的新词集中走一轮拼写巩固，再进小结页
      if ((mode !== "review" && mode !== "leech") && settings.spellAfterLearn) {
        const toSpell = nextPool.filter((x) => x.graduated && !x.mastered);
        if (toSpell.length > 0) {
          // 主组 10 词已全部毕业，立刻清掉上一组 9/10 断点快照，防止跳过或中途退出后下一组从第 9 个复活
          if (saveTimerRef.current) {
            clearTimeout(saveTimerRef.current);
            saveTimerRef.current = null;
          }
          try {
            const now = Date.now();
            localStorage.removeItem(sk);
            localStorage.setItem(`${sk}:clearedAt`, String(now));
            fetch("/api/study/session", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ key: sk, clear: true, clearedAt: now }),
              keepalive: true,
            }).catch(() => {});
          } catch { /* ignore */ }
          pendingSummaryRef.current = { nextPool, nextDone, nextGoal };
          setPool(nextPool);
          setDone(nextDone);
          setTotal(nextGoal);
          setSpellQueue(toSpell);
          setSpellPassed(toSpell.map(() => false));
          setSpellIdx(0);
          setSpellRound(0);
          setDetail(null);
          setDetailErr("");
          setScreen("front");
          window.scrollTo(0, 0);
          return;
        }
      }
      goSummary(nextPool, nextDone, nextGoal);
      return;
    }

    const nextStep = step + 1;
    setDone(nextDone);
    setTotal(nextGoal);
    setDetail(null);
    setDetailErr("");
    setScreen("front");
    const picked = pickNextWord(nextPool, nextStep, lastWordId);
    setPool(picked.nextPool);
    setCurId(picked.nextId);
    setStep(nextStep);
    window.scrollTo(0, 0);
  }, [step, mode, extra, settings.spellAfterLearn, goSummary, sk]);

  /** 答案页确认（全链路 0ms 乐观切词，后台静默落库，彻底消除按空格等待半秒） */
  const confirmAnswer = useCallback((action: AnswerOutcome) => {
    if (screen !== "answer" || !cur || busy) return;
    if (masterTimerRef.current) {
      clearTimeout(masterTimerRef.current);
      masterTimerRef.current = null;
    }

    // 整组拼写巩固阶段的答案页确认：只有「一次拼对且未点记错了」才变绿；否则保留灰点进入下一轮循环
    if (inGroupSpell) {
      stopSpeaking();
      setAutoPlayingEx(false);
      const nextPassed = [...spellPassed];
      if (action === "master") {
        void submitServerRate(cur, "master");
        counts.current.masterN++;
        recordSummary(cur, detail, -1, true, true);
        setMyWordIds((prev) => { if (!prev.has(cur.wordId)) return prev; const n = new Set(prev); n.delete(cur.wordId); return n; });
        nextPassed[spellIdx] = true;
      } else if (action === "pass") {
        nextPassed[spellIdx] = true;
      }
      setSpellPassed(nextPassed);

      // 寻找本轮后续未通过的词；若本轮扫完还有灰点，自动折返开头开启下一轮循环
      let nextIdx = -1;
      for (let i = spellIdx + 1; i < nextPassed.length; i++) {
        if (!nextPassed[i]) { nextIdx = i; break; }
      }
      if (nextIdx === -1) {
        for (let i = 0; i <= spellIdx; i++) {
          if (!nextPassed[i]) { nextIdx = i; break; }
        }
        if (nextIdx !== -1) setSpellRound((r) => r + 1);
      }

      if (nextIdx === -1) {
        const pending = pendingSummaryRef.current;
        goSummary(pending?.nextPool ?? pool, pending?.nextDone ?? done, pending?.nextGoal ?? total);
      } else {
        setSpellIdx(nextIdx);
        setDetail(null);
        setDetailErr("");
        setScreen("front");
        window.scrollTo(0, 0);
      }
      return;
    }

    // 常规模式切下一词前，保存一步撤回快照（支持顶栏 ↩ / Ctrl+Z / 手机右滑秒退回上一词详情页）
    const willSubmitServer =
      action === "master" ||
      ((cur.kind === "new" || !!cur.lapsed) && action === "pass" && cur.stage + 1 >= 4) ||
      (!(cur.kind === "new" || !!cur.lapsed) && action === "pass");
    undoSnapRef.current = {
      pool: pool.map((x) => ({ ...x })),
      curId,
      step,
      done,
      total,
      prevWord: { ...cur },
      prevDetail: detail,
      prevOutcome: action,
      prevCounts: { ...counts.current },
      prevSummary: [...summaryRef.current],
      hadServerSubmit: willSubmitServer,
      practice: practiceAttempt.current ? { ...practiceAttempt.current } : null,
    };
    setCanUndo(true);

    // 1. 确认标为熟词：后台提交 master，记录进小结（绿色「已标熟」），0ms 切下一词
    if (action === "master") {
      void submitServerRate(cur, "master");
      counts.current.masterN++;
      recordSummary(cur, detail, -1, true, true);
      setMyWordIds((prev) => { if (!prev.has(cur.wordId)) return prev; const n = new Set(prev); n.delete(cur.wordId); return n; });
      const nextPool = pool.map((x) => (x.wordId === cur.wordId ? { ...x, mastered: true } : x));
      const remaining = nextPool.filter((x) => !x.graduated && !x.mastered).length;
      const nextGoal = Math.min(total, done + remaining);
      finishOrAdvance(nextPool, done, nextGoal, cur.wordId);
      return;
    }

    counts.current.all++;
    if (action === "pass") counts.current.know++;

    const isFourRound = cur.kind === "new" || !!cur.lapsed;
    if (isFourRound) {
      if (action === "pass") {
        const nextStage = cur.stage + 1;
        if (nextStage >= 4) {
          void submitServerRate(cur, "know", !!cur.lapsed, false, answerHard && !cur.lapsed);
          if (cur.kind === "new") counts.current.newN++;
          else counts.current.reviewN++;
          recordSummary(cur, detail, 1);
          const nextPool = pool.map((x) => (x.wordId === cur.wordId ? { ...x, stage: 4, graduated: true } : x));
          finishOrAdvance(nextPool, done + 1, total, cur.wordId);
        } else {
          const gap = nextGap(nextStage, step, false);
          const nextPool = pool.map((x) => (x.wordId === cur.wordId ? { ...x, stage: nextStage, dueAt: step + 1 + gap } : x));
          finishOrAdvance(nextPool, done, total, cur.wordId);
        }
      } else {
        // 答错 / 不认识 / 记错了：新词归零重学，复习词进入 2 阶渐进回炉（stage 2 语境破冰 → stage 3 无提示终验）
        const gap = nextGap(0, step, true);
        const nextPool = pool.map((x) => (x.wordId === cur.wordId ? { ...x, stage: cur.kind === "review" ? 2 : 0, lapsed: true, dueAt: step + 1 + gap } : x));
        finishOrAdvance(nextPool, done, total, cur.wordId);
      }
    } else {
      // 首次复习词：认识 0ms 乐观过关（后台落库）；不认识则进入 2 阶渐进回炉
      if (action === "pass") {
        const estDays = estimateNextDays(cur, detail);
        void submitServerRate(cur, "know", false, taskOf(cur) === "spell" || answerEasy, answerHard);
        counts.current.reviewN++;
        recordSummary(cur, detail, estDays, estDays === -1);
        const nextPool = pool.map((x) => (x.wordId === cur.wordId ? { ...x, graduated: true } : x));
        finishOrAdvance(nextPool, done + 1, total, cur.wordId);
      } else {
        const gap = nextGap(0, step, true);
        const nextPool = pool.map((x) => (x.wordId === cur.wordId ? { ...x, stage: cur.kind === "review" ? 2 : 0, lapsed: true, dueAt: step + 1 + gap } : x));
        finishOrAdvance(nextPool, done, total, cur.wordId);
      }
    }
  }, [answerHard, answerEasy, screen, cur, curId, busy, inGroupSpell, spellIdx, spellPassed, pool, step, done, total, detail, submitServerRate, recordSummary, estimateNextDays, finishOrAdvance, goSummary]);

  /** 拼写页「回车二连击」直接切下一词（不跳详情页，手机端保持 input 挂载、软键盘全程不收起） */
  const advanceSpellInPlace = useCallback((firstTryPass: boolean) => {
    if (!cur || busy) return;
    recordPractice(firstTryPass);
    stopSpeaking();
    setAutoPlayingEx(false);

    if (inGroupSpell) {
      const nextPassed = [...spellPassed];
      if (firstTryPass) nextPassed[spellIdx] = true;
      setSpellPassed(nextPassed);

      let nextIdx = -1;
      for (let i = spellIdx + 1; i < nextPassed.length; i++) {
        if (!nextPassed[i]) { nextIdx = i; break; }
      }
      if (nextIdx === -1) {
        for (let i = 0; i <= spellIdx; i++) {
          if (!nextPassed[i]) { nextIdx = i; break; }
        }
        if (nextIdx !== -1) setSpellRound((r) => r + 1);
      }

      if (nextIdx === -1) {
        const pending = pendingSummaryRef.current;
        goSummary(pending?.nextPool ?? pool, pending?.nextDone ?? done, pending?.nextGoal ?? total);
      } else {
        setSpellIdx(nextIdx);
        setDetail(null);
        setDetailErr("");
      }
      return;
    }

    // 复习模式第 3 阶听音拼写：同样支持原地回车二连击直接过词
    counts.current.all++;
    if (firstTryPass) {
      counts.current.know++;
      const cachedDetail = cache.current.get(cur.spelling) ?? null;
      const estDays = estimateNextDays(cur, cachedDetail);
      // 听音拼写一次过属于强输出证据，映射为 FSRS Easy
      void submitServerRate(cur, "know", !!cur.lapsed, !cur.lapsed);
      counts.current.reviewN++;
      recordSummary(cur, cachedDetail, estDays, estDays === -1);
      const nextPool = pool.map((x) => (x.wordId === cur.wordId ? { ...x, graduated: true } : x));
      finishOrAdvance(nextPool, done + 1, total, cur.wordId);
    } else {
      const gap = nextGap(0, step, true);
      const nextPool = pool.map((x) => (x.wordId === cur.wordId ? { ...x, stage: cur.kind === "review" ? 2 : 0, lapsed: true, dueAt: step + 1 + gap } : x));
      finishOrAdvance(nextPool, done, total, cur.wordId);
    }
  }, [cur, busy, inGroupSpell, spellPassed, spellIdx, pool, done, total, step, goSummary, estimateNextDays, submitServerRate, recordSummary, finishOrAdvance, recordPractice]);

  /** 撤回上一次「下一词」操作：Ctrl/⌘+Z / 顶栏 ↩ / 手机右滑触发。 */
  const triggerUndo = useCallback(() => {
    setAnswerHard(false);
    const snap = undoSnapRef.current;
    if (!snap || inGroupSpell || busy) return;
    undoSnapRef.current = null;
    setCanUndo(false);
    setUndoPop(true);
    setTimeout(() => setUndoPop(false), 280);
    if (masterTimerRef.current) {
      clearTimeout(masterTimerRef.current);
      masterTimerRef.current = null;
    }
    stopSpeaking();
    setAutoPlayingEx(false);
    if (typeof navigator !== "undefined" && "vibrate" in navigator) {
      try { navigator.vibrate(12); } catch { /* ignore */ }
    }
    if (snap.hadServerSubmit) {
      void submitServerRate(snap.prevWord, "reset");
    }
    counts.current = { ...snap.prevCounts };
    practiceAttempt.current = snap.practice;
    summaryRef.current = [...snap.prevSummary];
    setPool(snap.pool);
    setCurId(snap.curId);
    setStep(snap.step);
    setDone(snap.done);
    setTotal(snap.total);
    setDetail(snap.prevDetail ?? cache.current.get(snap.prevWord.spelling) ?? null);
    setDetailErr("");
    setAnswerOutcome(snap.prevOutcome === "master" ? "pass" : snap.prevOutcome);
    answerEnteredAtRef.current = Date.now();
    setScreen("answer");
    window.scrollTo(0, 0);
    toast(`已撤回「${snap.prevWord.display ?? snap.prevWord.spelling}」`);
  }, [inGroupSpell, busy, submitServerRate, toast]);

  /** 顶栏星标：一键切换加入/移出「我的生词」 */
  const toggleStar = useCallback(() => {
    if (!cur) return;
    const wid = cur.wordId;
    const sp = cur.spelling;
    const isStarred = myWordIds.has(wid);
    setStarPop(true);
    setTimeout(() => setStarPop(false), 320);
    setMyWordIds((prev) => {
      const next = new Set(prev);
      if (isStarred) next.delete(wid);
      else next.add(wid);
      return next;
    });
    if (isStarred) {
      api("/api/my-words", { method: "DELETE", json: { wordId: wid } })
        .then(() => toast("已移出「我的生词」"))
        .catch(() => {});
    } else {
      api("/api/my-words", { method: "POST", json: { spelling: sp, source: "web" } })
        .then(() => toast("已加入「我的生词」"))
        .catch(() => {});
    }
  }, [cur, myWordIds, toast]);

  /** Del 键 / 顶栏「熟」：给按钮一个微弹绿反馈；在详情页点击时展示 0.5 秒绿勾后直接切下一词 */
  const triggerMaster = useCallback(() => {
    if (!cur || busy) return;
    sound("master");
    setMasterFlash(true);
    setTimeout(() => setMasterFlash(false), 360);
    if (screen === "front") {
      showAnswer("master");
    } else if (screen === "answer") {
      setAnswerOutcome("master");
      if (masterTimerRef.current) clearTimeout(masterTimerRef.current);
      const wordIdAtClick = cur.wordId;
      masterTimerRef.current = setTimeout(() => {
        masterTimerRef.current = null;
        if (alive.current && curRef.current?.wordId === wordIdAtClick) {
          confirmAnswer("master");
        }
      }, 500);
    }
  }, [cur, busy, screen, showAnswer, confirmAnswer, sound]);

  const openWordSearch = useCallback(() => {
    if (searchOpen) return;
    setQuickSpellOpen(false);
    flushSync(() => setSearchOpen(true));
    searchInputRef.current?.focus();
  }, [searchOpen]);

  const openQuickSpell = useCallback(() => {
    if (!cur || busy) return;
    const activeTask = inGroupSpell ? "spell" : taskOf(cur, mode === "leech");
    if (screen === "front" && activeTask === "spell") return;
    setSearchOpen(false);
    setQuickSpellSeq((n) => n + 1);
    setQuickSpellOpen(true);
  }, [cur, busy, inGroupSpell, mode, screen]);

  // 学习页挂载期间关闭浏览器原生下拉刷新，避免与「下滑查词」手势冲突
  useEffect(() => {
    const html = document.documentElement;
    const body = document.body;
    const prevHtml = html.style.overscrollBehaviorY;
    const prevBody = body.style.overscrollBehaviorY;
    html.style.overscrollBehaviorY = "contain";
    body.style.overscrollBehaviorY = "contain";
    return () => {
      html.style.overscrollBehaviorY = prevHtml;
      body.style.overscrollBehaviorY = prevBody;
    };
  }, []);

  const onStudyTouchStart = useCallback((e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length !== 1 || searchOpen || quickSpellOpen || document.querySelector("#peek, .modal-backdrop.open")) {
      gestureRef.current = null;
      return;
    }
    const target = e.target as HTMLElement | null;
    if (!target || target.closest("input, textarea, select, button, a, .search-panel, .peek")) {
      gestureRef.current = null;
      return;
    }
    let scrollTop = window.scrollY || document.documentElement.scrollTop || 0;
    let node: HTMLElement | null = target;
    while (node && node !== e.currentTarget) {
      if (node.scrollHeight > node.clientHeight + 2) {
        const oy = window.getComputedStyle(node).overflowY;
        if (oy === "auto" || oy === "scroll") {
          scrollTop = Math.max(scrollTop, node.scrollTop);
        }
      }
      node = node.parentElement;
    }
    const t = e.touches[0];
    gestureRef.current = {
      x: t.clientX,
      y: t.clientY,
      scrollTop,
      blockRight: !!target.closest(".bubei-sub-card, .tabs"),
      lock: null,
      ready: false,
    };
  }, [searchOpen, quickSpellOpen]);

  // 非被动 touchmove：在顶部下滑或右滑时主动拦截浏览器默认下拉刷新/回弹，并更新跟手反馈动画
  useEffect(() => {
    const el = studyRootRef.current;
    if (!el) return;
    const THRESHOLD = 72;
    const onMove = (e: TouchEvent) => {
      const g = gestureRef.current;
      if (!g || e.touches.length !== 1) return;
      const t = e.touches[0];
      const dx = t.clientX - g.x;
      const dy = t.clientY - g.y;
      if (!g.lock) {
        if (Math.hypot(dx, dy) < 12) return;
        if (g.scrollTop <= 2 && dy > 0 && dy > Math.abs(dx) * 1.3) {
          g.lock = "down";
        } else if (!g.blockRight && dx > 0 && dx > Math.abs(dy) * 1.3) {
          g.lock = "right";
        } else {
          gestureRef.current = null;
          setGestureHint(null);
          return;
        }
      }
      if (g.lock === "down") {
        if (dy <= 0) { setGestureHint(null); g.ready = false; return; }
        e.preventDefault();
        const ready = dy >= THRESHOLD;
        g.ready = ready;
        setGestureHint({ dir: "down", progress: Math.min(1, dy / THRESHOLD), ready });
      } else if (g.lock === "right") {
        if (dx <= 0) { setGestureHint(null); g.ready = false; return; }
        e.preventDefault();
        const ready = dx >= THRESHOLD;
        g.ready = ready;
        setGestureHint({ dir: "right", progress: Math.min(1, dx / THRESHOLD), ready });
      }
    };
    const onCancel = () => {
      gestureRef.current = null;
      setGestureHint(null);
    };
    el.addEventListener("touchmove", onMove, { passive: false });
    el.addEventListener("touchcancel", onCancel);
    return () => {
      el.removeEventListener("touchmove", onMove);
      el.removeEventListener("touchcancel", onCancel);
    };
  }, [status]);

  const onStudyTouchEnd = useCallback((e: React.TouchEvent<HTMLDivElement>) => {
    const g = gestureRef.current;
    gestureRef.current = null;
    setGestureHint(null);
    if (!g || e.changedTouches.length !== 1) return;
    if (!g.ready) return;
    if (g.lock === "down") {
      openWordSearch();
    } else if (g.lock === "right") {
      openQuickSpell();
    }
  }, [openWordSearch, openQuickSpell]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (summaryData || e.defaultPrevented || e.isComposing) return;
      if (e.key === "Escape" && quickSpellOpen) {
        e.preventDefault();
        setQuickSpellOpen(false);
        return;
      }
      if (searchOpen || quickSpellOpen || isEditingTarget(e.target) || document.querySelector(".modal-backdrop.open")) return;
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && !e.repeat && (e.code === "KeyZ" || e.key.toLowerCase() === "z")) {
        if (!canUndo) return;
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        triggerUndo();
        return;
      }
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      const k = e.key.toLowerCase();
      if ((k === "f" || e.key === "/") && !e.repeat) {
        e.preventDefault();
        openWordSearch();
        return;
      }
      if (k === "s" && cur && !busy && !e.repeat) {
        e.preventDefault();
        openQuickSpell();
        return;
      }
      if (k === "r" && cur) { e.preventDefault(); speakWord(cur.spelling, voiceKeyOf(settings.accent, settings.voice)); return; }
      if (e.key === "Delete" && cur && !busy) { e.preventDefault(); triggerMaster(); return; }
      if (screen === "answer" && !busy) {
        if (e.key === " " || e.key === "Enter") {
          if (e.repeat || Date.now() - answerEnteredAtRef.current < 180) return;
          e.preventDefault();
          confirmAnswer(answerOutcome);
        } else if (k === "e" && answerOutcome !== "fail") {
          e.preventDefault();
          markWrong();
        }
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [cur, screen, busy, answerOutcome, confirmAnswer, triggerMaster, triggerUndo, canUndo, settings.accent, settings.voice, markWrong, searchOpen, quickSpellOpen, openWordSearch, openQuickSpell, summaryData]);

  const handleSummaryContinue = useCallback(async (href: string) => {
    // 若用户秒点「再学一组」，短暂等待尾条打分落库（最多 600ms），避免刚学完的末词重复出现在新队列里
    await Promise.race([rateChain.current.catch(() => null), new Promise((r) => setTimeout(r, 600))]);
    const currentUrl = typeof window !== "undefined" ? `${window.location.pathname}${window.location.search}` : "";
    if (onRestart && href === currentUrl) {
      onRestart();
      return;
    }
    navigateStudy(href, (u) => {
      router.replace(u);
      onRestart?.();
    });
  }, [onRestart, router]);

  if (summaryData) return <StudySummary initial={summaryData} onContinue={handleSummaryContinue} />;
  if (status === "loading") return <main className="study-wrap"><p className="muted center" style={{ padding: 40 }}>正在准备今天的单词…</p></main>;
  if (status === "error") return <main className="study-wrap center" style={{ padding: 40 }}><p>今天的单词没能加载出来</p><button className="btn btn-primary" onClick={() => location.reload()}>重新加载</button><Link className="btn btn-ghost" href="/home">返回首页</Link></main>;
  if (status === "nobook") return <main className="study-wrap center" style={{ padding: 40 }}><p>还没有选择词库</p><Link className="btn btn-primary" href="/wordbooks">去选择词库</Link></main>;
  if (status === "empty") return <main className="study-wrap center" style={{ padding: 40 }}><p>{(mode === "review" || mode === "leech") ? "今天没有待复习的词了" : "今天没有待学的词了"}</p><Link className="btn btn-primary" href="/home">返回首页</Link></main>;
  if (!cur) return null;

  const task = inGroupSpell ? "spell" : taskOf(cur, mode === "leech");
  // 答案页绿点展示：首次复习答对或整组拼写通过直接给绿勾（review-pass）；其余按 4 轮进度展示
  const isFreshReviewPass = (inGroupSpell || (cur.kind === "review" && !cur.lapsed)) && answerOutcome === "pass";
  const answerDots = answerOutcome === "fail"
    ? 0
    : (cur.kind === "new" || cur.lapsed)
      ? Math.min(4, cur.stage + (answerOutcome === "pass" ? 1 : 0))
      : (answerOutcome === "pass" ? 4 : 0);

  return (
    <div ref={studyRootRef} className="study-gesture-root" onTouchStart={onStudyTouchStart} onTouchEnd={onStudyTouchEnd}>
      {gestureHint && (
        <div
          className={`study-gesture-pill ${gestureHint.dir}${gestureHint.ready ? " ready" : ""}`}
          style={{
            opacity: Math.min(1, 0.25 + gestureHint.progress * 0.75),
            transform:
              gestureHint.dir === "down"
                ? `translate(-50%, ${Math.round(gestureHint.progress * 26)}px) scale(${gestureHint.ready ? 1.04 : 0.94 + gestureHint.progress * 0.06})`
                : `translate(${Math.round(gestureHint.progress * 22)}px, -50%) scale(${gestureHint.ready ? 1.04 : 0.94 + gestureHint.progress * 0.06})`,
          }}
          aria-live="polite"
        >
          {gestureHint.dir === "down" ? (
            <>
              <IconSearch />
              <span>{gestureHint.ready ? "松手查词" : "下拉查词"}</span>
            </>
          ) : (
            <>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 20h9" />
                <path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z" />
              </svg>
              <span>{gestureHint.ready ? "松手拼写" : "右滑拼写"}</span>
            </>
          )}
        </div>
      )}
      <div className="study-top">
        <Link className="bubei-back-count" href="/home" aria-label="退出学习" title="返回首页">
          <span className="bubei-back-arrow">‹</span>
          {!inGroupSpell && <span className="count">{done}/{total}</span>}
        </Link>
        {inGroupSpell && (
          <div className="spell-dots-bar" aria-label={`拼写进度 ${spellPassed.filter(Boolean).length}/${spellQueue.length}`}>
            {spellQueue.map((it, i) => (
              <span
                key={it.wordId}
                className={
                  "spell-dot" +
                  (spellPassed[i] ? " done" : "") +
                  (i === spellIdx ? " cur" : "")
                }
              />
            ))}
          </div>
        )}
        <div className="study-top-actions">
          <SyncBadge />
          <button
            type="button"
            className="bubei-top-icon"
            title="快捷查词（快捷键 F / /，手势：下滑）"
            aria-keyshortcuts="F /"
            aria-label="快捷查词"
            onClick={openWordSearch}
          >
            <IconSearch />
          </button>
          {!(screen === "front" && task === "spell") && (
            <button
              type="button"
              className="bubei-top-icon"
              title="快速拼写（快捷键 S，手势：右滑）"
              aria-keyshortcuts="S"
              aria-label="快速拼写"
              disabled={busy}
              onClick={openQuickSpell}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 20h9" />
                <path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z" />
              </svg>
            </button>
          )}
          {!inGroupSpell && canUndo && (
            <button
              type="button"
              className={"bubei-top-icon bubei-top-undo" + (undoPop ? " pop" : "")}
              title="撤回上一词（Ctrl + Z / 长按「不认识」）"
              aria-keyshortcuts="Control+Z Meta+Z"
              aria-label="撤回上一词"
              onClick={triggerUndo}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M9 14L4 9l5-5" />
                <path d="M4 9h10.5a4.5 4.5 0 0 1 0 9H11" />
              </svg>
            </button>
          )}
          {inGroupSpell && (
            <button
              type="button"
              className="bubei-top-icon"
              style={{ width: "auto", padding: "4px 10px", fontSize: 13 }}
              onClick={() => {
                const pending = pendingSummaryRef.current;
                goSummary(pending?.nextPool ?? pool, pending?.nextDone ?? done, pending?.nextGoal ?? total);
              }}
            >跳过</button>
          )}
          <button
            type="button"
            className={"bubei-top-icon bubei-top-star" + (myWordIds.has(cur.wordId) ? " starred" : "") + (starPop ? " pop" : "")}
            title={myWordIds.has(cur.wordId) ? "已在我的生词（点击移出）" : "加入我的生词"}
            aria-label={myWordIds.has(cur.wordId) ? "移出我的生词" : "加入我的生词"}
            onClick={toggleStar}
          >
            <svg viewBox="0 0 24 24" fill={myWordIds.has(cur.wordId) ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
              <path d="M12 2.5l2.9 5.9 6.5.9-4.7 4.6 1.1 6.5L12 17.3l-5.8 3.1 1.1-6.5-4.7-4.6 6.5-.9L12 2.5z" />
            </svg>
          </button>
          <button
            type="button"
            className={"bubei-top-icon" + (masterFlash ? " master-pop" : "")}
            title="标为熟词（快捷键 Del）"
            aria-label="标为熟词"
            disabled={busy}
            onClick={triggerMaster}
          >熟</button>
        </div>
      </div>

      {screen === "front" ? (
        task === "spell" ? (
          <SpellCard
            key="spell-card"
            sound={sound}
            roundKey={`${cur.wordId}-${cur.stage}-${step}-${spellIdx}-${spellRound}`}
            item={displayItem ?? cur}
            accent={settings.accent}
            voice={settings.voice}
            hintZh={frontHintZh}
            onAdvance={advanceSpellInPlace}
            onInspectDetail={(firstTryPass) => showAnswer(firstTryPass ? "pass" : "fail")}
          />
        ) : task === "choice" || task === "listen" ? (
          <ChoiceCard
            key={`${cur.wordId}-${cur.stage}-${step}`}
            sound={sound}
            item={displayItem ?? cur}
            listenOnly={task === "listen"}
            accent={settings.accent}
            voice={settings.voice}
            onDone={(passed) => showAnswer(passed ? "pass" : "fail")}
          />
        ) : (
          <RecallCard
            key={`${cur.wordId}-${cur.stage}-${step}`}
            item={displayItem ?? cur}
            showExample={task === "context"}
            listenOnly={task === "blind"}
            accent={settings.accent}
            voice={settings.voice}
            onDone={(passed, usedHint, fastEasy) => {
              sound(passed ? "correct" : "retry");
              void showAnswer(passed ? "pass" : "fail", usedHint, !!fastEasy);
            }}
            onMaster={triggerMaster}
            canUndo={canUndo}
            onUndo={triggerUndo}
            examples={frontExamples}
            keywords={frontKeywords}
            exRef={frontExRef}
          />
        )
      ) : (
        <div id="answer">
          <main className="bubei-answer-wrap">
            {detailErr ? (
              <div className="center" style={{ padding: 24 }}>
                <p className="muted">{detailErr}</p>
                <button className="btn btn-secondary" onClick={() => { setDetailErr(""); setScreen("front"); }}>返回卡片</button>
              </div>
            ) : !detail || !shownDetail ? (
              <p className="muted" style={{ padding: "32px 0" }}>加载中…</p>
            ) : (
              <WordDetail
                detail={shownDetail}
                settings={settings}
                studyMode
                dots={answerDots}
                dotState={
                  answerOutcome === "fail"
                    ? "fail"
                    : answerOutcome === "master"
                      ? "master"
                      : (inGroupSpell || task === "spell")
                        ? "none"
                        : isFreshReviewPass
                          ? "review-pass"
                          : "normal"
                }
                exFromTop={exFromTop}
                autoPlayingEx={autoPlayingEx}
                fromListen={task === "listen" || task === "blind"}
                prevDifficulty={ratingBase.difficulty}
                onNoteChange={(note) => { const d = { ...(cache.current.get(detail.spelling) ?? detail), note }; cache.current.set(d.spelling, d); setDetail((latest) => latest?.id === d.id ? { ...latest, note } : latest); }}
                onReload={async () => { cache.current.delete(detail.spelling); const d = await fetchDetail(detail.spelling); if (alive.current && curRef.current?.spelling === d.spelling) setDetail(d); }}
              />
            )}
          </main>
          {detail && (
            <div className="rate-bar">
              <div className={"inner" + (answerOutcome === "fail" ? " single" : "")}>
                <LongPressActionBtn
                  className="rate-btn rate-know"
                  label="下一词"
                  holdLabel="松手标为熟词"
                  holdTone="master"
                  disabled={busy}
                  onTap={() => confirmAnswer(answerOutcome)}
                  onHold={triggerMaster}
                />
                {answerOutcome !== "fail" && (
                  <LongPressActionBtn
                    className="rate-btn rate-fuzzy"
                    label="记错了"
                    holdLabel="松手撤回上一词"
                    holdTone="undo"
                    holdEnabled={canUndo && !inGroupSpell}
                    disabled={busy}
                    onTap={markWrong}
                    onHold={triggerUndo}
                  />
                )}
              </div>
            </div>
          )}
        </div>
      )}
      {searchOpen && (
        <SearchPanel
          mode="app"
          ai={settings.aiProvider}
          inputRef={searchInputRef}
          onClose={() => setSearchOpen(false)}
        />
      )}
      {quickSpellOpen && (
        <div className="quick-spell-overlay" role="dialog" aria-modal="true" aria-label="快速拼写">
          <div className="quick-spell-top">
            <span className="quick-spell-title">快速拼写</span>
            <button
              type="button"
              className="bubei-top-icon"
              style={{ width: "auto", padding: "4px 12px", fontSize: 13 }}
              onClick={() => setQuickSpellOpen(false)}
            >关闭</button>
          </div>
          <SpellCard
            key={`quick-spell-${cur.wordId}-${quickSpellSeq}`}
            sound={sound}
            roundKey={`quick-${cur.wordId}-${quickSpellSeq}`}
            item={displayItem ?? cur}
            accent={settings.accent}
            voice={settings.voice}
            hintZh={frontHintZh || currentDetail?.view.core || ""}
            onAdvance={() => setQuickSpellOpen(false)}
            onInspectDetail={() => setQuickSpellOpen(false)}
          />
        </div>
      )}
    </div>
  );
}

function highlightZh(zh: string, keywords: string[]) {
  const kws = [...new Set(keywords)].sort((a, b) => b.length - a.length);
  for (const kw of kws) {
    const idx = zh.indexOf(kw);
    if (idx !== -1) {
      return (
        <>
          {zh.slice(0, idx)}
          <strong className="zh-hl">{kw}</strong>
          {zh.slice(idx + kw.length)}
        </>
      );
    }
  }
  return zh;
}

function shuffleChoices<T>(arr: T[]): T[] {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** 题型 1 & 3：看英文选中文 / 听音辨义（1:1 复刻 translation / optimise 截图） */
function ChoiceCard({
  sound,
  item,
  listenOnly,
  accent,
  voice,
  onDone,
}: {
  sound: (cue: StudySound) => void;
  item: Item;
  listenOnly: boolean;
  accent: "us" | "uk";
  voice: "female" | "male";
  onDone: (passed: boolean) => void;
}) {
  const vk = voiceKeyOf(accent, voice);
  const [wrongIdx, setWrongIdx] = useState<number[]>([]);
  const [revealedCorrect, setRevealedCorrect] = useState(false);
  const [solvedRight, setSolvedRight] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [peek, setPeek] = useState<string | null>(null);
  const [peekRect, setPeekRect] = useState<DOMRect | null>(null);
  const [collectFor, setCollectFor] = useState<CollectTarget | null>(null);
  const revealTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 每次出题都用 Fisher-Yates 重新洗牌，防止同一个词在多轮复习中固定在同一选项位置
  const [choices] = useState(() => shuffleChoices(item.choices ?? []));
  const activeDots = item.kind === "new" || item.lapsed ? item.stage : 2;
  const hasFailed = wrongIdx.length > 0;

  useEffect(() => () => { if (revealTimer.current) clearTimeout(revealTimer.current); }, []);

  const choose = useCallback((i: number, el?: HTMLElement | null) => {
    const c = choices[i];
    if (!c || solvedRight) return;

    // 已经翻红的错项：再次点击弹出快捷查词 WordPeek
    if (wrongIdx.includes(i)) {
      setPeek(c.word);
      setPeekRect(el?.getBoundingClientRect() ?? null);
      return;
    }

    if (c.correct) {
      // 如果之前已经选错过（答案已揭示），再次点正确项也弹快捷查词
      if (revealedCorrect) {
        setPeek(c.word);
        setPeekRect(el?.getBoundingClientRect() ?? null);
        return;
      }
      // 一次选对：展示 0.5 秒绿色变化（含对应英文内容）后再跳答案页
      if (!hasFailed) sound("correct");
      setSolvedRight(true);
      setRevealedCorrect(true);
      if (revealTimer.current) clearTimeout(revealTimer.current);
      revealTimer.current = setTimeout(() => {
        revealTimer.current = null;
        onDone(wrongIdx.length === 0);
      }, 500);
      return;
    }

    // 点中未选过的错误选项：读出选错的英文词 + 翻深酒红露出对应英文；首次选错后 550ms 柔和点亮正确项并停留当前页
    if (!hasFailed) sound("retry");
    speakWord(c.word, vk);
    setWrongIdx((prev) => [...prev, i]);
    if (!revealedCorrect && !revealTimer.current) {
      revealTimer.current = setTimeout(() => {
        setRevealedCorrect(true);
        revealTimer.current = null;
      }, 550);
    }
  }, [choices, solvedRight, wrongIdx, revealedCorrect, onDone, vk, sound, hasFailed]);

  const mountedAtRef = useRef(Date.now());
  useEffect(() => {
    mountedAtRef.current = Date.now();
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (solvedRight || e.repeat || e.altKey || e.ctrlKey || e.metaKey) return;
      if (Date.now() - mountedAtRef.current < 220) return;
      const t = e.target as HTMLElement;
      if (/INPUT|TEXTAREA/.test(t.tagName) || document.querySelector(".modal-backdrop.open")) return;
      if (e.key >= "1" && e.key <= "4") { e.preventDefault(); choose(Number(e.key) - 1); }
      else if (e.key === " ") { e.preventDefault(); onDone(false); }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [solvedRight, choose, onDone]);

  const replay = async () => {
    setPlaying(true);
    await speakWord(item.spelling, vk);
    setPlaying(false);
  };

  return (
    <div className="front choice-front">
      <div className="front-top">
        {listenOnly ? (
          <>
            <div className="bubei-listen-head">
              <button type="button" className={"bubei-listen-bar" + (playing ? " playing" : "")} onClick={replay} aria-label="播放发音">
                <span className="listen-ghost" aria-hidden>{item.display ?? item.spelling}</span>
                <span className="listen-ico"><IconSpeaker /></span>
              </button>
              <div className="bubei-dots" aria-hidden>
                <i className={activeDots >= 4 ? "on" : ""} />
                <i className={activeDots >= 3 ? "on" : ""} />
                <i className={activeDots >= 2 ? "on" : ""} />
                <i className={activeDots >= 1 ? "on" : ""} />
              </div>
            </div>
            <div className="phonetic-row" onClick={replay}>
              <span className="spk-ico"><IconSpeaker /></span>
              {item.phonetic && <span className="ipa">{accent === "uk" ? item.phonetic.uk : item.phonetic.us}</span>}
              <DifficultyBadge difficulty={item.progress?.difficulty} lapses={item.progress?.lapses} stability={item.progress?.stability} />
            </div>
          </>
        ) : (
          <>
            <div className="bubei-word-row">
              <div className="spelling-lg">{item.display ?? item.spelling}</div>
              <div className="bubei-dots" aria-hidden>
                <i className={activeDots >= 4 ? "on" : ""} />
                <i className={activeDots >= 3 ? "on" : ""} />
                <i className={activeDots >= 2 ? "on" : ""} />
                <i className={activeDots >= 1 ? "on" : ""} />
              </div>
            </div>
            <div className="phonetic-row" onClick={replay}>
              <span className="spk-ico"><IconSpeaker /></span>
              {item.phonetic && <span className="ipa">{accent === "uk" ? item.phonetic.uk : item.phonetic.us}</span>}
              <DifficultyBadge difficulty={item.progress?.difficulty} lapses={item.progress?.lapses} stability={item.progress?.stability} />
            </div>
          </>
        )}
        <p className="bubei-choice-sub">{listenOnly ? "先听发音回想词义再选择，想不起来「看答案」" : "先回想词义再选择，想不起来「看答案」"}</p>
      </div>

      <div className="bubei-choices">
        {choices.map((c, i) => {
          const isWrong = wrongIdx.includes(i);
          const isRevealedCorrect = revealedCorrect && c.correct;
          const isFlashCorrect = solvedRight && c.correct;
          const revealed = isWrong || isRevealedCorrect;
          let cls = "bubei-choice-card";
          if (isRevealedCorrect || isFlashCorrect) cls += " correct";
          else if (isWrong) cls += " wrong";
          return (
            <button
              key={i}
              type="button"
              className={cls}
              disabled={solvedRight}
              onClick={(e) => {
                if (Date.now() - mountedAtRef.current < 350) return;
                choose(i, e.currentTarget);
              }}
            >
              {revealed ? (
                <div className="choice-revealed">
                  <span className="choice-word">{c.word}</span>
                  <span className="choice-sub-zh">{c.pos ? `${c.pos} ` : ""}{c.zh}</span>
                </div>
              ) : (
                <div className="choice-main">
                  {c.pos && <span className="choice-pos">{c.pos}</span>}
                  <span className="choice-zh">{c.zh}</span>
                </div>
              )}
            </button>
          );
        })}
      </div>

      <div className="rate-bar">
        <div className="inner single">
          <button
            type="button"
            className={"rate-btn " + (hasFailed ? "rate-know" : "rate-fuzzy")}
            disabled={solvedRight}
            onClick={() => {
              if (Date.now() - mountedAtRef.current < 350) return;
              onDone(false);
            }}
          >{hasFailed ? "继续" : "看答案"}</button>
        </div>
      </div>

      <WordPeek
        word={peek}
        anchorRect={peekRect}
        accent={accent}
        voice={voice}
        onClose={() => { setPeek(null); setPeekRect(null); }}
        onCollect={(sp) => { setCollectFor({ spelling: sp }); }}
        autoSpeak={true}
      />
      <CollectModal target={collectFor} onClose={() => setCollectFor(null)} />
    </div>
  );
}

/** 题型 2 & 4：带例句语境回忆 / 无例句纯看词回忆 */
/**
 * 长按 0.45 秒触发按钮（轻点 = 正常操作；按住 0.45s 蓄满光条且手指仍在框内松手 = 触发长按动作；滑出框外立刻取消防后悔）
 */
function LongPressActionBtn({
  label,
  holdLabel,
  holdTone = "master",
  holdEnabled = true,
  className,
  disabled,
  onTap,
  onHold,
}: {
  label: string;
  holdLabel: string;
  holdTone?: "master" | "undo";
  holdEnabled?: boolean;
  className: string;
  disabled?: boolean;
  onTap: () => void;
  onHold: () => void;
}) {
  const [pressing, setPressing] = useState(false);
  const [armed, setArmed] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rectRef = useRef<DOMRect | null>(null);
  const activeRef = useRef(false);
  const armedRef = useRef(false);
  const cancelledRef = useRef(false);

  const clearTimer = () => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  useEffect(() => () => clearTimer(), []);

  const isInside = (x: number, y: number) => {
    const r = rectRef.current;
    if (!r) return false;
    const pad = 10;
    return x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad;
  };

  const reset = () => {
    clearTimer();
    activeRef.current = false;
    armedRef.current = false;
    setPressing(false);
    setArmed(false);
  };

  return (
    <button
      type="button"
      className={className + " lp-btn lp-" + holdTone + (pressing ? " lp-pressing" : "") + (armed ? " lp-armed" : "")}
      disabled={disabled}
      onContextMenu={(e) => e.preventDefault()}
      onPointerDown={(e) => {
        if (disabled || (e.pointerType === "mouse" && e.button !== 0)) return;
        rectRef.current = e.currentTarget.getBoundingClientRect();
        activeRef.current = true;
        armedRef.current = false;
        cancelledRef.current = false;
        setArmed(false);
        clearTimer();
        if (holdEnabled) {
          setPressing(true);
          timerRef.current = setTimeout(() => {
            timerRef.current = null;
            if (!activeRef.current || cancelledRef.current) return;
            armedRef.current = true;
            setArmed(true);
            if (typeof navigator !== "undefined" && "vibrate" in navigator) {
              try { navigator.vibrate(15); } catch { /* ignore */ }
            }
          }, 450);
        }
      }}
      onPointerMove={(e) => {
        if (!activeRef.current) return;
        if (!isInside(e.clientX, e.clientY)) {
          cancelledRef.current = true;
          reset();
        }
      }}
      onPointerUp={(e) => {
        if (!activeRef.current) return;
        // 阻断移动端 pointerup 之后在同一坐标补发的合成 click，防止穿透点中下一词底部的「看答案」按钮
        if (e.pointerType !== "mouse") e.preventDefault();
        const inside = isInside(e.clientX, e.clientY);
        const wasArmed = armedRef.current;
        const wasCancelled = cancelledRef.current;
        reset();
        if (!inside || wasCancelled) return;
        if (wasArmed && holdEnabled) {
          if (typeof navigator !== "undefined" && "vibrate" in navigator) {
            try { navigator.vibrate([12, 30, 18]); } catch { /* ignore */ }
          }
          onHold();
        } else {
          onTap();
        }
      }}
      onTouchEnd={(e) => {
        // iOS/Android 浏览器仅在 touchend 调用 preventDefault 才能 100% 取消后续 Ghost Click
        if (!disabled) e.preventDefault();
      }}
      onPointerCancel={() => {
        cancelledRef.current = true;
        reset();
      }}
      onKeyDown={(e) => {
        if (e.altKey || e.ctrlKey || e.metaKey || e.repeat) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          e.stopPropagation();
          if (!disabled) onTap();
        }
      }}
    >
      <span className="lp-fill" aria-hidden />
      <span className="lp-label">{armed ? holdLabel : label}</span>
    </button>
  );
}

function RecallCard({
  item,
  showExample,
  listenOnly = false,
  accent,
  voice,
  onDone,
  onMaster,
  canUndo,
  onUndo,
  examples,
  keywords,
  exRef,
}: {
  item: Item;
  showExample: boolean;
  listenOnly?: boolean;
  accent: "us" | "uk";
  voice: "female" | "male";
  onDone: (passed: boolean, usedHint: boolean, fastEasy?: boolean) => void;
  onMaster: () => void;
  canUndo: boolean;
  onUndo: () => void;
  examples: Array<{ en: string; zh?: string }>;
  keywords: string[];
  exRef: React.MutableRefObject<HTMLDivElement | null>;
}) {
  const usedHintRef = useRef(false);
  const vk = voiceKeyOf(accent, voice);
  const showDots = item.kind === "new" || !!item.lapsed;
  const activeDots = item.stage;
  const [maskTip, setMaskTip] = useState(false);
  const [showHintZh, setShowHintZh] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const [playing, setPlaying] = useState(false);
  const hasHint = listenOnly || (showExample && !!examples[0]?.zh);
  const toggleHint = useCallback(() => {
    usedHintRef.current = true;
    if (listenOnly) setRevealed((v) => !v);
    else setShowHintZh((v) => !v);
  }, [listenOnly]);
  useHintShortcut(hasHint, toggleHint);
  const [playingEx, setPlayingEx] = useState(false);
  const [peek, setPeek] = useState<string | null>(null);
  const [peekRect, setPeekRect] = useState<DOMRect | null>(null);
  const [collectFor, setCollectFor] = useState<CollectTarget | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onPick = useCallback((base: string, rect?: DOMRect) => { setPeek(base); setPeekRect(rect ?? null); }, []);

  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);

  const replay = async (e?: React.MouseEvent) => {
    e?.stopPropagation();
    setPlaying(true);
    await speakWord(item.spelling, vk);
    setPlaying(false);
  };

  const mountedAtRef = useRef(Date.now());
  useEffect(() => {
    mountedAtRef.current = Date.now();
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.repeat || e.altKey || e.ctrlKey || e.metaKey) return;
      if (Date.now() - mountedAtRef.current < 220) return;
      const t = e.target as HTMLElement;
      if (/INPUT|TEXTAREA/.test(t.tagName) || document.querySelector(".modal-backdrop.open")) return;
      const k = e.key.toLowerCase();
      if (k === "q") { e.preventDefault(); onDone(true, usedHintRef.current, !usedHintRef.current && Date.now() - mountedAtRef.current <= 1500); }
      else if (k === "e" || e.key === "2") { e.preventDefault(); onDone(false, usedHintRef.current, false); }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onDone]);

  const triggerMaskTip = (e: React.MouseEvent) => {
    e.stopPropagation();
    setMaskTip(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => { setMaskTip(false); timerRef.current = null; }, 5000);
  };

  const firstEx = showExample ? examples[0] : undefined;
  const cleanFrontEn = (s: string) => s.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s*\([^)]*\)/g, "").replace(/\s{2,}/g, " ").trim();
  const playFrontEx = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if ((e.target as HTMLElement).closest(".w")) return;
    if (!firstEx) return;
    setPlayingEx(true);
    await speakSentence(cleanFrontEn(firstEx.en), vk);
    setPlayingEx(false);
  };

  const dotsEl = showDots && (
    <div className="bubei-dots" aria-hidden>
      <i className={activeDots >= 4 ? "on" : ""} />
      <i className={activeDots >= 3 ? "on" : ""} />
      <i className={activeDots >= 2 ? "on" : ""} />
      <i className={activeDots >= 1 ? "on" : ""} />
    </div>
  );

  return (
    <PickCtx.Provider value={onPick}>
    <div className="front" onClick={triggerMaskTip}>
      <div className="front-top">
        {listenOnly && !revealed ? (
          <div className="bubei-listen-head">
            <button
              type="button"
              className={"bubei-listen-bar" + (playing ? " playing" : "")}
              onClick={replay}
              aria-label="播放发音"
            >
              <span className="listen-ghost" aria-hidden>{item.display ?? item.spelling}</span>
              <span className="listen-ico"><IconSpeaker /></span>
            </button>
            {dotsEl}
          </div>
        ) : (
          <div className="bubei-word-row">
            <div className="spelling-lg">{item.display ?? item.spelling}</div>
            {dotsEl}
          </div>
        )}
        <div className="phonetic-row" onClick={replay}>
          <span className="spk-ico"><IconSpeaker /></span>
          {item.phonetic && <span className="ipa">{accent === "uk" ? item.phonetic.uk : item.phonetic.us}</span>}
          <DifficultyBadge difficulty={item.progress?.difficulty} lapses={item.progress?.lapses} stability={item.progress?.stability} />
        </div>
        <div className="bubei-mask-bars" onClick={triggerMaskTip}>
          {maskTip ? (
            <div className="bubei-mask-tip">选择是否认识后即显示释义</div>
          ) : (
            <>
              <div className="mask-bar lg" />
              <div className="mask-bar sm" />
            </>
          )}
        </div>
      </div>

      {firstEx && (
        <div ref={exRef} className={"front-examples" + (playingEx ? " playing" : "")} onClick={playFrontEx}>
          {playingEx && (
            <span className="ex-wave" aria-hidden>
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                <path className="w1" d="M4.5 5.5a3.5 3.5 0 0 1 0 5" />
                <path className="w2" d="M7.8 3.2a6.8 6.8 0 0 1 0 9.6" />
              </svg>
            </span>
          )}
          <div className="example">
            <div className="ex-body">
              <div className="en"><WordTokens text={cleanFrontEn(firstEx.en)} headword={item.spelling} /></div>
              {firstEx.zh && (
                <div className={"ex-zh-collapse" + (showHintZh ? " open" : "")}>
                  <div><div className="zh">{highlightZh(firstEx.zh, keywords)}</div></div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      <div className="front-hint">
        {hasHint && <HintButton shown={listenOnly ? revealed : showHintZh} onToggle={toggleHint} />}
      </div>

      <div className="rate-bar" onClick={(e) => e.stopPropagation()}>
        <div className="inner">
          <LongPressActionBtn className="rate-btn rate-know" label="认识" holdLabel="松手标为熟词" holdTone="master" onTap={() => onDone(true, usedHintRef.current, !usedHintRef.current && Date.now() - mountedAtRef.current <= 1500)} onHold={onMaster} />
          <LongPressActionBtn className="rate-btn rate-fuzzy" label="不认识" holdLabel="松手撤回上一词" holdTone="undo" holdEnabled={canUndo} onTap={() => onDone(false, usedHintRef.current, false)} onHold={onUndo} />
        </div>
      </div>

      <WordPeek
        word={peek}
        anchorRect={peekRect}
        accent={accent}
        voice={voice}
        onClose={() => { setPeek(null); setPeekRect(null); }}
        onCollect={(sp) => { setCollectFor({ spelling: sp }); }}
        autoSpeak={true}
      />
      <CollectModal target={collectFor} onClose={() => setCollectFor(null)} />
    </div>
    </PickCtx.Provider>
  );
}

/** 标准化拼写：忽略大小写、空格及连字符/撇号等特殊符号 */
function normalizeSpell(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** 轻量音节切分（用于正确拼写展示 in·cen·tive） */
function splitSpellSyllables(word: string): string {
  const clean = word.trim();
  if (!/^[a-zA-Z]{5,}$/.test(clean)) return clean;
  const parts: string[] = [];
  let rest = clean;
  const vowels = /[aeiouy]/i;
  while (rest.length > 3) {
    const m = rest.match(/^([^aeiouy]*[aeiouy]+(?:[^aeiouy](?=[^aeiouy]))?)(.+)$/i);
    if (!m || !vowels.test(m[2]) || m[2].length < 2) break;
    parts.push(m[1]);
    rest = m[2];
  }
  parts.push(rest);
  return parts.length > 1 ? parts.join("·") : clean;
}

type DiffChar = { ch: string; state: "ok" | "wrong" | "extra" };

/** 动态逐字母对比：匹配=青绿(ok)，替换错字=玫红(wrong)，溢出多打=橙黄(extra) */
function diffSpelling(input: string, target: string): DiffChar[] {
  const a = input.trim();
  const normTarget = normalizeSpell(target);
  const out: DiffChar[] = [];
  let ti = 0;
  for (let i = 0; i < a.length; i++) {
    const ch = a[i];
    if (!/[a-z0-9]/i.test(ch)) {
      out.push({ ch, state: "ok" });
      continue;
    }
    if (ti >= normTarget.length) {
      out.push({ ch, state: "extra" });
    } else if (ch.toLowerCase() === normTarget[ti]) {
      out.push({ ch, state: "ok" });
      ti++;
    } else {
      out.push({ ch, state: "wrong" });
      ti++;
    }
  }
  return out;
}

/** 低困难值复习 / 新词整组拼写巩固：
 * - 手机使用网址输入类型，向浏览器与输入法请求英文键盘；关闭纠错、补全与拼写检查
 * - 右 Shift 快捷显隐中文提示；去掉音标灰底；回车提交
 * - 拼错时按字母分层高亮（对=青绿、错=玫红、多余=橙黄）并在旁显示正确拼写，再次敲键立即清空重拼
 * - 拼对不变绿，直接平滑过渡到详情页（且仅首次一次拼对算通过，否则留在下一轮循环）
 */
function SpellCard({
  sound,
  roundKey,
  item,
  accent,
  voice,
  hintZh,
  onAdvance,
  onInspectDetail,
}: {
  sound: (cue: StudySound) => void;
  roundKey: string;
  item: Item;
  accent: "us" | "uk";
  voice: "female" | "male";
  hintZh: string;
  onAdvance: (firstTryPass: boolean) => void;
  onInspectDetail: (firstTryPass: boolean) => void;
}) {
  const vk = voiceKeyOf(accent, voice);
  const target = item.display ?? item.spelling;
  const [val, setVal] = useState("");
  const [wrongDiff, setWrongDiff] = useState<DiffChar[] | null>(null);
  const [solved, setSolved] = useState(false);
  const [showHint, setShowHint] = useState(false);
  const [isTouch, setIsTouch] = useState(false);
  const hadErrorRef = useRef(false);
  const valRef = useRef(val);
  valRef.current = val;
  const wrongDiffRef = useRef(wrongDiff);
  wrongDiffRef.current = wrongDiff;
  const solvedRef = useRef(solved);
  solvedRef.current = solved;
  const shiftRightDownRef = useRef(false);
  const shiftRightUsedComboRef = useRef(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (typeof window !== "undefined") {
      setIsTouch(window.matchMedia("(pointer: coarse)").matches);
    }
  }, []);

  const replay = useCallback(() => {
    speakWord(item.spelling, vk);
  }, [item.spelling, vk]);

  // 切词时原地重置状态但不卸载组件，保持手机软键盘全程不收起
  useEffect(() => {
    setVal("");
    setWrongDiff(null);
    setSolved(false);
    setShowHint(false);
    hadErrorRef.current = false;
    replay();
    if (isTouch) {
      const t = setTimeout(() => inputRef.current?.focus(), 30);
      return () => clearTimeout(t);
    }
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  }, [roundKey, replay, isTouch]);

  const submitValue = useCallback((rawVal: string) => {
    if (solvedRef.current) {
      onAdvance(!hadErrorRef.current);
      if (isTouch) inputRef.current?.focus();
      return;
    }
    const normIn = normalizeSpell(rawVal);
    const normTarget = normalizeSpell(target);
    if (!normIn) {
      replay();
      if (isTouch) inputRef.current?.focus();
      return;
    }
    sound(normIn === normTarget ? "correct" : "retry");
    if (normIn === normTarget) {
      setWrongDiff(null);
      setSolved(true);
      replay();
      if (isTouch) inputRef.current?.focus();
    } else {
      hadErrorRef.current = true;
      setWrongDiff(diffSpelling(rawVal, target));
      replay();
      if (isTouch) inputRef.current?.focus();
    }
  }, [target, replay, isTouch, onAdvance, sound]);

  const submit = useCallback(() => submitValue(valRef.current), [submitValue]);

  // 全局硬件键码监听：
  // 1) 右 Shift 单击松开（keyup）稳定切换中文提示，兼容 Windows 输入法
  // 2) 桌面端直接用物理 e.code (KeyA..KeyZ / Space / Minus / Quote / Backspace / Enter) 拼写，100% 免疫中文输入法
  // 3) 拼对亮绿后，回车或空格直接切下一词
  useEffect(() => {
    const codeToChar = (e: KeyboardEvent): string | null => {
      if (e.code.startsWith("Key") && e.code.length === 4) {
        return e.code[3].toLowerCase();
      }
      if (e.code.startsWith("Digit") && e.code.length === 6) {
        return e.code[5];
      }
      if (e.code === "Space") return " ";
      if (e.code === "Minus") return "-";
      if (e.code === "Quote") return "'";
      return null;
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (document.querySelector(".modal-backdrop.open")) return;
      if ((e.code === "Tab" || e.key === "Tab") && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && !solved && hintZh) {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) setShowHint((v) => !v);
        return;
      }
      if (e.key === "Shift" || e.code === "ShiftRight" || e.code === "ShiftLeft") {
        if (!e.repeat) {
          shiftRightDownRef.current = true;
          shiftRightUsedComboRef.current = false;
        }
        return;
      }
      if (shiftRightDownRef.current) {
        shiftRightUsedComboRef.current = true;
      }

      if (isTouch) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      if (e.key === "Enter" || e.code === "Enter" || e.code === "NumpadEnter") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (!e.repeat) submit();
        return;
      }
      if (solvedRef.current) {
        if (e.code === "Space" || e.key === " ") {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
          if (!e.repeat) submit();
        }
        return;
      }
      if (e.key === "Backspace" || e.code === "Backspace") {
        e.preventDefault();
        e.stopPropagation();
        if (wrongDiffRef.current) {
          setWrongDiff(null);
          setVal("");
        } else {
          setVal((prev) => prev.slice(0, -1));
        }
        return;
      }
      const ch = codeToChar(e);
      if (ch !== null) {
        e.preventDefault();
        e.stopPropagation();
        if (wrongDiffRef.current) {
          setWrongDiff(null);
          setVal(ch);
        } else {
          setVal((prev) => prev + ch);
        }
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === "Shift" || e.code === "ShiftRight" || e.code === "ShiftLeft") {
        if (shiftRightDownRef.current && !shiftRightUsedComboRef.current) {
          e.preventDefault();
          e.stopPropagation();
          setShowHint((v) => !v);
        }
        shiftRightDownRef.current = false;
        shiftRightUsedComboRef.current = false;
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
    };
  }, [isTouch, submit, solved, hintZh]);

  const sanitizeAscii = (s: string) => s.replace(/[^a-zA-Z0-9\s'-]/g, "");

  const handleChange = (nextRaw: string) => {
    if (solvedRef.current) return;
    const nextVal = sanitizeAscii(nextRaw);
    if (wrongDiff) {
      const added = nextVal.length > val.length ? nextVal.slice(val.length) : "";
      setWrongDiff(null);
      setVal(added);
      return;
    }
    setVal(nextVal);
  };

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      submit();
      return;
    }
    if (solvedRef.current) {
      e.preventDefault();
      return;
    }
    if (wrongDiff && /^[a-zA-Z0-9\s'-]$/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      setWrongDiff(null);
      setVal(e.key);
      return;
    }
    if (wrongDiff && e.key === "Backspace") {
      e.preventDefault();
      setWrongDiff(null);
      setVal("");
    }
  };

  const ipa = item.phonetic ? (accent === "uk" ? item.phonetic.uk : item.phonetic.us) : "";
  const formattedTarget = splitSpellSyllables(target);

  return (
    <div className="front" onClick={() => { if (isTouch) inputRef.current?.focus(); }}>
      <div className="front-top spell-top">
        <div className="spell-stage-row">
          {solved ? (
            <button
              type="button"
              className="spell-ok-word spell-ok-btn"
              onClick={(e) => { e.stopPropagation(); onInspectDetail(!hadErrorRef.current); }}
              title="点击查看完整词条详情"
            >
              {formattedTarget}
            </button>
          ) : wrongDiff ? (
            <div className="spell-diff-wrap">
              <div className="spell-diff-attempt">
                {wrongDiff.map((c, i) => (
                  <span key={i} className={`spell-ch-${c.state}`}>{c.ch}</span>
                ))}
              </div>
              <div className="spell-diff-answer">{formattedTarget}</div>
            </div>
          ) : (
            <div className="spell-virtual-input">
              {val ? (
                <>
                  <span>{val}</span>
                  <span className="spell-caret" aria-hidden />
                </>
              ) : (
                <>
                  <span className="spell-caret" aria-hidden />
                  <span className="spell-placeholder">{isTouch ? "轻点输入拼写，回车确认" : "直接敲键盘拼写，回车确认"}</span>
                </>
              )}
            </div>
          )}
          {isTouch && (
            <input
              ref={inputRef}
              type="password"
              name="voca-spell-no-autofill"
              enterKeyHint={solved ? "next" : "done"}
              lang="en"
              className="spell-input spell-input-ghost"
              value={val}
              onChange={(e) => handleChange(e.target.value)}
              onKeyDown={handleInputKeyDown}
              aria-label="输入拼写"
              autoComplete="new-password"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              data-1p-ignore="true"
              data-lpignore="true"
              data-form-type="other"
            />
          )}
        </div>

        <div className="bubei-ipa-row spell-meta-row">
          <button
            type="button"
            className="spell-ipa-btn"
            onClick={(e) => { e.stopPropagation(); replay(); if (isTouch) inputRef.current?.focus(); }}
            aria-label="播放发音"
          >
            <span className="spk-ico"><IconSpeaker /></span>
            {ipa && <span className="ipa">{ipa}</span>}
          </button>
          {!solved && hintZh && (
            <button
              type="button"
              className={"spell-bulb-btn" + (showHint ? " on" : "")}
              onClick={(e) => { e.stopPropagation(); setShowHint((v) => !v); if (isTouch) inputRef.current?.focus(); }}
              title={showHint ? "隐藏中文提示（Shift / Tab）" : "显示中文提示（Shift / Tab）"}
              aria-label="中文释义提醒"
            >
              <IconTap />
              <span>{showHint ? "隐藏释义" : "中文提示"}</span>
            </button>
          )}
          {solved && (
            <button
              type="button"
              className="spell-detail-link"
              onClick={(e) => { e.stopPropagation(); onInspectDetail(!hadErrorRef.current); }}
            >
              查看详情 ›
            </button>
          )}
        </div>

        {(solved || showHint) && hintZh && (
          <div className={"spell-hint-zh" + (solved ? " solved" : "")}>
            <div>{hintZh}</div>
            {solved && <div className="spell-next-tip">再按回车下一词</div>}
          </div>
        )}
      </div>

      <div className="spell-bottom-bar" onClick={(e) => e.stopPropagation()}>
        <button
          type="button"
          className="spell-circle-btn"
          aria-label="清空输入"
          onClick={() => {
            if (solved) { onInspectDetail(!hadErrorRef.current); return; }
            setWrongDiff(null);
            setVal("");
            if (isTouch) inputRef.current?.focus();
          }}
        >{solved ? "详" : "✕"}</button>
        <button
          type="button"
          className="spell-circle-btn primary"
          aria-label={solved ? "下一词" : "确认拼写"}
          onClick={submit}
        >{solved ? "→" : "✓"}</button>
      </div>
    </div>
  );
}

export default function StudyPage() {
  const [sessionKey, setSessionKey] = useState(0);
  return <Suspense><StudySession key={sessionKey} onRestart={() => setSessionKey((n) => n + 1)} /></Suspense>;
}
