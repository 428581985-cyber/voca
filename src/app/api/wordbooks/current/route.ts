import { z } from "zod";
import { withUser, ok, readJson, ApiError } from "@/lib/api";
import { prisma } from "@/lib/db";
import { getSettings, saveSettings } from "@/lib/settings";
import { getCurrentWordbookId } from "@/lib/study";

/** 支持多词库同时学习：action="toggle"(默认) 加入或移出在学列表；action="add" 确保加入 */
export const PUT = withUser(async (req, _ctx, user) => {
  const { wordbookId, action = "toggle" } = z.object({
    wordbookId: z.string(),
    action: z.enum(["toggle", "add", "remove", "set"]).optional(),
  }).parse(await readJson(req));

  const book = await prisma.wordbook.findFirst({ where: { id: wordbookId, OR: [{ type: "builtin" }, { ownerId: user.id }] } });
  if (!book) throw new ApiError(404, "词库不存在");

  const [settings, curId] = await Promise.all([getSettings(user.id), getCurrentWordbookId(user.id)]);
  const prev = settings.activeBookIds?.length ? settings.activeBookIds : (curId ? [curId] : []);
  let next: string[];
  let added = true;
  if (action === "set") {
    next = [wordbookId];
  } else if (action === "add") {
    next = prev.includes(wordbookId) ? prev : [...prev, wordbookId];
  } else if (action === "remove") {
    next = prev.filter((id) => id !== wordbookId);
    added = false;
  } else {
    if (prev.includes(wordbookId)) {
      next = prev.filter((id) => id !== wordbookId);
      added = false;
    } else {
      next = [...prev, wordbookId];
      added = true;
    }
  }

  await saveSettings(user.id, { activeBookIds: next });
  const primaryId = next[0] ?? null;
  if (primaryId) {
    await prisma.userCurrentWordbook.upsert({ where: { userId: user.id }, update: { wordbookId: primaryId }, create: { userId: user.id, wordbookId: primaryId } });
  } else {
    await prisma.userCurrentWordbook.deleteMany({ where: { userId: user.id } });
  }
  return ok({ currentId: primaryId, activeIds: next, added, name: book.name });
});
