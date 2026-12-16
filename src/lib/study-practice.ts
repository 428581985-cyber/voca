/** 个人困难值随每次检索反馈变化；练习不增加跨日复习次数或改变复习日期。 */
export const INITIAL_DIFFICULTY = 5.5;
export function practiceDifficulty(difficulty: number | null | undefined, passed: boolean): number {
  return Math.round(Math.max(1, Math.min(10, (difficulty ?? INITIAL_DIFFICULTY) + (passed ? -0.3 : 0.8))) * 100) / 100;
}

/** 未建立个人难度记录时保留例句；不会因为复习次数多而自动升级。 */
export function reviewTask(difficulty: number | null | undefined): "context" | "blind" | "spell" {
  if (difficulty == null || difficulty > 5) return "context";
  return difficulty <= 3 ? "spell" : "blind";
}

/** 同一题从「认识」改成「记错了」时撤销原来的降幅，只记录一次遗忘反馈。 */
export function correctPracticeDifficulty(current: number, previousDelta: number): number {
  return practiceDifficulty(current - previousDelta, false);
}
