"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import AppShell from "@/components/AppShell";
import SwipeTabs from "@/components/SwipeTabs";
import { IconChevron, IconDownload, IconSpeaker } from "@/components/Icons";
import ExportModal from "@/components/ExportModal";
import type { ExportWordItem } from "@/lib/client/word-export";
import { useToast } from "@/components/Toast";
import { api } from "@/lib/client/api";
import { getCachedMyWords, setCachedMyWords } from "@/lib/client/prefetch";
import { useMe } from "@/lib/client/useMe";
import { prefetchWord, speakWord, voiceKeyOf } from "@/lib/client/speech";
import { useWordOverlay } from "@/components/WordOverlay";
import { getSwr, setSwr, invalidateSwr } from "@/lib/client/swr-store";
import "./wordbooks.css";

type Book = {
  id: string;
  name: string;
  type: "builtin" | "import" | "custom";
  wordCount: number;
  learned: number;
  mastered: number;
  removed: number;
  isCurrent: boolean;
  createdAt: string;
  ownProgress: boolean;
};

type WordSource = "web" | "ext" | "mobile" | "import";
const SOURCE_LABEL: Record<WordSource, string> = {
  ext: "插件",
  mobile: "手机",
  web: "网页",
  import: "导入",
};

type MyWord = {
  wordId: string;
  spelling: string;
  display: string | null;
  phonetic: string;
  pos: string;
  def: string;
  status: string;
  pie: number;
  source: WordSource;
  difficulty?: number | null;
  stability?: number | null;
  retrievability?: number | null;
  lapses?: number;
  isLeech?: boolean;
};

const tabKey = (userId: string) => `aiword.wordbooks.tab.${userId}`;

