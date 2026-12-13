import { withUser, ok } from "@/lib/api";
import { ensureExtToken } from "@/lib/my-words";

/** 获取当前用户的浏览器插件同步 Token（首次调用自动生成） */
export const GET = withUser(async (_req, _ctx, user) => {
  const token = await ensureExtToken(user.id, false);
  return ok({ token });
});

/** 重新生成浏览器插件同步 Token（旧 Token 立即失效） */
export const POST = withUser(async (_req, _ctx, user) => {
  const token = await ensureExtToken(user.id, true);
  return ok({ token });
});
