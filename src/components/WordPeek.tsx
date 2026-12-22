"use client";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { api } from "@/lib/client/api";
import { navigateStudy } from "@/lib/client/offline";
import { speakWord, voiceKeyOf } from "@/lib/client/speech";
import type { WordStatus } from "@/lib/status";
import { IconSpeaker } from "./Icons";
import { useWordOverlay } from "./WordOverlay";

type Peek = {
  spelling: string;
  display?: string | null;
  status: WordStatus;
  phonetic: { us: string; uk: string } | null;
  core: string | null;
  meanings: Array<{ pos: string; defs: string[] }>;
  stopword?: boolean;
  lemmaOf?: { base: string; label: string } | null;
};

const cleanZh = (s: string) => s.replace(/\[[^\]]*\]\s*/g, "").replace(/【[^】]*】\s*/g, "").replace(/,\s*/g, "，").replace(/;\s*/g, "；").trim();
/** 对合并多词书后的释义按最小中文词义单元去重，避免复读机 */
const dedupDefs = (defs: string[], max = 4) => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of defs) {
    for (const part of cleanZh(raw).split(/[，；]+/)) {
      const p = part.trim();
      if (!p || seen.has(p)) continue;
      seen.add(p);
      out.push(p);
      if (out.length >= max) return out.join("；");
    }
  }
  return out.join("；");
};
const peekCache = new Map<string, Peek>();
const peekInflight = new Map<string, Promise<Peek>>();
const collectedCache = new Set<string>();

export function fetchPeek(word: string): Promise<Peek> {
  const key = word.trim().toLowerCase();
  const cached = peekCache.get(key);
  if (cached) return Promise.resolve(cached);
  const existing = peekInflight.get(key);
  if (existing) return existing;
  const p = api<Peek>(`/api/peek?w=${encodeURIComponent(key)}`)
    .then((d) => {
      peekCache.set(key, d);
      if (peekCache.size > 400) {
        const first = peekCache.keys().next().value;
        if (first) peekCache.delete(first);
      }
      return d;
    })
    .finally(() => { peekInflight.delete(key); });
  peekInflight.set(key, p);
  return p;
}

/** 鼠标悬停在单词上时静默预取，点下去直接 0 延迟瞬开 */
export function prefetchPeek(word: string) {
  const key = word.trim().toLowerCase();
  if (!key || peekCache.has(key) || peekInflight.has(key)) return;
  fetchPeek(key).catch(() => {});
}