/** 极简暗夜词库页：「正在学习」「我的生词（统一生词列表）」「内置词库」 */
export default function WordbooksClient({ initial }: { initial?: Book[]; maxOwn?: number }) {
  const router = useRouter();
  const overlay = useWordOverlay();
  const { toast } = useToast();
  const { me, settings } = useMe();
  const cachedMy = getCachedMyWords<{ words: MyWord[]; bookId: string | null; isCurrent: boolean }>();
  const [books, setBooks] = useState<Book[] | null>(() => getSwr<Book[]>("wordbooks:list", me?.id) ?? initial ?? null);
  const [myWords, setMyWords] = useState<MyWord[] | null>(cachedMy?.words ?? null);
  const [myBookId, setMyBookId] = useState<string | null>(cachedMy?.bookId ?? null);
  const [myIsCurrent, setMyIsCurrent] = useState(cachedMy?.isCurrent ?? false);
  const [quickInput, setQuickInput] = useState("");
  const [sourceFilter, setSourceFilter] = useState<"all" | "leech" | WordSource>("all");
  const [sortBy, setSortBy] = useState<"newest" | "forget" | "stability" | "difficulty" | "alpha">("newest");
  const [adding, setAdding] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [exportSelectMode, setExportSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [tab, setTabState] = useState(0);
  const picked = useRef(false);

  const loadBooks = useCallback(
    () =>
      api<{ wordbooks: Book[] }>("/api/wordbooks")
        .then((r) => { setBooks(r.wordbooks); setSwr("wordbooks:list", r.wordbooks, me?.id); })
        .catch((e) => toast((e as Error).message)),
    [toast, me?.id],
  );

  useEffect(() => { void loadBooks(); }, [loadBooks]);

  const loadMyWords = useCallback(
    () =>
      api<{ words: MyWord[]; bookId: string | null; isCurrent: boolean }>("/api/my-words")
        .then((r) => {
          setCachedMyWords(r);
          setMyWords(r.words);
          setMyBookId(r.bookId);
          setMyIsCurrent(r.isCurrent);
        })
        .catch((e) => toast((e as Error).message)),
    [toast],
  );

  useEffect(() => {
    loadMyWords();
  }, [loadMyWords]);

  const activeBooks = (books ?? []).filter((b) => b.isCurrent);
  const builtin = (books ?? []).filter((b) => b.type === "builtin" && !b.name.startsWith("海外生活"));

  useEffect(() => {
    if (!books || !me || picked.current) return;
    picked.current = true;
    let saved: number | null = null;
    try {
      const v = localStorage.getItem(tabKey(me.id));
      if (v !== null && /^[0-2]$/.test(v)) saved = Number(v);
    } catch { /* ignore */ }
    setTabState(saved ?? (books.some((b) => b.isCurrent) ? 0 : 1));
    try {
      const y = Number(sessionStorage.getItem("voca_wordbooks_scroll") ?? 0);
      if (y > 0) {
        sessionStorage.removeItem("voca_wordbooks_scroll");
        requestAnimationFrame(() => window.scrollTo(0, y));
      }
    } catch { /* ignore */ }
  }, [books, me]);

  const setTab = (i: number) => {
    setTabState(i);
    if (me) {
      try { localStorage.setItem(tabKey(me.id), String(i)); } catch { /* ignore */ }
    }
  };

  async function toggleStudy(bookId: string, name: string) {
    // 0ms 乐观更新「正在学习」列表与按钮状态，消除点击等待感
    const prevBooks = books;
    const prevMyCurrent = myIsCurrent;
    const targetBook = books?.find((b) => b.id === bookId);
    const nextOn = targetBook ? !targetBook.isCurrent : !myIsCurrent;
    setBooks((prev) => prev ? prev.map((b) => (b.id === bookId ? { ...b, isCurrent: nextOn } : b)) : prev);
    if (bookId === myBookId) setMyIsCurrent(nextOn);
    try {
      const r = await api<{ added: boolean }>("/api/wordbooks/current", {
        method: "PUT",
        json: { wordbookId: bookId, action: "toggle" },
      });
      setBooks((prev) => prev ? prev.map((b) => (b.id === bookId ? { ...b, isCurrent: r.added } : b)) : prev);
      if (bookId === myBookId) setMyIsCurrent(r.added);
      toast(r.added ? `已加入学习「${name}」` : `已移出「${name}」`);
      invalidateSwr("home:today", me?.id);
      loadBooks();
      loadMyWords();
    } catch (e) {
      setBooks(prevBooks);
      setMyIsCurrent(prevMyCurrent);
      toast((e as Error).message);
    }
  }

  async function addQuickWord(e: React.FormEvent) {
    e.preventDefault();
    const sp = quickInput.trim();
    if (!sp || adding) return;
    setAdding(true);
    try {
      const r = await api<{ added: boolean; spelling: string }>("/api/my-words", {
        method: "POST",
        json: { spelling: sp },
      });
      setQuickInput("");
      toast(r.added ? `已加入「${r.spelling}」` : `「${r.spelling}」已在生词中`);
      loadMyWords();
      invalidateSwr("home:today", me?.id);
      loadBooks();
    } catch (err) {
      toast((err as Error).message);
    } finally {
      setAdding(false);
    }
  }

  async function removeMyWord(w: MyWord) {
    const prev = myWords;
    setMyWords((list) => list ? list.filter((x) => x.wordId !== w.wordId) : list);
    try {
      await api("/api/my-words", { method: "DELETE", json: { wordId: w.wordId } });
      toast(`已移出「${w.display ?? w.spelling}」`);
      invalidateSwr("home:today", me?.id);
      loadBooks();
    } catch (err) {
      setMyWords(prev);
      toast((err as Error).message);
    }
  }

  const filteredMyWords = useMemo(() => {
    if (!myWords) return [];
    const q = quickInput.trim().toLowerCase();
    const list = myWords.filter((w) => {
      if (sourceFilter === "leech" && !w.isLeech) return false;
      if (sourceFilter !== "all" && sourceFilter !== "leech" && w.source !== sourceFilter) return false;
      if (!q) return true;
      return w.spelling.toLowerCase().includes(q) || w.def.includes(q);
    });
    if (sortBy === "forget") {
      // 最易忘：按当前 FSRS 保持率 R(t) 从低到高（已学在学词排前，未开始新词排后）
      return [...list].sort((a, b) => {
        const ra = a.retrievability ?? 2;
        const rb = b.retrievability ?? 2;
        if (ra !== rb) return ra - rb;
        return (b.difficulty ?? -1) - (a.difficulty ?? -1);
      });
    }
    if (sortBy === "stability") {
      return [...list].sort((a, b) => (b.stability ?? -1) - (a.stability ?? -1) || b.pie - a.pie);
    }
    if (sortBy === "difficulty") {
      return [...list].sort((a, b) => (b.difficulty ?? -1) - (a.difficulty ?? -1) || (b.lapses ?? 0) - (a.lapses ?? 0));
    }
    if (sortBy === "alpha") {
      return [...list].sort((a, b) => a.spelling.localeCompare(b.spelling));
    }
    return list;
  }, [myWords, quickInput, sourceFilter, sortBy]);

  const exportWords = useMemo<ExportWordItem[]>(() => (myWords ?? []).filter((w) => selectedIds.has(w.wordId)).map((w) => ({
    spelling: w.spelling, display: w.display, phonetic: w.phonetic, pos: w.pos,
    def: w.def, status: w.status, stability: w.stability, difficulty: w.difficulty,
    lapses: w.lapses, isLeech: w.isLeech,
  })), [myWords, selectedIds]);
  function exitExportSelect() {
    setExportOpen(false);
    setExportSelectMode(false);
    setSelectedIds(new Set());
  }
  const exportTitle = "我的生词" + (sourceFilter === "all" ? "" : ` · ${sourceFilter === "leech" ? "顽固词" : SOURCE_LABEL[sourceFilter]}`)
    + (quickInput.trim() ? ` · ${quickInput.trim()}` : "");
  const vk = voiceKeyOf(settings.accent, settings.voice);

  const renderRow = (b: Book) => {
    const pct = b.wordCount ? Math.min(100, (b.learned / b.wordCount) * 100) : 0;
    return (
      <div className="row book-row" key={b.id} onClick={() => router.push(`/wordbooks/${b.id}`)}>
        <div className="main">
          <div className="book-head">
            <span className="title">{b.type === "builtin" ? b.name : "我的生词"}</span>
            <span className="book-meta">
              {b.learned} / {b.wordCount} 词
            </span>
          </div>
          <div className="book-bar">
            <i style={{ width: `${pct}%` }} />
          </div>
        </div>
        <div className="ops" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            className={"book-toggle" + (b.isCurrent ? " on" : "")}
            onClick={() => toggleStudy(b.id, b.type === "builtin" ? b.name : "我的生词")}
          >
            {b.isCurrent ? "在学 ✓" : "加入学习"}
          </button>
          <span className="chev"><IconChevron /></span>
        </div>
      </div>
    );
  };

  const labels = [
    activeBooks.length ? `正在学习 ${activeBooks.length}` : "正在学习",
    myWords?.length ? `我的生词 ${myWords.length}` : "我的生词",
    builtin.length ? `内置词库 ${builtin.length}` : "内置词库",
  ];

  return (
    <AppShell nav="books">
      <main className="page medium">
        <div className="page-head">
          <div>
            <h1 className="page-title">词库</h1>
          </div>
          <div className="btn-row">
            <Link className="btn btn-secondary" href="/study?mode=leech">专攻顽固词</Link>
            <Link className="btn btn-secondary" href="/run">随身听</Link>
            <Link className="btn btn-secondary" href="/vocab-test">测词汇量 · 批量标熟</Link>
            <Link className="btn btn-secondary" href="/import">导入词表</Link>
          </div>
        </div>
        {!books ? <p className="muted">加载中…</p> : (
          <div className="books-tabs">
            <SwipeTabs tabs={labels} index={tab} onChange={setTab}>
              <div className="books-panel">
                {activeBooks.length ? (
                  <div className="book-list">{activeBooks.map((b) => renderRow(b))}</div>
                ) : (
                  <div className="books-empty">
                    <p>还没有选择正在学习的词库</p>
                    <div className="btn-row">
                      <button className="btn btn-secondary btn-sm" type="button" onClick={() => setTab(2)}>选内置词库</button>
                      <button className="btn btn-secondary btn-sm" type="button" onClick={() => setTab(1)}>看我的生词</button>
                    </div>
                  </div>
                )}
              </div>

              <div className="books-panel">
                <div className="mywords-toolbar">
                  {myWords?.some(w => w.isLeech) && <Link href="/study?mode=leech" className="book-toggle">专攻顽固词</Link>}
                  <button type="button" className="book-toggle" disabled={!filteredMyWords.length} onClick={() => setExportSelectMode(true)}>
                    <IconDownload /> 导出
                  </button>
                  <form className="mywords-add" onSubmit={addQuickWord}>
                    <input
                      className="input mywords-input"
                      placeholder="搜索生词，或输入英文回车直接收入生词…"
                      value={quickInput}
                      onChange={(e) => setQuickInput(e.target.value)}
                      maxLength={60}
                    />
                    {quickInput.trim() && /^[a-zA-Z][a-zA-Z\s'-]*$/.test(quickInput.trim()) && (
                      <button type="submit" className="book-toggle on" disabled={adding}>
                        {adding ? "加入中…" : "+ 加入生词"}
                      </button>
                    )}
                  </form>
                  {myBookId && (
                    <button
                      type="button"
                      className={"book-toggle" + (myIsCurrent ? " on" : "")}
                      onClick={() => toggleStudy(myBookId, "我的生词")}
                    >
                      {myIsCurrent ? "在学 ✓" : "加入学习"}
                    </button>
                  )}
                </div>

                <div className="mywords-filters">
                  <div className="mywords-filter-group">
                    {(["all", "leech", "ext", "web", "mobile", "import"] as const).map((k) => (
                      <button
                        key={k}
                        type="button"
                        className={"myword-filter" + (sourceFilter === k ? " on" : "") + (k === "leech" ? " leech" : "")}
                        onClick={() => setSourceFilter(k)}
                      >
                        {k === "all" ? "全部" : k === "leech" ? "顽固" : SOURCE_LABEL[k]}
                      </button>
                    ))}
                  </div>
                  <div className="mywords-sort-group">
                    {([["newest", "最新"], ["forget", "最易忘"], ["stability", "熟练度"], ["difficulty", "难度"], ["alpha", "A-Z"]] as const).map(([k, label]) => (
                      <button
                        key={k}
                        type="button"
                        className={"myword-filter" + (sortBy === k ? " on" : "")}
                        onClick={() => setSortBy(k)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                {exportSelectMode && (
                  <div className="btn-row" role="toolbar" aria-label="导出选词" style={{ flexWrap: "wrap", marginBottom: 12 }}>
                    <span>已选 {exportWords.length} 词</span>
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => setSelectedIds((prev) => new Set([...prev, ...filteredMyWords.map((w) => w.wordId)]))}>全选当前</button>
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => setSelectedIds(new Set())}>取消勾选</button>
                    <button type="button" className="btn btn-primary btn-sm" disabled={!exportWords.length} onClick={() => setExportOpen(true)}>确认导出 ({exportWords.length})</button>
                    <button type="button" className="btn btn-ghost btn-sm" onClick={exitExportSelect}>退出选词</button>
                  </div>
                )}
                {myWords === null ? (
                  <p className="muted">加载中…</p>
                ) : filteredMyWords.length ? (
                  <div className="mywords-list">
                    {filteredMyWords.map((w) => (
                      <div
                        className="myword-row"
                        key={w.wordId}
                        onMouseEnter={() => {
                          if (exportSelectMode) return;
                          overlay?.prefetchWordDetail(w.spelling);
                          prefetchWord(w.spelling, settings.accent);
                        }}
                        onClick={() => {
                          if (exportSelectMode) {
                            setSelectedIds((prev) => {
                              const next = new Set(prev);
                              if (next.has(w.wordId)) next.delete(w.wordId); else next.add(w.wordId);
                              return next;
                            });
                            return;
                          }
                          if (overlay) {
                            overlay.openWord(w.spelling);
                            return;
                          }
                          router.push(`/word/${encodeURIComponent(w.spelling)}`);
                        }}
                      >
                        {exportSelectMode && <span className={"myword-check" + (selectedIds.has(w.wordId) ? " on" : "")} aria-hidden="true" />}
                        <svg className={`myword-pie-svg st-${w.status}`} viewBox="0 0 20 20" aria-hidden>
                          <circle className="pie-ring" cx="10" cy="10" r="8" />
                          {w.pie > 0 && (
                            <circle
                              className="pie-arc"
                              cx="10"
                              cy="10"
                              r="4"
                              strokeDasharray={`${(Math.min(100, w.pie) / 100) * 25.133} 25.133`}
                            />
                          )}
                        </svg>
                        <div className="myword-main">
                          <div className="myword-head">
                            <span className="myword-spelling">{w.display ?? w.spelling}</span>
                            {w.phonetic && <span className="myword-ipa">/{w.phonetic.replace(/^\/|\/$/g, "")}/</span>}
                            <button
                              type="button"
                              className="myword-spk"
                              aria-label="播放发音"
                              onClick={(e) => {
                                e.stopPropagation();
                                speakWord(w.spelling, vk);
                              }}
                            >
                              <IconSpeaker />
                            </button>
                          </div>
                          {(w.pos || w.def) && (
                            <div className="myword-def">
                              {w.pos && <span className="myword-pos">{w.pos}</span>}
                              <span>{w.def}</span>
                            </div>
                          )}
                        </div>
                        <div className="myword-ops" onClick={(e) => e.stopPropagation()}>
                          {w.difficulty != null && (
                            <span
                              className={"myword-diff" + (w.isLeech ? " leech" : "")}
                              title={w.isLeech ? `水蛭词 · 个人难度 ${w.difficulty.toFixed(1)}` : `个人难度 ${w.difficulty.toFixed(1)}`}
                            >
                              {w.isLeech ? `顽固 ${w.difficulty.toFixed(1)}` : `难度 ${w.difficulty.toFixed(1)}`}
                            </span>
                          )}
                          <span className="myword-src">{SOURCE_LABEL[w.source] ?? "导入"}</span>
                          {w.status === "mastered" && <span className="myword-st mastered">已掌握</span>}
                          <button
                            type="button"
                            className="myword-del"
                            title="移出生词"
                            aria-label="移出生词"
                            onClick={() => removeMyWord(w)}
                          >
                            ×
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="books-empty">
                    <p>{quickInput.trim() ? "没有匹配的生词，按回车可直接加入" : "还没有收集生词——网页标星、导入词表及后续划词都会汇总在这里"}</p>
                  </div>
                )}
              </div>

              <div className="books-panel">
                {builtin.length ? (
                  <div className="book-list">{builtin.map((b) => renderRow(b))}</div>
                ) : <div className="books-empty"><p className="faint">暂无内置词库</p></div>}
              </div>
            </SwipeTabs>
          </div>
        )}
      </main>
      <style jsx>{`
        .myword-check { width: 20px; height: 20px; flex-shrink: 0; border: 2px solid currentColor; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center; opacity: .5; }
        .myword-check.on { background: var(--primary, #6366f1); border-color: var(--primary, #6366f1); color: white; opacity: 1; }
        .myword-check.on::after { content: "✓"; font-size: 14px; }
      `}</style>
      <ExportModal open={exportOpen} onClose={exitExportSelect} title={exportTitle} words={exportWords} />
    </AppShell>
  );
}
