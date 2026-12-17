"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import WordDetail from "@/components/WordDetail";
import { api, localToday } from "@/lib/client/api";
import { useMe } from "@/lib/client/useMe";
import { emitWordChanged } from "@/lib/client/word-events";
import type { WordDetail as Detail } from "@/lib/study";

const OUT_MS = 170;
const reduceMotion = () => typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** 1:1 对齐《不背单词》详细查词浮层/独立页（无冗余顶栏/AI选择框，右下角悬浮圆形关闭按钮） */
export default function WordScreen({ mode, spelling, initial, initialError = "" }: { mode: "page" | "overlay"; spelling: string; initial: Detail | null; initialError?: string }) {
  const router = useRouter();
  const pathname = usePathname();
  const { settings } = useMe();
  const [detail, setDetail] = useState<Detail | null>(initial);
  const [err, setErr] = useState(initialError);
  const [closing, setClosing] = useState(false);
  const dirty = useRef(false);

  const bookId = detail?.bookId ?? null;
  const load = useCallback(async () => {
    try {
      const d = await api<Detail>(`/api/words/${encodeURIComponent(spelling)}?date=${localToday()}${bookId ? `&book=${bookId}` : ""}`);
      setDetail(d);
      return d;
    } catch (e) { setErr((e as Error).message); return null; }
  }, [spelling, bookId]);

  const fromUrlRef = useRef<string | null>(null);
  useEffect(() => {
    try {
      const saved = sessionStorage.getItem("voca_word_from");
      if (saved && !saved.startsWith("/word/")) {
        fromUrlRef.current = saved;
        router.prefetch(saved);
        return;
      }
      if (document.referrer) {
        const ref = new URL(document.referrer);
        if (ref.origin === window.location.origin && !ref.pathname.startsWith("/word/")) {
          const url = ref.pathname + ref.search;
          fromUrlRef.current = url;
          router.prefetch(url);
        }
      }
    } catch { /* ignore */ }
  }, [router]);

  const close = useCallback(() => {
    if (mode === "overlay") {
      router.back();
      return;
    }
    const from = fromUrlRef.current;
    if (from) {
      router.replace(from);
      return;
    }
    if (typeof window !== "undefined" && window.history.length > 1) {
      router.back();
    } else {
      router.replace("/home");
    }
  }, [mode, router]);

  useEffect(() => {
    if (!closing) return;
    const back = setTimeout(() => router.back(), reduceMotion() ? 0 : OUT_MS);
    const reset = setTimeout(() => setClosing(false), 900);
    return () => { clearTimeout(back); clearTimeout(reset); };
  }, [closing, router]);

  useEffect(() => () => { if (dirty.current) emitWordChanged(spelling); }, [spelling]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || document.querySelector(".modal-backdrop.open, #peek")) return;
      close();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [close]);

  const isActiveOverlay = mode === "overlay" && pathname.startsWith("/word/");

  // 用安全的 overflow:hidden 锁住底层滚动，离开 /word/ 立刻恢复，彻底避免返回黑屏
  useEffect(() => {
    if (!isActiveOverlay) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = prev; };
  }, [isActiveOverlay]);

  if (mode === "overlay" && !isActiveOverlay) return null;

  return (
    <div className={"word-sheet bubei-dict-sheet" + (closing ? " closing" : "")} role="dialog" aria-modal="true" aria-label="单词详情">
      <div className="bubei-dict-container">
        <div className="bubei-dict-topbar">
          <button type="button" className="bubei-dict-back" aria-label="返回" onClick={close}>
            <span className="bubei-back-arrow">‹</span>
            <span>返回</span>
          </button>
        </div>
        {err && <div className="err-msg mt-12">{err}</div>}
        {!detail ? (
          <p className="muted" style={{ padding: "40px 0" }}>加载中…</p>
        ) : (
          <WordDetail
            detail={detail}
            settings={settings}
            onNoteChange={(note) => { dirty.current = true; setDetail({ ...detail, note }); }}
            onReload={load}
          />
        )}
      </div>
    </div>
  );
}
