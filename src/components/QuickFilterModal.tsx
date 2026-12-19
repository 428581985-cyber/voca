"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, localToday } from "@/lib/client/api";
import { speakWord, voiceKeyOf } from "@/lib/client/speech";
import Modal from "./Modal";
import { useToast } from "./Toast";
import { useUser } from "./UserContext";

/** 一批多少个词：24 个刚好在桌面 3 列 / 手机 2 列里排满一屏，5 分钟能过好几批 */
const BATCH = 24;

type QfWord = {
  id: string;
  spelling: string;
  display?: string | null;
  pos?: string | null;
  def?: string | null;
  phonetic?: string | null;
};

/**
 * 「极速筛熟词」弹窗：从这本词书里拉一批「未开始」的词，只显英文，认得的点一下打勾，
 * 全部点完一次批量标成已掌握。右上角的「释义」小按钮可以临时揭开中文，防止把生词误标熟。
 */
export default function QuickFilterModal({
  open,
  onClose,
  bookId,
  bookName,
  onMastered,
}: {
  open: boolean;
  onClose: () => void;
  bookId: string;
  bookName: string;
  onMastered?: (count: number) => void;
}) {
  const { toast } = useToast();
  const user = useUser();
  const [rows, setRows] = useState<QfWord[]>([]);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [peeked, setPeeked] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [cursor, setCursor] = useState(0);
  const [totalSeen, setTotalSeen] = useState(0);
  const [totalMastered, setTotalMastered] = useState(0);
  // 每拉一批换一个流水号：慢请求回来时若已换批，直接丢掉，避免把旧词盖到新批上
  const seq = useRef(0);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  const loadBatch = useCallback(async (next: number) => {
    const my = ++seq.current;
    setLoading(true);
    setErr("");
    try {
      const data = await api<{ rows: QfWord[]; nextCursor: number | null }>(
        `/api/wordbooks/${encodeURIComponent(bookId)}/words?status=new&sort=freq&cursor=${next}&limit=${BATCH}`,
      );
      if (!alive.current || my !== seq.current) return;
      const list = data.rows ?? [];
      setRows(list);
      setPicked(new Set());
      setPeeked(new Set());
      setTotalSeen((n) => n + list.length);
      // nextCursor 为 null 说明这本已经没有更多「未开始」的词了，下一批从头再来一遍会立刻返回空
      setCursor(next > 0 && data.nextCursor === null ? 0 : data.nextCursor ?? 0);
    } catch (e) {
      if (!alive.current || my !== seq.current) return;
      setRows([]);
      setErr(e instanceof Error ? e.message : "加载失败，请稍后重试");
    } finally {
      if (alive.current && my === seq.current) setLoading(false);
    }
  }, [bookId]);

  // 每次打开都重新开始一轮：清空累计，拉第一批
  useEffect(() => {
    if (!open) return;
    setTotalSeen(0);
    setTotalMastered(0);
    setCursor(0);
    setPicked(new Set());
    setPeeked(new Set());
    void loadBatch(0);
  }, [open, loadBatch]);

  const vk = voiceKeyOf(user?.settings.accent ?? "us", user?.settings.voice ?? "female");

  const toggle = (id: string) => {
    setPicked((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id); else n.add(id);
      return n;
    });
  };
  const peek = (id: string) => {
    setPeeked((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id); else n.add(id);
      return n;
    });
  };

  const skip = () => { if (!busy && !loading) void loadBatch(cursor); };

  const commit = async () => {
    const ids = Array.from(picked);
    if (!ids.length) { void loadBatch(cursor); return; }
    setBusy(true);
    try {
      const r = await api<{ done: number }>("/api/study/rate-batch", {
        method: "POST",
        json: { wordIds: ids, result: "master", date: localToday(), wordbookId: bookId },
      });
      const done = r?.done ?? ids.length;
      const nextTotal = totalMastered + done;
      setTotalMastered(nextTotal);
      onMastered?.(done);
      toast(`已标熟 ${done} 个`);
      void loadBatch(cursor);
    } catch (e) {
      toast(e instanceof Error ? e.message : "标熟失败，请稍后重试");
    } finally {
      setBusy(false);
    }
  };

  const pickedN = picked.size;

  return (
    <Modal open={open} onClose={onClose} className="qf-modal">
      <div className="qf-head">
        <div>
          <h3 className="modal-title">极速筛熟词</h3>
          <p className="qf-sub">
            {bookName} · 点认得的词打勾，一次标熟；不确定的按「释义」揭开核对
          </p>
        </div>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>关闭</button>
      </div>

      {err && <p className="qf-err">{err}</p>}

      {loading && !rows.length ? (
        <p className="qf-empty">正在挑词…</p>
      ) : !rows.length ? (
        <p className="qf-empty">这本词书里已经没有「未开始」的词了 🎉</p>
      ) : (
        <div className="qf-grid">
          {rows.map((w) => {
            const on = picked.has(w.id);
            const showDef = peeked.has(w.id);
            const def = (w.def || "").trim();
            return (
              <button
                key={w.id}
                type="button"
                className={"qf-chip" + (on ? " known" : "")}
                aria-pressed={on}
                onClick={() => toggle(w.id)}
                title={on ? "再点一下取消" : "认识，标熟"}
              >
                <span className="qf-word" onClick={(e) => { e.stopPropagation(); void speakWord(w.spelling, vk); }}>
                  {w.display || w.spelling}
                </span>
                {showDef && <span className="qf-def">{def || "暂无释义"}</span>}
                {on && <span className="qf-check" aria-hidden="true">✓</span>}
                <span className="qf-peek-btn" role="button" tabIndex={-1}
                  onClick={(e) => { e.stopPropagation(); peek(w.id); }}
                  title="临时看释义">
                  {showDef ? "收起" : "释义"}
                </span>
              </button>
            );
          })}
        </div>
      )}

      <div className="qf-foot">
        <span className="qf-count">
          已选 <b>{pickedN}</b> 个熟词 · 本轮已筛掉 <b>{totalMastered}</b> 词
          <span className="qf-seen">（已过 {totalSeen} 词）</span>
        </span>
        <div className="qf-actions">
          <button type="button" className="btn btn-ghost btn-sm" onClick={skip} disabled={loading || busy}>跳过这批</button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>关闭</button>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => void commit()} disabled={loading || busy}>
            {busy ? "提交中…" : pickedN ? `标熟并下一批（${pickedN}）` : "下一批"}
          </button>
        </div>
      </div>
    </Modal>
  );
}
