"use client";
import { useEffect, useRef, useState } from "react";

/** 单格数字轮盘：数值增大向上滚，数值减小向下滚 */
function DigitReel({ from, to, dir, animKey }: { from: string; to: string; dir: "up" | "down" | "none"; animKey: number }) {
  if (dir === "none" || from === to || !/^\d$/.test(to)) {
    return <span>{to}</span>;
  }
  const topChar = dir === "up" ? from : to;
  const botChar = dir === "up" ? to : from;
  return (
    <span className="diff-reel" aria-hidden>
      <span key={animKey} className={`diff-reel-strip diff-roll-${dir}`}>
        <span>{topChar}</span>
        <span>{botChar}</span>
      </span>
    </span>
  );
}

export default function DifficultyBadge({
  difficulty,
  prevDifficulty,
  lapses = 0,
}: {
  difficulty: number | null | undefined;
  prevDifficulty?: number | null;
  lapses?: number;
}) {
  const prevRef = useRef<number | null>(prevDifficulty ?? difficulty ?? null);
  const [roll, setRoll] = useState<{ from: number; to: number; dir: "up" | "down" | "none"; key: number }>({
    from: prevDifficulty ?? difficulty ?? 0,
    to: difficulty ?? 0,
    dir: "none",
    key: 0,
  });

  useEffect(() => {
    if (difficulty == null) return;
    const from = prevRef.current;
    prevRef.current = difficulty;
    if (from == null) return;
    const fromStr = from.toFixed(1);
    const toStr = difficulty.toFixed(1);
    if (fromStr === toStr) return;
    const dir = Number(toStr) > Number(fromStr) ? "up" : "down";
    setRoll((r) => ({ from, to: difficulty, dir, key: r.key + 1 }));
    const id = window.setTimeout(() => {
      setRoll((r) => (r.dir === "none" ? r : { ...r, dir: "none" }));
    }, 900);
    return () => window.clearTimeout(id);
  }, [difficulty]);

  if (difficulty == null) return null;
  const leech = difficulty >= 7.5 || lapses >= 2;
  const toStr = difficulty.toFixed(1);
  const fromStr = roll.from.toFixed(1);
  // 右对齐补齐空格，保证 9.8 → 10.0 等进位时每一位精准对应滚动
  const maxLen = Math.max(fromStr.length, toStr.length);
  const fPad = fromStr.padStart(maxLen, " ");
  const tPad = toStr.padStart(maxLen, " ");
  const label = `${leech ? "顽固" : "难度"} · ${toStr}`;

  return (
    <span
      className={
        "bubei-leech-pill" +
        (leech ? "" : " difficulty-normal") +
        (roll.dir === "up" ? " diff-up" : roll.dir === "down" ? " diff-down" : "")
      }
      title="当前单词的个人难度（1–10）：越高表示越容易忘；作答时按 FSRS 实时滚动预览"
      aria-label={label}
      aria-live="polite"
    >
      <span aria-hidden>{leech ? "顽固" : "难度"} · </span>
      <span className="diff-num" aria-hidden>
        {tPad.split("").map((ch, i) =>
          ch === " " ? null : (
            <DigitReel
              key={`${i}-${ch === "." ? "dot" : "d"}`}
              from={fPad[i] === " " ? "0" : fPad[i]}
              to={ch}
              dir={roll.dir}
              animKey={roll.key}
            />
          )
        )}
      </span>
    </span>
  );
}
