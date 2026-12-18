"use client";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import WordDetail from "@/components/WordDetail";
import { api, localToday } from "@/lib/client/api";
import { useMe } from "@/lib/client/useMe";
import { emitWordChanged, onWordChanged } from "@/lib/client/word-events";
import type { WordDetail as Detail } from "@/lib/study";

type StackEntry = {
  id: number;
  spelling: string;
  bookId: string | null;
};

type WordOverlayCtxValue = {
  openWord: (spelling: string, bookId?: string | null) => void;
  popWord: () => void;
  closeAllWords: () => void;
  prefetchWordDetail: (spelling: string, bookId?: string | null) => void;
  depth: number;
};

const WordOverlayCtx = createContext<WordOverlayCtxValue | null>(null);

const detailCache = new Map<string, Detail>();
const MAX_CACHE = 80;
const cacheKeyOf = (spelling: string, bookId?: string | null) =>
  `${spelling.trim().toLowerCase()}::${bookId ?? ""}`;

function setCache(key: string, val: Detail) {
  if (detailCache.has(key)) detailCache.delete(key);
  detailCache.set(key, val);
  if (detailCache.size > MAX_CACHE) {
    const oldest = detailCache.keys().next().value;
    if (oldest) detailCache.delete(oldest);
  }
}

export function useWordOverlay() {
  return useContext(WordOverlayCtx);
}

/**
 * 全局客户端栈式查词浮层：
 * - 站内任何页面（学习页 / 词库 / 搜索 / 点词小框）查词不再触发 Next.js 路由跳转，底层页面永不卸载；
 * - 支持无限嵌套查词（栈结构）+ 客户端详情缓存，点「‹ 返回」0ms 弹出栈顶，点「全部关闭」0ms 清空整栈秒回原页；
 * - 同步 window.history.pushState，支持手机侧滑返回与 Esc 键逐层退出。
 */
