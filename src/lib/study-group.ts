/** 一组结束时，小于一定数量的零头一起背完，避免另开孤零零的一组。 */
export const groupTailTolerance = (groupSize: number) => Math.max(4, Math.floor(groupSize * 0.3));

export function smartGroupGoal(remaining: number, groupSize: number): number {
  if (remaining <= groupSize) return remaining;
  return remaining - groupSize <= groupTailTolerance(groupSize) ? remaining : groupSize;
}

type GroupItem = {
  wordId: string;
  stage: number;
  active: boolean;
  dueAt: number;
  graduated: boolean;
  mastered: boolean;
  lapsed?: boolean;
  practiceRated?: boolean;
};

/** 重新进入复习时，以当前待复习名单重新组词；只沿用题内进度，不沿用旧总数。 */
export function reconcileReviewGroup<T extends GroupItem>(
  saved: { pool: T[]; done: number; curId: string | null },
  fresh: T[],
  reviewIds: readonly string[],
  groupSize: number,
  mergeTail = true,
) {
  const eligible = new Set(reviewIds);
  const freshById = new Map(fresh.map((it) => [it.wordId, it]));
  const seen = new Set<string>();
  const pending = saved.pool.filter((it) => {
    if (it.graduated || it.mastered || !eligible.has(it.wordId) || seen.has(it.wordId)) return false;
    seen.add(it.wordId);
    return true;
  }).map((it) => {
    const latest = freshById.get(it.wordId);
    return latest ? {
      ...it, ...latest,
      stage: it.stage, active: it.active, dueAt: it.dueAt,
      lapsed: it.lapsed, practiceRated: it.practiceRated,
    } : it;
  });
  // 已完成的部分不重背；正常续背不因反复刷新而不断多加一整组。自由巩固模式禁用尾数合并，始终稳定为 groupSize。
  const slots = Math.min(eligible.size, Math.max(0, groupSize - saved.done, pending.length));
  const goal = mergeTail && eligible.size - slots <= groupTailTolerance(groupSize) ? eligible.size : slots;
  const additions = fresh.filter((it) => {
    if (!eligible.has(it.wordId) || seen.has(it.wordId)) return false;
    seen.add(it.wordId);
    return true;
  });
  const remaining = [...pending, ...additions].slice(0, goal);
  const completed = saved.pool.filter((it) => (it.graduated || it.mastered) && !eligible.has(it.wordId));
  return {
    pool: [...completed, ...remaining],
    total: saved.done + remaining.length,
    curId: remaining.some((it) => it.wordId === saved.curId) ? saved.curId : null,
  };
}
