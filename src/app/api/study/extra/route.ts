import { withUser, ok } from "@/lib/api";
import { buildTodayQueue } from "@/lib/study";
import { resolveToday } from "@/lib/dates";
import { getConfigInt } from "@/lib/config";

/** 再学一组：额外 N 个新词（N 读配置） */
export const GET = withUser(async (req, _ctx, user) => {
  const today = resolveToday(new URL(req.url).searchParams.get("date"));
  const q = await buildTodayQueue(user.id, today, { mode: "learn" });
  return ok({ today, items: q.items.filter((i) => i.kind === "new"), groupGoal: q.groupGoal, completedIds: q.completedIds, stats: q.stats, settings: q.settings, hasBook: q.hasBook, bookId: q.bookId });
});
