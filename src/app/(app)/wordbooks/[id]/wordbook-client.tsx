"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { useRouter } from "next/navigation";
import AppShell from "@/components/AppShell";
import Pie from "@/components/Pie";
import { IconArrowUp, IconChevron, IconDownload, IconSearch, IconSpeaker } from "@/components/Icons";
import QuickFilterModal from "@/components/QuickFilterModal";
import ExportModal from "@/components/ExportModal";
import type { ExportWordItem } from "@/lib/client/word-export";
import { useToast } from "@/components/Toast";
import { useWordOverlay } from "@/components/WordOverlay";
import Dropdown from "@/components/Dropdown";
import { api, localToday } from "@/lib/client/api";
import { speakWordAndDef, voiceKeyOf, type VoiceKey } from "@/lib/client/speech";
import { useMe } from "@/lib/client/useMe";
import { isPopNavigation } from "@/lib/client/nav";
import { onWordChanged } from "@/lib/client/word-events";
import type { ListRow } from "@/lib/study";
import type { RateResult } from "@/lib/scheduler";
import { deriveStatus } from "@/lib/status";
import { getSwr, setSwr, invalidateSwr } from "@/lib/client/swr-store";
import "./wordbook.css";

type Book = { id: string; name: string; type: "builtin" | "import" | "custom"; wordCount: number; learned: number; mastered: number; isCurrent: boolean; ownProgress?: boolean };
type ListResp = { rows: ListRow[]; total: number; counts: Record<string, number>; nextCursor: number | null };
const FILTERS = [["all", "全部"], ["leech", "顽固"], ["new", "未开始"], ["learning", "学习中"], ["mastered", "已掌握"]] as const;
const SORT_OPTIONS = [{ value: "order", label: "按添加顺序" }, { value: "difficulty", label: "按难度" }, { value: "alpha", label: "按字母" }, { value: "freq", label: "按词频" }, { value: "due", label: "按下次复习时间" }, { value: "random", label: "随机" }];
/** 随机排序的种子编码在排序值里（random:<种子>）：翻页和后退还原都要按同一种子才不会错位；
 *  每次选「随机」都换一个种子，也就是重新洗一次牌 */
const newRandomSort = () => `random:${Math.random().toString(36).slice(2, 10)}`;
const isRandom = (v: string) => v.startsWith("random:");
/** 倒序：排序值加 -desc 后缀（order-desc / alpha-desc / freq-desc / due-desc）；随机没有倒序 */
const isDesc = (v: string) => v.endsWith("-desc");
const sortKey = (v: string) => (isRandom(v) ? "random" : isDesc(v) ? v.slice(0, -5) : v);
/** 换排序方式时保留当前的正 / 倒序 */
const withDir = (key: string, desc: boolean) => (key === "random" ? newRandomSort() : desc ? `${key}-desc` : key);
/** 列表显示模式：both 英文 + 释义 / en 隐藏释义 / zh 隐藏英文（被隐藏的一侧加模糊遮罩，点击显示） */
type ListMode = "both" | "en" | "zh";
const MODES: Array<[ListMode, string]> = [["both", "英文 + 释义"], ["en", "隐藏释义"], ["zh", "隐藏英文"]];
type ListAct = Extract<RateResult, "reset" | "master">;
type RowAct = ListAct | "delete";
type Opt = { o: "cancel" | RowAct; label: string; sub: string };
const OPTS: Opt[] = [
  { o: "cancel", label: "取消", sub: "" },
  { o: "reset", label: "重新记", sub: "按新词重背" },
  { o: "master", label: "已掌握", sub: "不再出现" },
];
const CUSTOM_OPTS: Opt[] = [...OPTS, { o: "delete", label: "删除", sub: "从词库删" }];
/** 操作先在本地生效，UNDO_MS 内可撤销，到时才提交服务端 */
const UNDO_MS = 5000;
/** 向下滚过这么多像素就在右下角显示「回到顶部」：一屏的三分之一左右，不会一动就跳出来 */
const TOP_BTN_AT = 300;
/** 长按进入多选 */
const LONG_PRESS_MS = 500;
/**
 * 横向拖过这么多像素才算「拖到了按钮上」：按下的地方本来就压着某个按钮，轻轻一碰不该算数。
 * 只要拖够过一次就一直算数：拖开再拖回按下点附近，卡片压着哪个按钮就是哪个——
 * 不然按下点左右各 20px 是死区，压在那儿的按钮有一段怎么都点不亮、松手也不执行
 */
const DRAG_MIN = 20;
/** 松手后卡片飞向按钮（或飞回原位）的时长，与 wordbook.css 里的过渡一致 */
const DROP_MS = 180;
/** 每次加载的行数；滚动到底自动加载下一批 */
const PAGE = 100;
/** 接口允许的单次上限（route.ts 的 zod 校验），一次补齐多页时别越界 */
const MAX_LIMIT = 1000;
/**
 * 每个词库的浏览状态：筛选、搜索、排序、已加载行数、滚动位置。
 * 进单词详情再返回时按它还原（模块级、整页刷新即清空：刷新后本来也没有可还原的历史滚动位置）。
 */
