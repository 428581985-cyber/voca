"use client";

import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/client/api";
import Modal from "./Modal";
import { useWordOverlay } from "./WordOverlay";
import { useToast } from "./Toast";

type RootSiblingWord = {
  wordId: string;
  spelling: string;
  display: string | null;
  phonetic: string;
  def: string;
  status: "new" | "learning" | "mastered";
  formula: string;
};
type RootFamilyPayload = {
  root: string;
  meaning: string;
  total: number;
  masteredCount: number;
  learningCount: number;
  words: RootSiblingWord[];
};
type Props = { root: string | null; fallbackMeaning?: string; currentSpelling?: string; onClose: () => void };

const rootCache = new Map<string, RootFamilyPayload>();

export default function RootFamilyModal(props: Props) {
  const root = props.root?.replace(/^[-\s]+|[-\s]+$/g, "").toLowerCase();
  return root ? <RootFamilyContent key={root} {...props} root={root} /> : null;
}

function RootFamilyContent({ root, fallbackMeaning, currentSpelling, onClose }: Props & { root: string }) {
  const overlay = useWordOverlay();
  const { toast } = useToast();
  const [data, setData] = useState(() => rootCache.get(root));
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [addedIds, setAddedIds] = useState<Set<string>>(() => new Set());
  const running = useRef(false);

  useEffect(() => {
    if (rootCache.has(root)) return;
    let active = true;
    setError("");
    api<RootFamilyPayload>(`/api/roots?q=${encodeURIComponent(root)}`)
      .then((payload) => {
        rootCache.set(root, payload);
        if (active) setData(payload);
      })
      .catch((e: unknown) => {
        if (active) setError(e instanceof Error ? e.message : "加载失败，请稍后重试");
      });
    return () => { active = false; };
  }, [root, attempt]);

  const newWords = data?.words.filter((w) => w.status === "new" && !addedIds.has(w.wordId)) ?? [];
  async function addNewWords() {
    if (running.current || !newWords.length) return;
    running.current = true;
    setBusy(true);
    let count = 0;
    let completed = 0;
    try {
      const ids = [...new Set(newWords.map((w) => w.wordId))];
      for (let i = 0; i < ids.length; i += 500) {
        const batch = ids.slice(i, i + 500);
        const result = await api<{ count: number }>("/api/my-words", { method: "POST", json: { wordIds: batch } });
        count += result.count;
        completed += batch.length;
        setAddedIds((prev) => new Set([...prev, ...batch]));
      }
      toast(count > 0 ? `已加入「我的生词」${count} 个` : "这些词已在我的生词中");
    } catch (e) {
      toast(`${completed ? `已处理 ${completed} 个词，剩余词` : ""}加入失败：${e instanceof Error ? e.message : "请稍后重试"}`);
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  return (
    <Modal open onClose={onClose} className="root-modal">
      <div className="root-shell">
        <div className="root-head">
          <div className="root-title">-{data?.root.replace(/^[-\s]+|[-\s]+$/g, "") || root}-</div>
          <button type="button" onClick={onClose} aria-label="关闭同根词家族">×</button>
          <div className="root-meaning">{data?.meaning || fallbackMeaning}</div>
          {data && <div className="root-prog">
            <span>已掌握 {data.masteredCount} / {data.total} · 在学 {data.learningCount}</span>
            <div className="root-bar" role="progressbar" aria-label="词根家族掌握进度" aria-valuemin={0} aria-valuemax={data.total || 1} aria-valuenow={data.masteredCount}>
              <span style={{ display: "block", width: `${data.total ? Math.min(100, data.masteredCount / data.total * 100) : 0}%` }} />
            </div>
          </div>}
        </div>
        <div className="root-list" aria-busy={!data && !error}>
          {!data && !error && <p role="status">正在加载同根词…</p>}
          {error && <div role="alert">{error} <button type="button" onClick={() => setAttempt((n) => n + 1)}>重试</button></div>}
          {data?.words.map((w) => {
            const current = w.spelling.toLowerCase() === currentSpelling?.toLowerCase();
            return <button type="button" key={w.wordId} className={`root-row${current ? " current" : ""}`} aria-current={current ? "true" : undefined}
              onMouseEnter={() => overlay?.prefetchWordDetail(w.spelling)}
              onFocus={() => overlay?.prefetchWordDetail(w.spelling)}
              onClick={() => { onClose(); overlay?.openWord(w.spelling); }}>
              <span className={`root-status st-${w.status}`} aria-label={{ mastered: "已掌握", learning: "在学", new: "未学" }[w.status]}>●</span>
              <span className="root-word"><strong>{w.display || w.spelling}</strong>{current && <span className="root-current">当前</span>}
                {w.phonetic && <span className="root-phonetic">{w.phonetic}</span>}
                {w.formula && <small className="root-formula">{w.formula}</small>}
                <span className="root-def">{w.def}</span>
              </span>
            </button>;
          })}
          {data && !data.words.length && <p>暂无同根词</p>}
        </div>
        <div className="root-foot">
          <button type="button" disabled={busy || !newWords.length} onClick={addNewWords}>
            {busy ? "正在加入…" : `一键将未学词加入生词本（${newWords.length}）`}
          </button>
        </div>
      </div>
    </Modal>
  );
}
