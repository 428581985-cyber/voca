export default function DifficultyBadge({ difficulty, lapses = 0 }: { difficulty: number | null | undefined; lapses?: number }) {
  if (difficulty == null) return null;
  const leech = difficulty >= 7.5 || lapses >= 2;
  return <span className={"bubei-leech-pill" + (leech ? "" : " difficulty-normal")} title="个人困难值：答对降低，答错升高；≤5 开放盲听，≤3 开放听音拼写" aria-live="polite">
    {leech ? "顽固" : "难度"} · {difficulty.toFixed(1)}
  </span>;
}
