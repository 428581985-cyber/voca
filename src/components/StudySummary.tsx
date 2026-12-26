"use client";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import CollectModal, { type CollectTarget } from "@/components/CollectModal";
import { useMe } from "@/lib/client/useMe";
import { api, localToday } from "@/lib/client/api";
import { speakWord, stopSpeaking, voiceKeyOf } from "@/lib/client/speech";
import "@/app/(app)/study/done/done.css";

export type SummaryItem = {
  spelling: string;
  display: string | null;
  phonetic: { us: string; uk: string } | null;
  meanings: Array<{ pos: string; defs: string[] }>;
  reviewLabel: string;
  sortDays?: number;
  mastered?: boolean;
};

export type SavedSummary = {
  items: SummaryItem[];
  totalDone: number;
  mode?: "all" | "learn" | "review" | "leech";
  masteredCount?: number;
  hasMore?: boolean;
  newN?: number;
  reviewN?: number;
  rate?: string;
  extra?: boolean;
};

function sortSummaryItems(items: SummaryItem[]): SummaryItem[] {
  return [...items].sort((a, b) => {
    const ma = a.mastered || a.reviewLabel === "已标熟" || a.reviewLabel === "已掌握" ? 1 : 0;
    const mb = b.mastered || b.reviewLabel === "已标熟" || b.reviewLabel === "已掌握" ? 1 : 0;
    if (ma !== mb) return ma - mb;
    return (a.sortDays ?? 9999) - (b.sortDays ?? 9999);
  });
}

function EyeOpenIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2 12s3.8-6.5 10-6.5S22 12 22 12s-3.8 6.5-10 6.5S2 12 2 12z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

function EyeClosedIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 10.5c2.2 3.2 5.4 4.8 9 4.8s6.8-1.6 9-4.8" />
      <path d="M6.5 13.8l-1.6 2.6" />
      <path d="M12 15.3v3" />
      <path d="M17.5 13.8l1.6 2.6" />
    </svg>
  );
}

