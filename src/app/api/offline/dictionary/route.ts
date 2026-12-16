import { withUser, ok } from "@/lib/api";
import { prisma } from "@/lib/db";

/** 分页增量下载公共词典，游标只在同一轮快照中使用。 */
export const GET = withUser(async (req) => {
  const p = new URL(req.url).searchParams;
  const until = new Date(p.get("until") || Date.now());
  const since = new Date(p.get("since") || 0);
  const cursor = p.get("cursor");
  if (!Number.isFinite(+until) || !Number.isFinite(+since)) return ok({ words: [], next: null });
  const where = { createdAt: { lte: until }, OR: [{ createdAt: { gt: since } }, { dictUpdatedAt: { gt: since, lte: until } }] };
  const [words, total] = await Promise.all([
    prisma.word.findMany({ where, orderBy: { id: "asc" }, take: 750, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}), select: { id: true, spelling: true, display: true, phonetic: true, translation: true, exchange: true } }),
    prisma.word.count(),
  ]);
  return ok({ words, total, until: until.toISOString(), next: words.length === 750 ? words.at(-1)!.id : null });
});
