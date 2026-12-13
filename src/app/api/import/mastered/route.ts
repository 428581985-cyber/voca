import { z } from "zod";
import { withUser, ok, readJson, ApiError } from "@/lib/api";
import { prisma } from "@/lib/db";
import { isValidWord, normalizeWord } from "@/lib/words";
import { lookupDictFields } from "@/lib/dict-db";
import { wordCreateData } from "@/lib/dict";
import { GLOBAL_SCOPE } from "@/lib/study";

/**
 * 批量导入熟词库：直接写入全局进度 status = "mastered"（interval = 60），
 * 不占自定义词库本数配额、不写 study_log（不污染今日学习统计）。
 */
export const POST = withUser(async (req, _ctx, user) => {
  const body = z.object({
    words: z.array(z.string().max(200)).min(1).max(20_000),
  }).parse(await readJson(req));

  const seen = new Set<string>();
  const words: string[] = [];
  for (const raw of body.words) {
    const w = normalizeWord(raw);
    if (isValidWord(w) && !seen.has(w)) {
      seen.add(w);
      words.push(w);
    }
  }
  if (!words.length) throw new ApiError(400, "没有可导入的合法英文单词");

  // 1. 确保全局 word 表里都有这些词（带上 ECDICT 词典字段）
  for (let i = 0; i < words.length; i += 500) {
    const part = words.slice(i, i + 500);
    const dict = await lookupDictFields(part);
    await prisma.word.createMany({
      data: part.map((spelling) => wordCreateData(spelling, dict.get(spelling))),
      skipDuplicates: true,
    });
  }

  // 2. 查出所有 wordId，批量 upsert 为全局已掌握（mastered）
  const wordIds: string[] = [];
  for (let i = 0; i < words.length; i += 1000) {
    const rows = await prisma.word.findMany({
      where: { spelling: { in: words.slice(i, i + 1000) } },
      select: { id: true },
    });
    for (const r of rows) wordIds.push(r.id);
  }

  for (let i = 0; i < wordIds.length; i += 1000) {
    const chunk = wordIds.slice(i, i + 1000);
    await prisma.userWordProgress.createMany({
      data: chunk.map((wordId) => ({
        userId: user.id,
        wordId,
        scope: GLOBAL_SCOPE,
        status: "mastered",
        interval: 60,
        dueDate: null,
      })),
      skipDuplicates: true,
    });
    await prisma.userWordProgress.updateMany({
      where: { userId: user.id, scope: GLOBAL_SCOPE, wordId: { in: chunk } },
      data: { status: "mastered", interval: 60, dueDate: null },
    });
  }

  return ok({ imported: wordIds.length, skipped: body.words.length - wordIds.length });
});
