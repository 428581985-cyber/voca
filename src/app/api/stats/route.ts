import { withUser, ok } from "@/lib/api";
import { resolveToday } from "@/lib/dates";
import { getStudyStats } from "@/lib/stats";

export const GET = withUser(async (req, _ctx, user) => {
  const sp = new URL(req.url).searchParams;
  const rawDays = sp.get("days");
  const parsed = rawDays?.trim() ? Number(rawDays) : 180;
  const days = Number.isFinite(parsed) ? Math.min(365, Math.max(30, Math.trunc(parsed))) : 180;
  return ok(await getStudyStats(user.id, resolveToday(sp.get("date")), days));
});
