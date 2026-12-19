import { withUser, ok } from "@/lib/api";
import { prisma } from "@/lib/db";
import { buildTodayQueue, scopeOfBook, toProgressState, schedulerOptions } from "@/lib/study";
import { resolveToday } from "@/lib/dates";
import { buildWordFingerprint } from "@/lib/offline-fingerprint";

export const GET = withUser(async (req, _ctx, user) => {
  const params = new URL(req.url).searchParams;
  const today = resolveToday(params.get("date"));
  const keep = (params.get("keep") || "").split(",").filter(Boolean).slice(0, 100);
  const [queue, progress, personal, scheduler] = await Promise.all([
    buildTodayQueue(user.id, today, { mode: "learn", poolSize: 100 }),
    prisma.userWordProgress.findMany({ where: { userId: user.id, OR: [{ status: "learning" }, { status: "new", difficulty: { not: null } }] }, include: { word: { select: { spelling: true, display: true } } } }),
    // 生词本按最新添加优先，即使暂时没有选为在学词库，也先为它预留名额。
    prisma.wordbookWord.findMany({ where: { wordbook: { ownerId: user.id, type: { not: "builtin" } }, word: { progress: { none: { userId: user.id, scope: "", status: { in: ["learning", "mastered", "removed"] } } } } }, orderBy: { sortOrder: "desc" }, take: 100, distinct: ["wordId"], select: { wordId: true, wordbookId: true, word: { select: { spelling: true } } } }),
    schedulerOptions(),
  ]);
  const scope = await scopeOfBook(user.id, queue.bookId);
  const activeBooks = queue.settings.activeBookIds.length ? queue.settings.activeBookIds : queue.bookId ? [queue.bookId] : [];
  const [retained, excluded] = await Promise.all([
    keep.length ? prisma.wordbookWord.findMany({ where: { wordbookId: { in: activeBooks }, wordId: { in: keep }, word: { progress: { none: { userId: user.id, scope, status: { in: ["learning", "mastered", "removed"] } } } } }, distinct: ["wordId"], select: { wordId: true, word: { select: { spelling: true } } } }) : Promise.resolve([]),
    prisma.userWordProgress.findMany({ where: { userId: user.id, OR: [{ status: { in: ["mastered", "removed"] } }, { lastReview: new Date(`${today}T00:00:00Z`) }] }, select: { wordId: true, scope: true, status: true } }),
  ]);
  retained.sort((a, b) => keep.indexOf(a.wordId) - keep.indexOf(b.wordId));
  const personalScopes = new Map(await Promise.all([...new Set(personal.map((w) => w.wordbookId))].map(async (id) => [id, await scopeOfBook(user.id, id)] as const)));
  const active = progress.map((p) => ({ wordId: p.wordId, spelling: p.word.spelling, display: p.word.display, bookId: p.scope || queue.bookId, scope: p.scope, progress: toProgressState(p), kind: p.status === "new" ? "new" as const : "review" as const }));
  const candidates = [...retained.map((w) => ({ wordId: w.wordId, spelling: w.word.spelling, bookId: queue.bookId, scope, kind: "new" as const })), ...queue.items.map((w) => ({ ...w, bookId: queue.bookId, scope }))];
  const seen = new Set(active.map((w) => `${w.scope}:${w.wordId}`));
  const news = candidates.filter((w) => { const k = `${w.scope}:${w.wordId}`; if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 100);
  // 生词本另留最近100词的优先缓冲，不挤占其他在学词库的100个候选名额。
  const byProgress = new Map(progress.map((p) => [`${p.scope}:${p.wordId}`, toProgressState(p)]));
  const collected = personal.map((w) => ({ wordId: w.wordId, spelling: w.word.spelling, bookId: w.wordbookId, scope: personalScopes.get(w.wordbookId) || "", kind: "new" as const, progress: byProgress.get(`${personalScopes.get(w.wordbookId) || ""}:${w.wordId}`) }));
  const targets = new Map<string, (typeof active)[number] | (typeof news)[number] | (typeof collected)[number]>();
  for (const w of [...collected.slice(0, 10), ...active.sort((a, b) => (a.progress.dueDate || "").localeCompare(b.progress.dueDate || "")), ...collected.slice(10), ...news]) {
    const key = `${w.scope}:${w.wordId}`;
    if (!targets.has(key)) targets.set(key, w);
  }
  const targetList = [...targets.values()];
  const targetWordIds = [...new Set(targetList.map((w) => w.wordId))];
  const [wordStamps, noteStamps] = targetWordIds.length
    ? await Promise.all([
        prisma.word.findMany({
          where: { id: { in: targetWordIds } },
          select: {
            id: true,
            dictUpdatedAt: true,
            aiDeepseek: { select: { generatedAt: true } },
            aiOpenai: { select: { generatedAt: true } },
          },
        }),
        prisma.userWordNote.findMany({
          where: { userId: user.id, wordId: { in: targetWordIds } },
          select: { wordId: true, updatedAt: true },
        }),
      ])
    : [[], []];
  const wordStampMap = new Map(wordStamps.map((w) => [w.id, w]));
  const noteStampMap = new Map(noteStamps.map((n) => [n.wordId, n.updatedAt]));
  const targetsWithFp = targetList.map((t) => {
    const ws = wordStampMap.get(t.wordId);
    return {
      ...t,
      fp: buildWordFingerprint({
        dictUpdatedAt: ws?.dictUpdatedAt,
        deepseekAt: ws?.aiDeepseek?.generatedAt,
        openaiAt: ws?.aiOpenai?.generatedAt,
        noteUpdatedAt: noteStampMap.get(t.wordId),
      }),
    };
  });
  const { extToken: _token, ...safeSettings } = queue.settings;
  void _token;
  return ok({ today, bookId: queue.bookId, scope, settings: { ...safeSettings, extToken: "" }, scheduler, targets: targetsWithFp, nextNewIds: news.map((w) => w.wordId), excluded });
});
