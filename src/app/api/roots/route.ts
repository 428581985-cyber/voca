import { ApiError, ok, withUser } from "@/lib/api";
import { getRootFamily } from "@/lib/roots";

export const GET = withUser(async (req, _ctx, user) => {
  const q = new URL(req.url).searchParams.get("q")?.trim();
  if (!q) throw new ApiError(400, "请输入词根");
  return ok(await getRootFamily(user.id, q));
});