export function WordOverlayProvider({ children }: { children: React.ReactNode }) {
  const { me, settings } = useMe();
  const prevUserIdRef = useRef<string | undefined>(me?.id);
  useEffect(() => {
    if (prevUserIdRef.current && me?.id && prevUserIdRef.current !== me.id) {
      detailCache.clear();
    }
    prevUserIdRef.current = me?.id;
  }, [me?.id]);
  const [stack, setStack] = useState<StackEntry[]>([]);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [err, setErr] = useState("");
  const stackRef = useRef<StackEntry[]>([]);
  stackRef.current = stack;
  const nextIdRef = useRef(1);
  const sentinelRef = useRef(false);
  const dirtyRef = useRef<Set<string>>(new Set());
  const sheetRef = useRef<HTMLDivElement | null>(null);

  const pushSentinel = useCallback(() => {
    if (sentinelRef.current) return;
    try {
      const prev = window.history.state && typeof window.history.state === "object" ? window.history.state : {};
      window.history.pushState({ ...prev, __vocaWordOverlay: true }, "");
      sentinelRef.current = true;
    } catch { /* ignore */ }
  }, []);

  const releaseSentinel = useCallback(() => {
    if (!sentinelRef.current) return;
    sentinelRef.current = false;
    try {
      if (window.history.state?.__vocaWordOverlay) {
        window.history.back();
      }
    } catch { /* ignore */ }
  }, []);

  const top = stack.length > 0 ? stack[stack.length - 1] : null;

  const fetchWordDetail = useCallback(async (spelling: string, bookId: string | null, force = false) => {
    const key = cacheKeyOf(spelling, bookId);
    if (!force && detailCache.has(key)) return detailCache.get(key)!;
    const d = await api<Detail>(
      `/api/words/${encodeURIComponent(spelling)}?date=${localToday()}${bookId ? `&book=${encodeURIComponent(bookId)}` : ""}`,
    );
    setCache(key, d);
    return d;
  }, []);

  const prefetchWordDetail = useCallback((spelling: string, bookId?: string | null) => {
    const sp = spelling.trim();
    if (!sp) return;
    const key = cacheKeyOf(sp, bookId ?? null);
    if (detailCache.has(key)) return;
    void fetchWordDetail(sp, bookId ?? null).catch(() => {});
  }, [fetchWordDetail]);

  const flushDirty = useCallback(() => {
    if (!dirtyRef.current.size) return;
    for (const sp of dirtyRef.current) emitWordChanged(sp);
    dirtyRef.current.clear();
  }, []);

  const openWord = useCallback((spelling: string, bookId?: string | null) => {
    const sp = spelling.trim();
    if (!sp) return;
    const curTop = stackRef.current[stackRef.current.length - 1];
    if (curTop && curTop.spelling.toLowerCase() === sp.toLowerCase() && curTop.bookId === (bookId ?? null)) {
      return;
    }
    const entry: StackEntry = { id: nextIdRef.current++, spelling: sp, bookId: bookId ?? null };
    if (stackRef.current.length === 0) pushSentinel();
    setStack((prev) => [...prev, entry]);
  }, [pushSentinel]);

  const popWord = useCallback(() => {
    const len = stackRef.current.length;
    if (len === 0) return;
    setStack((prev) => prev.slice(0, -1));
    if (len === 1) {
      flushDirty();
      releaseSentinel();
    }
  }, [flushDirty, releaseSentinel]);

  const closeAllWords = useCallback(() => {
    if (stackRef.current.length === 0) return;
    setStack([]);
    flushDirty();
    releaseSentinel();
  }, [flushDirty, releaseSentinel]);

  // 单哨兵模式监听手机系统返回键 / 浏览器后退键：逐层弹出查词栈，绝不破坏 Next.js 路由状态
  useEffect(() => {
    const onPopState = () => {
      if (!sentinelRef.current) return;
      sentinelRef.current = false;
      const len = stackRef.current.length;
      if (len <= 0) return;
      if (len === 1) {
        setStack([]);
        flushDirty();
      } else {
        setStack((prev) => prev.slice(0, -1));
        pushSentinel();
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [flushDirty, pushSentinel]);

  // 词条变更时清缓存
  useEffect(() => onWordChanged((sp) => {
    const low = sp.toLowerCase();
    for (const k of detailCache.keys()) {
      if (k.startsWith(`${low}::`)) detailCache.delete(k);
    }
  }), []);

  // Esc 逐层弹出栈顶（不与模态框 / 点词小框冲突）
  useEffect(() => {
    if (!top) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || document.querySelector(".modal-backdrop.open, #peek")) return;
      e.preventDefault();
      e.stopPropagation();
      popWord();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [top, popWord]);

  // 锁住底层滚动
  useEffect(() => {
    if (!top) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = prev; };
  }, [Boolean(top)]);

  // 加载当前栈顶词条详情（命中缓存 0ms 渲染）
  useEffect(() => {
    if (!top) {
      setDetail(null);
      setErr("");
      return;
    }
    let alive = true;
    const key = cacheKeyOf(top.spelling, top.bookId);
    const cached = detailCache.get(key) ?? null;
    setDetail(cached);
    setErr("");
    if (sheetRef.current) sheetRef.current.scrollTop = 0;

    if (!cached) {
      fetchWordDetail(top.spelling, top.bookId)
        .then((d) => { if (alive) setDetail(d); })
        .catch((e) => { if (alive) setErr((e as Error).message || "加载失败"); });
    }
    return () => { alive = false; };
  }, [top?.id, top?.spelling, top?.bookId, fetchWordDetail]);

  const reloadTop = useCallback(async () => {
    if (!top) return;
    try {
      const d = await fetchWordDetail(top.spelling, top.bookId, true);
      setDetail(d);
    } catch (e) {
      setErr((e as Error).message || "加载失败");
    }
  }, [top, fetchWordDetail]);

  return (
    <WordOverlayCtx.Provider value={{ openWord, popWord, closeAllWords, prefetchWordDetail, depth: stack.length }}>
      {children}
      {top && (
        <div
          ref={sheetRef}
          className="word-sheet bubei-dict-sheet"
          role="dialog"
          aria-modal="true"
          aria-label="单词详情"
        >
          <div className="bubei-dict-container">
            <div className="bubei-dict-topbar">
              <button type="button" className="bubei-dict-back" aria-label="返回上一层" onClick={popWord}>
                <span className="bubei-back-arrow">‹</span>
                <span>{stack.length > 1 ? `返回 (${stack.length - 1})` : "返回"}</span>
              </button>
              {stack.length >= 2 && (
                <button
                  type="button"
                  className="bubei-dict-close-all"
                  aria-label="全部关闭回到原页"
                  title="清空查词栈，直接回到原页面"
                  onClick={closeAllWords}
                >
                  全部关闭
                </button>
              )}
            </div>
            {err && <div className="err-msg mt-12">{err}</div>}
            {!detail ? (
              <p className="muted" style={{ padding: "40px 0" }}>加载中…</p>
            ) : (
              <WordDetail
                key={`${top.id}-${detail.spelling}`}
                detail={detail}
                settings={settings}
                onNoteChange={(note) => {
                  dirtyRef.current.add(detail.spelling);
                  const next = { ...detail, note };
                  setCache(cacheKeyOf(top.spelling, top.bookId), next);
                  setDetail(next);
                }}
                onReload={reloadTop}
              />
            )}
          </div>
        </div>
      )}
    </WordOverlayCtx.Provider>
  );
}