export default function StudySummary({
  initial,
  onContinue,
}: {
  initial?: SavedSummary | null;
  onContinue?: (href: string) => void;
}) {
  const p = useSearchParams();
  const { settings } = useMe();
  const vk = voiceKeyOf(settings.accent, settings.voice);
  const newParam = Number(p.get("new") ?? 0);
  const reviewParam = Number(p.get("review") ?? 0);
  const masterParam = Number(p.get("master") ?? 0);
  const modeParam = p.get("mode");
  const moreParam = p.get("more");

  const [items, setItems] = useState<SummaryItem[]>(() => (initial?.items ? sortSummaryItems(initial.items) : []));
  const [totalDone, setTotalDone] = useState(() => initial?.totalDone ?? newParam + reviewParam);
  const [masteredCount, setMasteredCount] = useState(() => initial?.masteredCount ?? masterParam);
  const [summaryMode, setSummaryMode] = useState<string>(
    () => initial?.mode ?? modeParam ?? (reviewParam > 0 && newParam === 0 ? "review" : "learn"),
  );
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [collectFor, setCollectFor] = useState<CollectTarget | null>(null);
  const [fetchedHasMore, setHasMore] = useState<boolean | null>(() => (typeof initial?.hasMore === "boolean" ? initial.hasMore : null));
  const hasMore = initial && typeof initial.hasMore === "boolean"
    ? initial.hasMore
    : moreParam === "1"
      ? true
      : moreParam === "0"
        ? false
        : fetchedHasMore;
  const primaryActionRef = useRef<HTMLAnchorElement>(null);
  const restActionRef = useRef<HTMLAnchorElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || collectFor) return;
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"]')) return;
      const control = target?.closest('a, button, [role="button"]');
      if (control && control !== primaryActionRef.current && control !== restActionRef.current && e.key.toLowerCase() !== "e") return;
      const action = e.code === "Space" || e.key === " "
        ? primaryActionRef.current
        : e.key.toLowerCase() === "e"
          ? restActionRef.current ?? primaryActionRef.current
          : null;
      if (!action) return;
      e.preventDefault();
      action.click();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [collectFor]);

  useEffect(() => {
    stopSpeaking();
    if (initial) return () => stopSpeaking();

    let modeResolved = modeParam ?? (reviewParam > 0 && newParam === 0 ? "review" : "learn");
    let savedHasMore: boolean | null = null;
    try {
      const raw = sessionStorage.getItem("voca_last_summary");
      if (raw) {
        const parsed = JSON.parse(raw) as SavedSummary;
        if (Array.isArray(parsed.items)) setItems(sortSummaryItems(parsed.items));
        if (typeof parsed.totalDone === "number" && parsed.totalDone >= 0) setTotalDone(parsed.totalDone);
        if (typeof parsed.masteredCount === "number") setMasteredCount(parsed.masteredCount);
        if (typeof parsed.hasMore === "boolean") {
          savedHasMore = parsed.hasMore;
          setHasMore(parsed.hasMore);
        }
        if (parsed.mode) {
          setSummaryMode(parsed.mode);
          modeResolved = parsed.mode;
        }
      }
    } catch { /* ignore */ }

    if (moreParam === "0" || moreParam === "1" || savedHasMore !== null) return () => stopSpeaking();
    let alive = true;
    api<{ stats?: { newCount?: number; reviewCount?: number } }>(
      `/api/study/today?date=${localToday()}&mode=${modeResolved}&statsOnly=1`,
    ).then((r) => {
      if (!alive) return;
      const remain = modeResolved === "review" ? (r.stats?.reviewCount ?? 0) : modeResolved === "all" ? (r.stats?.newCount ?? 0) + (r.stats?.reviewCount ?? 0) : (r.stats?.newCount ?? 0);
      setHasMore(remain > 0);
    }).catch(() => {});

    return () => { alive = false; stopSpeaking(); };
  }, [initial, modeParam, newParam, reviewParam, moreParam]);

  const allExpanded = items.length > 0 && expanded.size === items.length;
  const toggleAll = () => {
    if (allExpanded) setExpanded(new Set());
    else setExpanded(new Set(items.map((x) => x.spelling)));
  };

  const toggleRow = (item: SummaryItem) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(item.spelling)) {
        next.delete(item.spelling);
      } else {
        next.add(item.spelling);
        speakWord(item.spelling, vk);
      }
      return next;
    });
  };

  const handleStudyClick = (href: string) => (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (!onContinue) return;
    e.preventDefault();
    onContinue(href);
  };

  const isReviewLike = summaryMode === "review" || summaryMode === "leech";
  const nextStudyHref = summaryMode === "leech"
    ? "/study?mode=leech"
    : summaryMode === "review"
      ? "/study?mode=review"
      : summaryMode === "all"
        ? "/study"
        : "/study?mode=learn";

  return (
    <main className="bubei-summary">
      <header className="summary-top">
        <Link className="summary-icon-btn" href="/home" aria-label="返回首页">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M15 18l-6-6 6-6" />
          </svg>
        </Link>
        <h1 className="summary-title">小结</h1>
        <button
          type="button"
          className="summary-icon-btn"
          aria-label={allExpanded ? "全部收起释义" : "全部展开释义"}
          title={allExpanded ? "全部收起释义" : "全部展开释义"}
          onClick={toggleAll}
        >
          {allExpanded ? <EyeClosedIcon /> : <EyeOpenIcon />}
        </button>
      </header>

      <div className="summary-list">
        {items.length === 0 ? (
          <div className="summary-empty">本组学习已完成</div>
        ) : (
          items.map((it) => {
            const open = expanded.has(it.spelling);
            const ipa = it.phonetic ? (settings.accent === "uk" ? it.phonetic.uk : it.phonetic.us) : "";
            return (
              <div
                key={it.spelling}
                className={"summary-row" + (open ? " open" : "")}
                role="button"
                tabIndex={0}
                onClick={() => toggleRow(it)}
                onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggleRow(it); } }}
              >
                {!open ? (
                  <div className="summary-collapsed">
                    <span className="summary-word">{it.display ?? it.spelling}</span>
                    <span className={"summary-due" + (it.mastered || it.reviewLabel === "已标熟" || it.reviewLabel === "已掌握" ? " mastered" : "")}>{it.reviewLabel}</span>
                  </div>
                ) : (
                  <div className="summary-expanded">
                    <div className="summary-exp-main">
                      <div className="summary-exp-head">
                        <span className="summary-word">{it.display ?? it.spelling}</span>
                        {ipa && <span className="summary-ipa">{ipa}</span>}
                      </div>
                      <div className="summary-defs">
                        {it.meanings.slice(0, 3).map((m, i) => (
                          <div className="summary-def-line" key={i}>
                            {m.pos && <span className="summary-pos">{m.pos}</span>}
                            <span>{m.defs.slice(0, 4).join("，")}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="summary-star"
                      aria-label="加入我的词库"
                      title="加入我的词库"
                      onClick={(e) => { e.stopPropagation(); setCollectFor({ spelling: it.spelling }); }}
                    >
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
                        <path d="M12 2.5l2.9 5.9 6.5.9-4.7 4.6 1.1 6.5L12 17.3l-5.8 3.1 1.1-6.5-4.7-4.6 6.5-.9L12 2.5z" />
                      </svg>
                    </button>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      <footer className="summary-footer">
        <div className="summary-count">
          {isReviewLike ? "本组已复习" : "本组已学"} <b>{totalDone}</b> 词
          {masteredCount > 0 && <> · 标熟 <b>{masteredCount}</b> 词</>}
        </div>
        <div className={"summary-actions" + (hasMore === false && !isReviewLike ? " single" : "")} aria-busy={hasMore === null}>
          {hasMore === null ? <span className="summary-action-placeholder" aria-hidden /> : hasMore === false ? (
            isReviewLike ? (
              <>
                <Link ref={primaryActionRef} className="summary-btn primary" href="/home" aria-keyshortcuts="Space E" title="休息一下（空格 / E）">
                  休息一下
                </Link>
                <Link ref={restActionRef} className="summary-btn ghost" href="/study?mode=review&free=1" onClick={handleStudyClick("/study?mode=review&free=1")} title="按遗忘风险继续自由巩固一组">
                  自由巩固一组
                </Link>
              </>
            ) : (
              <Link ref={primaryActionRef} className="summary-btn primary" href="/home" aria-keyshortcuts="Space E" title="休息一下（空格 / E）">
                今日已全部学完 · 休息一下
              </Link>
            )
          ) : (
            <>
              <Link ref={primaryActionRef} className="summary-btn primary" href={nextStudyHref} onClick={handleStudyClick(nextStudyHref)} aria-keyshortcuts="Space" title={isReviewLike ? "继续复习（空格）" : "再学一组（空格）"}>
                {isReviewLike ? "继续复习" : "再学一组"}
              </Link>
              <Link ref={restActionRef} className="summary-btn ghost" href="/home" aria-keyshortcuts="E" title="休息一下（E）">休息一下</Link>
            </>
          )}
        </div>
      </footer>

      <CollectModal target={collectFor} onClose={() => setCollectFor(null)} />
    </main>
  );
}