export default function WordPeek({
  word,
  anchorRect,
  book,
  accent,
  voice = "female",
  onClose,
  onCollect,
  autoSpeak = true,
  bottom: bottomProp,
}: {
  word: string | null;
  anchorRect?: DOMRect | null;
  book?: string | null;
  accent: "us" | "uk";
  voice?: "female" | "male";
  onClose: () => void;
  onCollect?: (spelling: string) => void;
  autoSpeak?: boolean;
  bottom?: number | string;
}) {
  const vk = voiceKeyOf(accent, voice);
  const [query, setQuery] = useState<string | null>(word);
  const [data, setData] = useState<Peek | null>(null);
  const [dataQuery, setDataQuery] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [starredKeys, setStarredKeys] = useState<Set<string>>(() => new Set(collectedCache));
  const router = useRouter();
  const overlay = useWordOverlay();

  useEffect(() => { setQuery(word); }, [word]);

  useEffect(() => {
    if (!query) { setData(null); setDataQuery(null); return; }
    if (autoSpeak) speakWord(query, vk);
    overlay?.prefetchWordDetail(query, book);
    const cacheKey = query.trim().toLowerCase();
    const cached = peekCache.get(cacheKey);
    if (cached) {
      setData(cached);
      setDataQuery(query);
      setLoading(false);
      return;
    }
    let alive = true;
    setLoading(true);
    fetchPeek(query)
      .then((d) => {
        if (!alive) return;
        setData(d);
        setDataQuery(query);
      })
      .catch(() => { if (alive) { setData(null); setDataQuery(query); } })
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [query, vk, autoSpeak]);

  useEffect(() => {
    if (!word) return;
    const onDoc = (e: MouseEvent) => { const t = e.target as HTMLElement; if (!t.closest("#peek") && !t.closest(".w")) onClose(); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("mousedown", onDoc); document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDoc); document.removeEventListener("keydown", onKey); };
  }, [word, onClose]);

  const [posStyle, setPosStyle] = useState<React.CSSProperties>({ bottom: bottomProp ?? 124 });
  useEffect(() => {
    if (bottomProp !== undefined) { setPosStyle({ bottom: bottomProp }); return; }
    if (anchorRect && typeof window !== "undefined") {
      const belowTop = anchorRect.bottom + 10;
      const spaceBelow = window.innerHeight - belowTop - 96;
      if (spaceBelow >= 190) {
        setPosStyle({ top: belowTop, bottom: "auto" });
      } else {
        setPosStyle({ bottom: Math.max(110, window.innerHeight - anchorRect.top + 10), top: "auto" });
      }
      return;
    }
    const bar = document.querySelector<HTMLElement>(".rate-bar");
    if (bar) setPosStyle({ bottom: bar.offsetHeight + 12, top: "auto" });
  }, [word, anchorRect, bottomProp]);

  if (!word) return null;
  // 只有当前 query 与返回的数据严格对应时才展示对应释义和同族胶囊，彻底消除切换新词时的抽搐闪跳
  const ready = !loading && data != null && dataQuery === query;
  const shownWord = (ready ? (data.display ?? data.spelling) : null) ?? query ?? word;
  const canCollect = !!(ready && onCollect && !data.stopword && (data.core || data.meanings.length > 0 || data.phonetic));
  const spellingKey = ready ? data.spelling.trim().toLowerCase() : "";
  const isStarred = !!spellingKey && (starredKeys.has(spellingKey) || collectedCache.has(spellingKey));

  const pills: string[] = [];
  if (ready) {
    if (word.toLowerCase() !== data.spelling.toLowerCase()) pills.push(word, data.display ?? data.spelling);
    else if (data.lemmaOf?.base && data.lemmaOf.base.toLowerCase() !== shownWord.toLowerCase()) pills.push(shownWord, data.lemmaOf.base);
  }

  return (
    <div className="peek bubei-peek" id="peek" style={posStyle} onMouseDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()}>
      <div className={"peek-body" + (!ready ? " loading" : "")}>
        {pills.length > 1 && (
          <div className="peek-pills">
            {pills.map((p) => (
              <button
                key={p}
                type="button"
                className={"peek-pill" + (p.toLowerCase() === shownWord.toLowerCase() ? " active" : "")}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => { e.stopPropagation(); setQuery(p); }}
              >{p}</button>
            ))}
          </div>
        )}

        <div className="peek-top-row">
          <span className="peek-word">{shownWord}</span>
          {canCollect && (
            <button
              type="button"
              className={"peek-star" + (isStarred ? " starred" : "")}
              aria-label={isStarred ? "已加入我的词库" : "加入我的词库"}
              aria-pressed={isStarred}
              title={isStarred ? "已加入我的词库" : "加入我的词库"}
              onClick={(e) => {
                e.stopPropagation();
                if (!data) return;
                const key = data.spelling.trim().toLowerCase();
                collectedCache.add(key);
                setStarredKeys((prev) => {
                  if (prev.has(key)) return prev;
                  const next = new Set(prev);
                  next.add(key);
                  return next;
                });
                onCollect!(data.spelling);
              }}
            >
              <svg viewBox="0 0 24 24" fill={isStarred ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
                <path d="M12 2.5l2.9 5.9 6.5.9-4.7 4.6 1.1 6.5L12 17.3l-5.8 3.1 1.1-6.5-4.7-4.6 6.5-.9L12 2.5z" />
              </svg>
            </button>
          )}
        </div>

        <div className="peek-phone-row" onClick={(e) => { e.stopPropagation(); speakWord((ready ? data.spelling : query) ?? word, vk); }}>
          <span className="spk-ico"><IconSpeaker /></span>
          <span className="phonetic">{ready && data.phonetic ? (accent === "uk" ? data.phonetic.uk : data.phonetic.us) : "—"}</span>
        </div>

        <div className="peek-def">
          {!ready ? (
            <span className="faint">查询中…</span>
          ) : data.stopword ? (
            <span className="faint">常用功能词</span>
          ) : data.meanings?.length ? (
            data.meanings.slice(0, 3).map((m, i) => (
              <div className="peek-def-line" key={i}>
                {m.pos && <span className="peek-pos">{m.pos}</span>}
                <span>{dedupDefs(m.defs)}</span>
              </div>
            ))
          ) : data.core ? (
            <div className="peek-def-line">{cleanZh(data.core)}</div>
          ) : (
            <span className="faint">暂无释义</span>
          )}
        </div>
      </div>

      <button
        type="button"
        className="peek-more-link"
        onClick={(e) => {
          e.stopPropagation();
          const target = (ready ? data.spelling : query) ?? word;
          if (overlay && target) {
            onClose();
            overlay.openWord(target, book ?? null);
            return;
          }
          navigateStudy(`/word/${encodeURIComponent(target)}${book ? `?book=${book}` : ""}`, (url) => router.push(url, { scroll: false }));
        }}
      >
        查看详细释义 <span>›</span>
      </button>
    </div>
  );
}
