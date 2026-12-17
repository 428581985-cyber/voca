export default function DifficultyBadge({ difficulty, lapses = 0 }: { difficulty: number | null | undefined; lapses?: number }) {
  if (difficulty == null) return null;
  const leech = difficulty >= 7.5 || lapses >= 2;
  return <span className={"bubei-leech-pill" + (leech ? "" : " difficulty-normal")} title="FSRS 个人难度（1–10）：越高表示越容易忘；复习题型由记忆稳定性 S 自动升级" aria-live="polite">
    {leech ? "顽固" : "难度"} · {difficulty.toFixed(1)}
  </span>;
}
