/** FSRS 是个人难度的唯一真相源：练习过程不再手动覆盖 difficulty，避免污染 FSRS 的稳定性与间隔计算。 */
export const INITIAL_DIFFICULTY = 5.5;
export function practiceDifficulty(difficulty: number | null | undefined, _passed: boolean): number {
  return difficulty ?? INITIAL_DIFFICULTY;
}

/** 按 FSRS 记忆稳定性 S（天）决定复习题型：S < 4 天看词+例句，4 ≤ S < 15 天盲听辨词，S ≥ 15 天听音拼写。 */
export function reviewTask(stability: number | null | undefined): "context" | "blind" | "spell" {
  if (stability == null || stability < 4) return "context";
  return stability >= 15 ? "spell" : "blind";
}

/** 保持签名兼容（FSRS 单核下不再由练习改写 difficulty）。 */
export function correctPracticeDifficulty(current: number, _previousDelta: number): number {
  return current;
}