type ListView = { filter: string; q: string; sort: string; loaded: number; scrollY: number };
const viewCache = new Map<string, ListView>();
const ACT_PROGRESS: Record<ListAct, "new" | "mastered"> = { reset: "new", master: "mastered" };
const actMessage = (act: RowAct, n: number) => act === "delete" ? (n > 1 ? `已从本词库删除 ${n} 个词` : "已从本词库删除")
  : n > 1 ? `已把 ${n} 个词${act === "reset" ? "重新记" : "标记为已掌握"}`
  : act === "master" ? "已标记为已掌握，不再出现在学习中" : "已重新记：按新词重新开始";
type Pending = { ids: string[]; act: RowAct; rows: ListRow[]; data: ListResp | null; timer: ReturnType<typeof setTimeout> };
/** 服务端 rate-batch 与删词接口单次上限都是 500，超过要切片提交（审计 F053） */
const BATCH_MAX = 500;
const chunk = <T,>(a: T[], n: number) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));
/** 提交队列与离开页面时的 keepalive 共用同一组请求。 */
const pendingRequests = (p: Pending, bookId: string): Array<{ url: string; method: "POST" | "DELETE"; body: unknown }> => p.act === "delete"
    ? chunk(p.ids, BATCH_MAX).map((ids) => ({ url: `/api/wordbooks/${bookId}/words`, method: "DELETE" as const, body: { wordIds: ids } }))
    : chunk(p.ids, BATCH_MAX).map((ids) => ({ url: "/api/study/rate-batch", method: "POST" as const, body: { wordIds: ids, result: p.act, date: localToday(), wordbookId: bookId } }));

