import { withUser, ok } from "@/lib/api";
import { buildTodayQueue, totals } from "@/lib/study";
import { resolveToday } from "@/lib/dates";

export const GET = withUser(async (req, _ctx, user) => {
  const sp = new URL(req.url).searchParams;
  const today = resolveToday(sp.get("date"));
  const rawMode = sp.get("mode");
  const mode = rawMode === "learn" || rawMode === "review" ? rawMode : "all";
  const [q, t] = await Promise.all([buildTodayQueue(user.id, today, { mode }), totals(user.id)]);
  return ok({ today, ...q, totals: t });
});
