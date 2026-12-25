import { z } from "zod";
import { withUser, ok, readJson, ApiError } from "@/lib/api";
import { prisma } from "@/lib/db";
import { getOrCreateWord } from "@/lib/dict-db";
import { isValidWord, normalizeWord } from "@/lib/words";
import { GLOBAL_SCOPE, getCurrentWordbookId } from "@/lib/study";
import { addWordsToMyWordsAndReset, getMyWordSources, type WordSource } from "@/lib/my-words";
import { getSettings } from "@/lib/settings";
import { wordCore } from "@/lib/word-view";
import { deriveStatus, pieProgress } from "@/lib/status";
import { retrievability } from "@/lib/scheduler";
import { fromDate, resolveToday } from "@/lib/dates";

/**
 * 统一的「我的生词」接口：
 * 汇总用户所有非内置词库（网页标星、导入生词本、后续浏览器/手机划词）里的去重单词，
 * 按最新加入倒序展示。
 */
export const GET = withUser(async (req, _ctx, user) => {
  const today = resolveToday(new URL(req.url).searchParams.get("date"));
  const [books, settings, currentId, sources] = await Promise.all([
    prisma.wordbook.findMany({
      where: { ownerId: user.id, type: { not: "builtin" } },
      orderBy: { createdAt: "asc" },
      select: { id: true, name: true },
    }),
    getSettings(user.id),
    getCurrentWordbookId(user.id),
    getMyWordSources(user.id),
  ]);
  const primaryBook = books[0] ?? null;
  const activeSet = new Set(settings.activeBookIds?.length ? settings.activeBookIds : currentId ? [currentId] : []);
  const isCurrent = books.some((b) => activeSet.has(b.id));

  if (!books.length) {
    return ok({ words: [], total: 0, bookId: null, isCurrent: false });
  }

  const bookIds = books.map((b) => b.id);
  const rows = await prisma.wordbookWord.findMany({
    where: { wordbookId: { in: bookIds } },
    orderBy: [{ sortOrder: "desc" }],
    select: {
      wordId: true,
      word: {
        select: {
          id: true,
          spelling: true,
          display: true,
          phonetic: true,
          translation: true,
          progress: {
            where: { userId: user.id, scope: GLOBAL_SCOPE },
            select: { status: true, interval: true, stability: true, difficulty: true, reps: true, lapses: true, dueDate: true, lastReview: true },
            take: 1,
          },
        },
      },
    },
  });

  const seen = new Set<string>();
  const masteredWordIds: string[] = [];
  const words: Array<{
    wordId: string;
    spelling: string;
    display: string | null;
    phonetic: string;
    pos: string;
    def: string;
    status: string;
    pie: number;
    source: WordSource;
    difficulty: number | null;
    stability: number | null;
    retrievability: number | null;
    lapses: number;
    isLeech: boolean;
  }> = [];

  for (const r of rows) {
    if (seen.has(r.wordId)) continue;
    seen.add(r.wordId);
    const prog = r.word.progress[0];
    const st = prog?.status ?? "new";
    if (st === "mastered") {
      masteredWordIds.push(r.wordId);
      continue;
    }
    const core = wordCore({ translation: r.word.translation }, null);
    const diff = prog?.difficulty != null ? Number(prog.difficulty.toFixed(1)) : null;
    const stab = prog?.stability != null ? Number(prog.stability.toFixed(2)) : null;
    const retr = prog && st === "learning" && prog.stability != null
      ? retrievability(
          {
            interval: prog.interval,
            stability: prog.stability,
            difficulty: prog.difficulty,
            reps: prog.reps,
            lapses: prog.lapses,
            status: st,
            dueDate: fromDate(prog.dueDate),
            lastReview: fromDate(prog.lastReview),
          },
          {},
          today,
        )
      : null;
    const lapses = prog?.lapses ?? 0;
    const reps = prog?.reps ?? 0;
    const isLeech = (diff != null && diff >= 7.5 && reps >= 1) || (lapses >= 2 && (stab ?? 0) < 15);
    words.push({
      wordId: r.word.id,
      spelling: r.word.spelling,
      display: r.word.display,
      phonetic: r.word.phonetic ?? "",
      pos: core.pos,
      def: core.def ?? "",
      status: st,
      pie: pieProgress(deriveStatus({ progressStatus: st }), prog?.stability ?? prog?.interval ?? 0),
      source: sources[r.word.id] ?? "import",
      difficulty: diff,
      stability: stab,
      retrievability: retr != null ? Number(retr.toFixed(4)) : null,
      lapses,
      isLeech,
    });
  }

  // 已掌握的词自动从「我的生词」移出归为熟词
  if (masteredWordIds.length) {
    await prisma.wordbookWord.deleteMany({
      where: { wordbookId: { in: bookIds }, wordId: { in: masteredWordIds } },
    });
    for (const id of bookIds) {
      const cnt = await prisma.wordbookWord.count({ where: { wordbookId: id } });
      await prisma.wordbook.update({ where: { id }, data: { wordCount: cnt } });
    }
  }

  return ok({ words, total: words.length, bookId: primaryBook?.id ?? null, isCurrent });
});

/** 一键加入「我的生词」并重置为新词重背（网页标星 / 快速加词 / 浏览器划词 / 手机划词共用） */
export const POST = withUser(async (req, _ctx, user) => {
  const sourceSchema = z.enum(["web", "ext", "mobile", "import"]).optional();
  const body = z.union([
    z.object({ spelling: z.string().min(1).max(80), source: sourceSchema }),
    z.object({ wordIds: z.array(z.string().min(1)).min(1).max(500), source: sourceSchema }),
  ]).parse(await readJson(req));
  const source: WordSource = body.source ?? "web";

  if ("spelling" in body) {
    const spelling = normalizeWord(body.spelling);
    if (!isValidWord(spelling)) throw new ApiError(400, "不是合法的英文单词或短语");
    const word = await getOrCreateWord(spelling);
    const r = await addWordsToMyWordsAndReset(user.id, [word.id], source);
    return ok({ added: r.addedCount > 0, reset: r.resetCount > 0, count: r.addedCount, wordId: word.id, spelling: word.spelling, bookId: r.bookId, source });
  }

  const r = await addWordsToMyWordsAndReset(user.id, body.wordIds, source);
  return ok({ added: r.addedCount > 0, reset: r.resetCount > 0, count: r.addedCount, existed: r.existedCount, bookId: r.bookId, source });
});

/** 从「我的生词」移出单个单词 */
export const DELETE = withUser(async (req, _ctx, user) => {
  const { wordId } = z.object({ wordId: z.string().min(1) }).parse(await readJson(req));
  const books = await prisma.wordbook.findMany({
    where: { ownerId: user.id, type: { not: "builtin" } },
    select: { id: true },
  });
  if (!books.length) return ok({ removed: false });
  const ids = books.map((b) => b.id);
  const del = await prisma.wordbookWord.deleteMany({
    where: { wordbookId: { in: ids }, wordId },
  });
  if (del.count > 0) {
    for (const id of ids) {
      const cnt = await prisma.wordbookWord.count({ where: { wordbookId: id } });
      await prisma.wordbook.update({ where: { id }, data: { wordCount: cnt } });
    }
  }
  return ok({ removed: del.count > 0 });
});
