import { ApiError, withUser, ok } from "@/lib/api";
import { getStudyDayDetail } from "@/lib/stats";

export const GET = withUser(async (req, _ctx, user) => {
  const date = new URL(req.url).searchParams.get("date");
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new ApiError(400, "日期格式应为 YYYY-MM-DD", "invalid");
  }
  const parsed = new Date(date + "T00:00:00Z");
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new ApiError(400, "日期不存在", "invalid");
  }
  return ok(await getStudyDayDetail(user.id, date));
});
