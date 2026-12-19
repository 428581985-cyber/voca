import { withUser, ok } from "@/lib/api";
import { buildTodayQueue, totals } from "@/lib/study";
import { resolveToday } from "@/lib/dates";

export const GET = withUser(async (req, _ctx, user) => {
  const sp = new URL(req.url).searchParams;
  const today = resolveToday(sp.get("date"));
  const rawMode = sp.get("mode");
  const mode = rawMode === "learn" || rawMode === "review" || rawMode === "leech" ? rawMode : "all";
  const free = sp.get("free") === "1";
  const statsOnly = sp.get("statsOnly") === "1";
  if (statsOnly) {
    const q = await buildTodayQueue(user.id, today, { mode, statsOnly: true });
    return ok({ today, ...q, totals: { learned: 0, mastered: 0 } });
  }
  const [q, t] = await Promise.all([buildTodayQueue(user.id, today, { mode, free }), totals(user.id)]);
  return ok({ today, ...q, totals: t });
});