export default function WordbookClient({ id, initialBook, initialError = "" }: { id: string; initialBook: Book | null; initialBookmark?: unknown; initialError?: string }) {
  const router = useRouter();
  const overlay = useWordOverlay();
  const { toast, hideToast } = useToast();
  const { me, settings, update } = useMe();
  const [book, setBook] = useState<Book | null>(() => getSwr<Book>(`wordbook:${id}`, me?.id) ?? initialBook);
  const [loadErr, setLoadErr] = useState(initialError);
  const [data, setData] = useState<ListResp | null>(null);
  const [rows, setRows] = useState<ListRow[]>([]);
  // 浏览器后退回到本页时，用上次记下的浏览状态开局；从别处点进来照常是默认筛选、从头看起
  const [restore] = useState<ListView | null>(() => (isPopNavigation() ? viewCache.get(id) ?? null : null));
  const restoreRef = useRef(restore);
  const [filter, setFilter] = useState(restore?.filter ?? "all");
  const [q, setQ] = useState(restore?.q ?? "");
  const [sort, setSort] = useState(restore?.sort ?? "order");
  const [mode, setMode] = useState<ListMode>("both");
  const [showTop, setShowTop] = useState(false);
  const [addInput, setAddInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [qfOpen, setQfOpen] = useState(false);
  const [exportData, setExportData] = useState<{ title: string; words: ExportWordItem[] } | null>(null);
  function openExport() {
    if (!selectMode) {
      setSelectMode(true);
      toast("请勾选要导出的单词，再点击底部「导出已选」");
      return;
    }
    const list = rows.filter((r) => selected.has(r.id));
    if (!list.length) {
      toast("请勾选要导出的单词，再点击底部「导出已选」");
      return;
    }
    setExportData({
      title: (book?.name ?? "词库") + " · 已选单词",
      words: list.map((r) => ({
        spelling: r.spelling, display: r.display, phonetic: r.phonetic, pos: r.pos, def: r.def,
        status: r.status, difficulty: r.difficulty, lapses: r.lapses, isLeech: r.isLeech,
      })),
    });
  }
  // 最新的行与统计（供撤销快照与本地更新用，避免闭包里的旧值）
  const rowsRef = useRef<ListRow[]>([]);
  const dataRef = useRef<ListResp | null>(null);
  const pending = useRef<Pending | null>(null);
  /** 串行提交队列：一批接一批地发，互不覆盖 */
  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const loadingMoreRef = useRef(false);
  const moreRef = useRef<HTMLDivElement>(null);
  useEffect(() => { setMode(settings.listMode); }, [settings.listMode]);

  const setRowsSync = (next: ListRow[]) => { rowsRef.current = next; setRows(next); };
  const setDataSync = (next: ListResp | null) => { dataRef.current = next; setData(next); };
  const loadBook = useCallback(() => api<Book>(`/api/wordbooks/${id}`).then((b) => { setBook(b); setSwr(`wordbook:${id}`, b, me?.id); setLoadErr(""); }).catch((e) => { setLoadErr((e as Error).message || "词库加载失败"); toast((e as Error).message); }), [id, toast, me?.id]);
  const fetchList = useCallback((cursor = 0, append = false, limit = PAGE) => {
    const u = new URLSearchParams({ status: filter, q, sort, cursor: String(cursor), limit: String(Math.min(MAX_LIMIT, limit)) });
    return api<ListResp>(`/api/wordbooks/${id}/words?${u}`).then((r) => {
      const have = new Set(rowsRef.current.map((x) => x.id));
      const next = append ? [...rowsRef.current, ...r.rows.filter((x) => !have.has(x.id))] : r.rows;
      rowsRef.current = next; setRows(next); dataRef.current = r; setData(r);
      if (!append) setSelected((prev) => new Set([...prev].filter((w) => next.some((x) => x.id === w))));
    }).catch((e) => toast((e as Error).message));
  }, [id, filter, q, sort, toast]);
  /** 重新拉取当前这个窗口里已加载的行（轮询、出错后同步用），不打断滚动位置 */
  const refresh = useCallback(() => {
    const loaded = dataRef.current?.nextCursor ?? rowsRef.current.length;
    return fetchList(0, false, Math.max(PAGE, loaded));
  }, [fetchList]);
  const invalidateProgress = useCallback(() => {
    invalidateSwr("home:today", me?.id);
    invalidateSwr("wordbooks:list", me?.id);
    invalidateSwr(`wordbook:${id}`, me?.id);
  }, [id, me?.id]);
  const commit = useCallback(async (p: Pending) => {
    try {
      for (const { url, method, body } of pendingRequests(p, id)) {
        await api(url, { method, json: body });
      }
      invalidateProgress();
      loadBook();
    } catch (e) { toast(`操作没有保存：${(e as Error).message}`); await refresh(); }
  }, [id, refresh, loadBook, toast, invalidateProgress]);
  /**
   * 把一批待定操作交给串行提交队列：不等网络返回就返回，调用方可以立刻接着操作。
   * 原来 doAct 里 await flush() 期间的新操作会被随后的赋值覆盖、永远提交不上去（审计 F051）。
   */
  const enqueue = useCallback((p: Pending) => {
    clearTimeout(p.timer);
    // 提交后必须关掉那条带「撤销」的 toast：留着的话点它什么都不会发生（审计 F052）
    hideToast();
    queueRef.current = queueRef.current.then(() => commit(p));
    return queueRef.current;
  }, [commit, hideToast]);
  /** 有待定操作就立即提交并等队列排空（切换筛选、翻页、离开页面前调用） */
  const flush = useCallback(() => {
    const p = pending.current;
    if (p) { pending.current = null; enqueue(p); }
    return queueRef.current;
  }, [enqueue]);
  const loadList = useCallback(async (cursor = 0, append = false, limit = PAGE) => { await flush(); return fetchList(cursor, append, limit); }, [flush, fetchList]);
  useEffect(() => { if (!initialBook) loadBook(); }, [initialBook, loadBook]);
  // 后退回来的第一次加载要一次补齐上次已加载的行数，否则滚不回原来的位置。
  useEffect(() => {
    const t = setTimeout(() => {
      const r = restoreRef.current;
      return loadList(0, false, Math.max(PAGE, r?.loaded ?? 0));
    }, q ? 250 : 0);
    return () => clearTimeout(t);
  }, [loadList, q]);
  // 行渲染出来、页面够高了再滚回去；只做一次
  useEffect(() => {
    const r = restoreRef.current;
    if (!r || !rows.length) return;
    restoreRef.current = null;
    window.scrollTo(0, r.scrollY);
  }, [rows]);
  // 右下角「回到顶部」：向下滚过一段就出现。单独一个 effect、依赖为空，
  // 不跟着筛选与行数变化反复解绑重绑监听
  useEffect(() => {
    const onScroll = () => setShowTop(window.scrollY > TOP_BTN_AT);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);
  /** 记下浏览状态供返回时还原：筛选等变化时换一份快照，滚动时就地更新位置 */
  useEffect(() => {
    // 已加载的行数同 refresh：按服务端给的 nextCursor 推，本地改状态删掉的行不影响
    const v: ListView = { filter, q, sort, loaded: data?.nextCursor ?? rows.length, scrollY: window.scrollY };
    viewCache.set(id, v);
    const onScroll = () => { v.scrollY = window.scrollY; };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, [id, filter, q, sort, rows.length, data]);
  /** 滚动到底自动加载下一批：先提交待定操作，再从当前已加载的行数处接着取 */
  const loadMore = useCallback(async () => {
    if (loadingMoreRef.current || dataRef.current?.nextCursor == null) return;
    loadingMoreRef.current = true; setLoadingMore(true);
    // 用服务端给的 nextCursor，而不是当前行数：本地改状态后行会被移出列表，按行数当偏移量会漏行（审计 F067）
    const cursor = dataRef.current.nextCursor;
    try { await flush(); await fetchList(cursor, true); } finally { loadingMoreRef.current = false; setLoadingMore(false); }
  }, [flush, fetchList]);
  useEffect(() => {
    const el = moreRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver((es) => { if (es.some((x) => x.isIntersecting)) loadMore(); }, { rootMargin: "400px 0px" });
    io.observe(el);
    return () => io.disconnect();
  }, [loadMore, data?.nextCursor, rows.length]);
  // 离开页面（关闭、跳转、切到别的路由）时，待定操作不等撤销期结束，用 keepalive 请求立即提交
  useEffect(() => {
    const beacon = () => {
      const p = pending.current; if (!p) return;
      clearTimeout(p.timer); pending.current = null;
      invalidateProgress();
      for (const { url, method, body } of pendingRequests(p, id)) fetch(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), keepalive: true, credentials: "same-origin" }).catch(() => {});
    };
    window.addEventListener("pagehide", beacon);
    return () => { window.removeEventListener("pagehide", beacon); beacon(); };
  }, [id, invalidateProgress]);
  // 详情浮层里打了分：这一页一直挂在浮层底下，不会因为返回而重新加载，得自己同步（需求 3.2.5）
  useEffect(() => onWordChanged(() => { refresh(); loadBook(); }), [refresh, loadBook]);
  useEffect(() => {
    if (!selectMode) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") exitSelect(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [selectMode]);

  async function setCurrent() { await api("/api/wordbooks/current", { method: "PUT", json: { wordbookId: id } }); invalidateProgress(); toast("已设为当前学习词库"); loadBook(); loadList(); }
  async function addWord() {
    if (!addInput.trim() || busy) return;
    setBusy(true);
    try {
      const r = await api<{ added: string[]; existed: string[]; bad: string[] }>(`/api/wordbooks/${id}/words`, { method: "POST", json: { input: addInput } });
      if (r.bad.length && !r.added.length) toast("请输入一个英文单词"); else if (!r.added.length) toast("该单词已在词库中"); else toast("已添加");
      invalidateProgress();
      setAddInput(""); await Promise.all([loadList(), loadBook()]);
    } catch (e) { toast((e as Error).message); } finally { setBusy(false); }
  }
  function changeMode(m: ListMode) { setMode(m); update({ listMode: m }).catch(() => {}); }

  /** 本地先按新状态更新行与各状态数量；不在当前筛选里的行从列表移走 */
  function applyLocal(ids: string[], act: ListAct) {
    const set = new Set(ids); const cur = dataRef.current;
    const st = deriveStatus({ progressStatus: ACT_PROGRESS[act] });
    const counts = { ...(cur?.counts ?? {}) };
    let gone = 0;
    const next: ListRow[] = [];
    for (const r of rowsRef.current) {
      if (!set.has(r.id)) { next.push(r); continue; }
      counts[r.status] = Math.max(0, (counts[r.status] ?? 0) - 1); counts[st] = (counts[st] ?? 0) + 1;
      if (filter === "all" || filter === st) next.push({ ...r, status: st, pie: st === "mastered" ? 100 : 0, due: null }); else gone++;
    }
    setRowsSync(next);
    if (cur) setDataSync({ ...cur, counts, total: cur.total - gone });
  }
  /**
   * 「删除」先在本地把这些行拿掉，各状态数量与总数跟着减。删掉的行都在已加载的区间里，
   * 提交后服务端那边后面的词整体往前挪，翻页游标也要往前挪同样多，不然下一批会漏掉同样多个词
   */
  function applyDelete(ids: string[]) {
    const set = new Set(ids); const cur = dataRef.current;
    const counts = { ...(cur?.counts ?? {}) };
    let gone = 0;
    const next = rowsRef.current.filter((r) => {
      if (!set.has(r.id)) return true;
      counts[r.status] = Math.max(0, (counts[r.status] ?? 0) - 1); counts.all = Math.max(0, (counts.all ?? 0) - 1); gone++;
      return false;
    });
    setRowsSync(next);
    if (cur) setDataSync({ ...cur, counts, total: cur.total - gone, nextCursor: cur.nextCursor === null ? null : Math.max(0, cur.nextCursor - gone) });
  }
  /** 滑动或批量操作：本地生效 + 可撤销的 toast，UNDO_MS 后提交 */
  function doAct(ids: string[], act: RowAct) {
    if (!ids.length) return;
    // 上一批先入队（同步完成，不等网络），再建立这一批的快照
    const prev = pending.current;
    if (prev) { pending.current = null; enqueue(prev); }
    const snap: Pending = { ids, act, rows: rowsRef.current, data: dataRef.current, timer: setTimeout(() => { if (pending.current === snap) { pending.current = null; enqueue(snap); } }, UNDO_MS) };
    pending.current = snap;
    if (act === "delete") applyDelete(ids); else applyLocal(ids, act);
    toast(actMessage(act, ids.length), { ms: UNDO_MS, action: { label: "撤销", onClick: () => undo(snap) } });
  }
  function undo(p: Pending) {
    if (pending.current !== p) { toast("操作已经提交，无法撤销"); return; }
    clearTimeout(p.timer); pending.current = null;
    setRowsSync(p.rows); setDataSync(p.data);
    toast("已撤销");
  }
  function enterSelect(rowId: string) { setSelectMode(true); setSelected(new Set([rowId])); }
  function exitSelect() { setSelectMode(false); setSelected(new Set()); }
  function toggle(rowId: string) { setSelected((prev) => { const n = new Set(prev); if (n.has(rowId)) n.delete(rowId); else n.add(rowId); return n; }); }
  /** 选中的词按列表当前的顺序 */
  const selectedIds = () => rows.filter((r) => selected.has(r.id)).map((r) => r.id);
  function batch(act: RowAct) { const ids = selectedIds(); exitSelect(); doAct(ids, act); }
  const vk = voiceKeyOf(settings.accent, settings.voice);
  /** 自建词库才能删词：拖拽按钮条多一个「删除」，多选操作栏也多一个 */
  const opts = book?.type === "custom" ? CUSTOM_OPTS : OPTS;

  return (
    <AppShell nav="books">
      <main className={"page medium" + (selectMode ? " has-selbar" : "")}>
        <Link className="back" href="/wordbooks">‹ 词库</Link>
        {/* 词库不存在 / 拉取失败时给出口，不要一直停在「加载中…」（审计 F062） */}
        {loadErr && !book && (
          <div className="center" style={{ padding: 40 }}>
            <p className="muted">{loadErr}</p>
            <div className="btn-row"><button className="btn btn-secondary" onClick={() => { loadBook(); loadList(); }}>重试</button><Link className="btn btn-primary" href="/wordbooks">返回词库</Link></div>
          </div>
        )}
        {book && (
          <div className="wb-header mt-8">
            <div className="wb-head-top">
              <div className="wb-head-left">
                <h2>{book.name}</h2>
              </div>
              <div className="wb-head-ops">
                <button type="button" className="book-toggle" disabled={(data?.counts.new ?? Math.max(0, book.wordCount - book.learned)) <= 0} onClick={() => setQfOpen(true)}>极速筛熟词</button>
                <button type="button" className="book-toggle" disabled={!rows.length} onClick={() => openExport()}>
                  <IconDownload /> 导出
                </button>
                <button type="button" className={"book-toggle" + (book.isCurrent ? " on" : "")} onClick={setCurrent}>
                  {book.isCurrent ? "在学 ✓" : "加入学习"}
                </button>
              </div>
            </div>
            <div className="small muted mt-8">{book.learned} / {book.wordCount} 词 · 已掌握 {book.mastered}</div>
            <div className="wb-bar mt-8"><i style={{ width: `${book.wordCount ? Math.min(100, (book.learned / book.wordCount) * 100) : 0}%` }} /></div>
            {book.type === "custom" && <div className="add-inline"><input className="input" placeholder="输入单词或短语，回车添加" value={addInput} onChange={(e) => setAddInput(e.target.value)} onKeyDown={(e) => e.key === "Enter" && addWord()} /><button className="btn btn-secondary" onClick={addWord} disabled={busy}>添加</button></div>}
          </div>
        )}
        <div className="toolbar">
          <div className="wb-filter-tabs">{FILTERS.map(([k, label]) => (<button key={k} className={"wb-ftab" + (filter === k ? " active" : "")} onClick={() => setFilter(k)}>
            <span>{label}</span><span className="cnt">{k === "all" ? (data?.counts.all ?? "") : (data?.counts[k] ?? "")}</span></button>))}</div>
          <div className="tools">
            <div className="search"><IconSearch /><input className="input" placeholder="搜索单词或释义" value={q} onChange={(e) => setQ(e.target.value)} /></div>
            <Dropdown block ariaLabel="排序" value={sortKey(sort)} onChange={(v) => setSort(withDir(v, v === "difficulty" ? true : isDesc(sort)))} options={SORT_OPTIONS} />
            <button type="button" className={"dir-btn" + (isDesc(sort) ? " desc" : "")} disabled={isRandom(sort)}
              title={isRandom(sort) ? "随机排序没有正倒序" : isDesc(sort) ? "当前倒序，点击改正序" : "当前正序，点击改倒序"}
              aria-label={isDesc(sort) ? "当前倒序，点击改正序" : "当前正序，点击改倒序"} aria-pressed={isDesc(sort)}
              onClick={() => setSort(withDir(sortKey(sort), !isDesc(sort)))}><IconArrowUp /></button>
            <div className="seg" title="列表显示模式">{MODES.map(([m, label]) => <button key={m} className={mode === m ? "active" : ""} onClick={() => changeMode(m)}>{label}</button>)}</div>
          </div>
        </div>
        <div className={`list edge dense mode-${mode}`}>
          {loadErr && !data ? <div className="empty">{loadErr}</div> : !data ? <div className="empty">加载中…</div> : rows.length === 0 ? <div className="empty"><div className="icon">🔍</div>没有匹配的单词</div> : rows.map((r) => (
            <DragRow key={r.id} row={r} opts={opts} mode={mode} vk={vk} selectMode={selectMode} checked={selected.has(r.id)}
              onPrefetch={() => overlay?.prefetchWordDetail(r.spelling, id)}
              onOpen={() => overlay ? overlay.openWord(r.spelling, id) : router.push(`/word/${encodeURIComponent(r.spelling)}?book=${id}`, { scroll: false })} onAct={(a) => doAct([r.id], a)}
              onLongPress={() => enterSelect(r.id)} onToggle={() => toggle(r.id)} />
          ))}
        </div>
        {data && (
          <div className="pager">
            显示 {rows.length ? 1 : 0}–{rows.length}，共 {data.total} 词
            {data.nextCursor !== null && <div ref={moreRef} className="more">{loadingMore ? "加载中…" : "下滑加载更多"}</div>}
          </div>
        )}
        {showTop && !selectMode && (
          <button type="button" className="to-top" aria-label="回到顶部" title="回到顶部"
            onClick={() => window.scrollTo({ top: 0, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" })}>
            <IconArrowUp />
          </button>
        )}
        {selectMode && (
          <div className="sel-bar" role="toolbar" aria-label="批量操作">
            <div className="inner">
              <div className="row">
                <span className="sel-count">已选 {selected.size} 词</span>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setSelected(new Set(rows.map((r) => r.id)))}>全选</button>
                <button type="button" className="btn btn-primary btn-sm" disabled={!selected.size} onClick={() => openExport()}>导出已选 ({selected.size})</button>
                <span className="small faint grow">点击行勾选 · 操作后几秒内可撤销</span>
              </div>
              <div className="row acts">
                {opts.map((o) => (
                  <button key={o.o} type="button" className={`btn act-${o.o}`} disabled={o.o !== "cancel" && !selected.size}
                    onClick={() => o.o === "cancel" ? exitSelect() : batch(o.o)}>
                    {o.label}{o.sub && <small>{o.sub}</small>}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}
      </main>
      {book && <QuickFilterModal open={qfOpen} onClose={() => setQfOpen(false)} bookId={id} bookName={book.name} onMastered={() => { loadBook(); loadList(); invalidateSwr("home:today", me?.id); invalidateSwr("wordbooks:list", me?.id); }} />}
      <ExportModal open={exportData !== null} onClose={() => setExportData(null)} title={exportData?.title ?? ""} words={exportData?.words ?? []} />
    </AppShell>
  );
}

/** listWordbookWords 在词典与 AI 都没释义时填的占位串，朗读时要跳过（否则会念出「暂无释义」） */
const NO_DEF = "暂无释义";


/** 单词行：进度饼图 + 小喇叭 + 拖拽操作（拖到行内按钮上松手，拖到别处松手就是取消）；长按进入多选，多选时点击行勾选 */
function DragRow({ row, opts, mode, vk, selectMode, checked, onOpen, onPrefetch, onAct, onLongPress, onToggle }: { row: ListRow; opts: Opt[]; mode: ListMode; vk: VoiceKey; selectMode: boolean; checked: boolean; onPrefetch?: () => void; onOpen: () => void; onAct: (a: RowAct) => void; onLongPress: () => void; onToggle: () => void }) {
  const contentRef = useRef<HTMLDivElement>(null);
  /** 行内的操作按钮条（一直有布局，不拖时只是看不见）：拖拽判定按每个按钮的真实位置量 */
  const optsRef = useRef<HTMLDivElement>(null);
  /** 行尾区域（释义右侧的空白 + 到期日 + 箭头）：遮罩模式下点这里进详情、点其余位置揭开遮罩 */
  const tailRef = useRef<HTMLDivElement>(null);
  const dg = useRef<{ x: number; y: number; pick: number | null; axis: "x" | "y" | null; armed: boolean; id: number } | null>(null);
  const lp = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fired = useRef(false);
  /** 跟手小卡片的中心（视口坐标）；null = 没在拖。卡片挂在 body 上，可以拖到页面任何地方 */
  const [pt, setPt] = useState<{ x: number; y: number } | null>(null);
  /** 卡片正压着的按钮；null = 还没拖够距离，松手不做事 */
  const [pick, setPick] = useState<number | null>(null);
  /** 松手后的落点动画：卡片飞向按钮（或飞回按下的位置）并淡出 */
  const [dropping, setDropping] = useState(false);
  // 隐藏释义 / 隐藏英文时，被遮住的一侧点开后显示；换显示模式重新遮起来
  const [revealed, setRevealed] = useState(false);
  const suppress = useRef(false);
  useEffect(() => { setRevealed(false); }, [mode]);
  /**
   * 拖动中吃掉 touchmove：touch-action 只在手势开始时定方向，手指拖起来之后再往上下走，
   * 浏览器仍会把它当成滚动（并发 pointercancel 把这次拖拽打断）。
   */
  useEffect(() => {
    const el = contentRef.current;
    if (!el) return;
    const stop = (e: TouchEvent) => { if (dg.current?.axis === "x") e.preventDefault(); };
    el.addEventListener("touchmove", stop, { passive: false });
    return () => el.removeEventListener("touchmove", stop);
  }, []);
  /** 隐藏释义 / 隐藏英文时点「单词 + 释义」是揭开遮罩、点释义右侧到行尾的区域进详情；多选时整行是勾选区 */
  const masked = mode !== "both" && !selectMode;
  /** 可朗读的释义：占位串不读 */
  const readableDef = row.def && row.def !== NO_DEF ? row.def : null;
  /**
   * 朗读时要不要带释义：释义当前看得见才带。
   * 「隐藏释义」模式下没点开的行只读单词——那时用户正在看英文回忆中文，读出释义等于直接公布答案。
   */
  const speechDef = () => (mode !== "en" || revealed ? readableDef : null);
  /** 卡片上写什么：跟着显示模式走，别把遮住的那一半漏出来 */
  const chipText = mode === "zh" && !revealed ? (readableDef ?? row.display ?? row.spelling) : (row.display ?? row.spelling);
  /** 卡片正压着的按钮：卡片会挡住按钮上的字，所以把要执行的操作写在卡片上 */
  const armed = pick === null ? null : opts[pick];
  /** 揭开 / 收起遮罩：揭开时顺带读一遍这个词与释义（遮住的那一侧已可见，两种模式都可以带释义；revealed 还没生效，不走 speechDef()），收起不读 */
  const toggleReveal = () => {
    const next = !revealed;
    setRevealed(next);
    if (next) speakWordAndDef(row.spelling, readableDef, vk);
  };

  const clearLp = () => { if (lp.current) { clearTimeout(lp.current); lp.current = null; } };
  /** 卡片压着哪个按钮：按每个按钮的真实位置判断（不按「行宽 / 个数」平均算，字多的按钮在窄屏上可能被撑宽）；不在按钮条里返回 null */
  const optAt = (x: number, y: number): number | null => {
    const el = optsRef.current; if (!el) return null;
    const r = el.getBoundingClientRect();
    if (x < r.left || x > r.right || y < r.top || y > r.bottom) return null;
    const kids = Array.from(el.children);
    const i = kids.findIndex((k) => x < k.getBoundingClientRect().right);
    return i < 0 ? kids.length - 1 : i;
  };

  function down(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button !== undefined && e.button !== 0) return;
    dg.current = { x: e.clientX, y: e.clientY, pick: null, axis: null, armed: false, id: e.pointerId }; fired.current = false;
    if (selectMode) return;
    lp.current = setTimeout(() => {
      lp.current = null; fired.current = true;
      suppress.current = true; setTimeout(() => { suppress.current = false; }, 400);
      try { navigator.vibrate?.(15); } catch { /* ignore */ }
      onLongPress();
    }, LONG_PRESS_MS);
  }
  function move(e: React.PointerEvent<HTMLDivElement>) {
    const s = dg.current; if (!s) return;
    const d = e.clientX - s.x; const dy = e.clientY - s.y;
    if (!s.axis) {
      if (Math.abs(d) < 8 && Math.abs(dy) < 8) return;
      clearLp();
      if (fired.current || selectMode) { s.axis = "y"; return; }
      s.axis = Math.abs(d) > Math.abs(dy) ? "x" : "y";
      if (s.axis !== "x") return;
      try { contentRef.current?.setPointerCapture(s.id); } catch { /* ignore */ }
      setDropping(false);
    }
    if (s.axis !== "x") return;
    // 拖够 DRAG_MIN 一次之后才认按钮，认了就不再收回（见 DRAG_MIN 的说明）
    if (Math.abs(d) >= DRAG_MIN) s.armed = true;
    // 按钮只在这一行里：手指出了这一行（拖到别的行、页面别处）就按「取消」算，松手什么都不做
    s.pick = s.armed ? optAt(e.clientX, e.clientY) ?? 0 : null;
    setPt({ x: e.clientX, y: e.clientY }); setPick(s.pick);
  }
  /** 松手（cancelled = 被浏览器打断，一律当取消处理） */
  function end(cancelled = false) {
    clearLp();
    const s = dg.current; dg.current = null;
    if (fired.current) { fired.current = false; return; }
    if (!s || s.axis !== "x") return;
    suppress.current = true; setTimeout(() => { suppress.current = false; }, 60);
    const k = cancelled ? null : s.pick;
    const opt = k === null ? null : opts[k];
    setDropping(true);
    // 「取消」、拖到行外、没拖够距离：卡片飞回按下的位置，什么都不做
    if (k === null || !opt || opt.o === "cancel") {
      setPick(null); setPt({ x: s.x, y: s.y });
      setTimeout(() => { setPt(null); setDropping(false); }, DROP_MS);
      return;
    }
    // 落在按钮上：卡片吸到那个按钮的中心淡出，动画结束再执行
    const act = opt.o;
    const b = optsRef.current?.children[k]?.getBoundingClientRect();
    if (b) setPt({ x: b.left + b.width / 2, y: b.top + b.height / 2 });
    setTimeout(() => {
      setPt(null); setPick(null); setDropping(false);
      onAct(act);
    }, DROP_MS);
  }
  return (
    <div className={"srow" + (pt ? " dragging" : "") + (selectMode ? " selecting" : "") + (masked ? " masked" : "") + (checked ? " checked" : "") + (revealed ? " revealed" : "")} data-sp={row.spelling}>
      <div className="s-opts" ref={optsRef} aria-hidden>{opts.map((o, i) => <div key={o.o} className={`s-opt ${o.o}${pick === i ? " active" : ""}`}>{o.label}{o.sub && <small>{o.sub}</small>}</div>)}</div>
      {/* 卡片挂到 body 上：留在行里会被列表的 overflow 裁掉，拖不出这一行 */}
      {pt && createPortal(
        <div className={"s-chip" + (armed ? ` on ${armed.o}` : "") + (dropping ? " dropping" : "")}
          style={{ transform: `translate(${pt.x}px, ${pt.y}px) translate(-50%, -50%)` }} aria-hidden>
          <Pie status={row.status} progress={row.pie} /><span className="t">{chipText}</span>{armed && <b className="a">{armed.label}</b>}
        </div>, document.body)}
      <div ref={contentRef} className="s-content" onMouseEnter={() => onPrefetch?.()}
        onPointerDown={down} onPointerMove={move} onPointerUp={() => end()} onPointerCancel={() => end(true)} onContextMenu={(e) => e.preventDefault()}
        onClick={(e) => {
          if (suppress.current) return;
          if (selectMode) onToggle();
          else if (masked && !tailRef.current?.contains(e.target as Node)) toggleReveal();
          else onOpen();
        }}
        role={selectMode ? "checkbox" : undefined} aria-checked={selectMode ? checked : undefined}>
        <Pie status={row.status} progress={row.pie} />
        <button type="button" className="spk" aria-label={`播放 ${row.spelling} 的发音`} onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => { e.stopPropagation(); speakWordAndDef(row.spelling, speechDef(), vk); }}><IconSpeaker /></button>
        {/* 点击都挂在整行（上面的 onClick）、按落点分派，而不是分别挂在这块和 .tail 上：
            两块都只有一行字高，行的上下内边距点到会落空；整行接住再按「落点在不在行尾区域」判断，留白也算数 */}
        <div className="main">
          <span className="word">{row.display ?? row.spelling}</span><span className="def">{row.pos && <i className="pos">{row.pos}</i>}{row.def}</span>
        </div>
        {/* 行尾区域：释义右侧的空白 + 到期日 + 箭头，撑满行高。遮罩模式下进详情靠这一整块，不只是箭头那 44px；
            左缘一道小竖线（CSS）标出与「单词 + 释义」的分界 */}
        <div className="tail" ref={tailRef}>
          {row.difficulty != null && (
            <span className={"diff-pill" + (row.isLeech ? " leech" : "")} title={`个人难度 ${row.difficulty.toFixed(1)}`}>
              {row.isLeech ? `顽固 ${row.difficulty.toFixed(1)}` : `${row.difficulty.toFixed(1)}`}
            </span>
          )}
          {row.due && row.status === "learning" && <span className="due">复习 {row.due}</span>}
          {/* 多选时勾选圈放在行尾，顶替进入详情的箭头；箭头不自己接点击（键盘上按 Enter 触发的 click 会冒泡到整行、落点在 .tail 里，同样进详情） */}
          {selectMode ? <span className={"s-check" + (checked ? " on" : "")} aria-hidden />
            : <button type="button" className="chev" aria-label={`打开 ${row.spelling} 的详情`}><IconChevron /></button>}
        </div>
      </div>
    </div>
  );
}
