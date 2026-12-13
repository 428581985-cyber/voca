import { z } from "zod";
import { withUser, ok, readJson, ApiError } from "@/lib/api";
import { prisma } from "@/lib/db";
import { wordCore } from "@/lib/word-view";
import { GLOBAL_SCOPE } from "@/lib/study";

const BANDS = [
  { id: 0, label: "1k 基础", min: 1, max: 1000, size: 1000 },
  { id: 1, label: "2.5k 高频", min: 1001, max: 2500, size: 1500 },
  { id: 2, label: "4.5k 四级", min: 2501, max: 4500, size: 2000 },
  { id: 3, label: "7k 六级", min: 4501, max: 7000, size: 2500 },
  { id: 4, label: "10k 雅思", min: 7001, max: 10000, size: 3000 },
  { id: 5, label: "15k 外刊", min: 10001, max: 15000, size: 5000 },
] as const;

function shuffle<T>(arr: T[]): T[] {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * GET /api/vocab-test：
 * - 带 ?previewCutoff=N 时，返回词频 <= N 中尚未掌握的精确待标熟词数
 * - 否则按 6 个词频段各抽样 25 词（共 150 词深度题库），供前端做置信度驱动的 3PL IRT+EAP 自适应测试
 */
export const GET = withUser(async (req, _ctx, user) => {
  const sp = new URL(req.url).searchParams;
  const previewRaw = sp.get("previewCutoff");
  if (previewRaw) {
    const maxFrq = Math.max(0, Math.min(15000, Number(previewRaw) || 0));
    const includeZk = sp.get("includeZk") === "1";
    if (maxFrq < 100 && !includeZk) return ok({ maxFrq, count: 0 });
    const known = await prisma.userWordProgress.findMany({
      where: { userId: user.id, scope: GLOBAL_SCOPE, status: "mastered" },
      select: { wordId: true },
    });
    const knownIds = known.map((r) => r.wordId);
    const orConds = [
      ...(maxFrq >= 100 ? [{ frq: { gte: 1, lte: maxFrq } }] : []),
      ...(includeZk ? [{ tags: { has: "zk" } }] : []),
    ];
    const count = await prisma.word.count({
      where: {
        kind: "word",
        OR: orConds,
        ...(knownIds.length ? { id: { notIn: knownIds } } : {}),
      },
    });
    return ok({ maxFrq, includeZk, count });
  }

  const bandResults = await Promise.all(
    BANDS.map(async (b) => {
      const rows = await prisma.word.findMany({
        where: { kind: "word", translation: { not: null }, frq: { gte: b.min, lte: b.max } },
        select: { id: true, spelling: true, display: true, phonetic: true, translation: true, frq: true },
        take: 280,
      });
      const valid = rows
        .map((r) => {
          const c = wordCore({ translation: r.translation }, null);
          return { id: r.id, spelling: r.spelling, display: r.display, phonetic: r.phonetic, pos: c.pos, zh: c.def ?? "", frq: r.frq ?? b.max };
        })
        .filter((x) => x.zh.length > 0 && x.spelling.length >= 3);
      const picked = shuffle(valid).slice(0, 25);
      const distractors = valid.map((x) => ({ pos: x.pos, zh: x.zh }));
      const questions = picked.map((q) => {
        const wrong: Array<{ pos: string; zh: string; correct: boolean }> = [];
        const used = new Set([q.zh]);
        for (const d of shuffle(distractors)) {
          if (used.has(d.zh)) continue;
          if (q.pos && d.pos && d.pos !== q.pos && wrong.length < 2) continue;
          used.add(d.zh);
          wrong.push({ pos: d.pos, zh: d.zh, correct: false });
          if (wrong.length >= 3) break;
        }
        if (wrong.length < 3) {
          for (const d of shuffle(distractors)) {
            if (used.has(d.zh)) continue;
            used.add(d.zh);
            wrong.push({ pos: d.pos, zh: d.zh, correct: false });
            if (wrong.length >= 3) break;
          }
        }
        return {
          wordId: q.id,
          spelling: q.spelling,
          display: q.display,
          phonetic: q.phonetic,
          frq: q.frq,
          band: b.id,
          choices: shuffle([{ pos: q.pos, zh: q.zh, correct: true }, ...wrong]),
        };
      });
      return { ...b, questions };
    }),
  );

  return ok({ bands: bandResults });
});

/**
 * POST /api/vocab-test：按算法算出的安全截止词频 maxFrq 一键批量标熟（跳过答错词与在学词）。
 */
export const POST = withUser(async (req, _ctx, user) => {
  const { maxFrq, includeZk = false, excludeWordIds = [] } = z.object({
    maxFrq: z.number().int().min(0).max(12000),
    includeZk: z.boolean().optional(),
    excludeWordIds: z.array(z.string()).max(500).optional(),
  }).parse(await readJson(req));

  const existing = await prisma.userWordProgress.findMany({
    where: { userId: user.id, scope: GLOBAL_SCOPE, status: "mastered" },
    select: { wordId: true },
  });
  const skipSet = new Set([...existing.map((e) => e.wordId), ...excludeWordIds]);

  const orConds = [
    ...(maxFrq >= 100 ? [{ frq: { gte: 1, lte: maxFrq } }] : []),
    ...(includeZk ? [{ tags: { has: "zk" } }] : []),
  ];
  if (!orConds.length) throw new ApiError(400, "标熟范围为空");

  const targets = await prisma.word.findMany({
    where: {
      kind: "word",
      OR: orConds,
      ...(skipSet.size ? { id: { notIn: Array.from(skipSet) } } : {}),
    },
    select: { id: true },
  });
  if (!targets.length) throw new ApiError(400, "这个词频范围内已经没有需要新标熟的词了");

  const ids = targets.map((t) => t.id);
  for (let i = 0; i < ids.length; i += 1000) {
    const chunk = ids.slice(i, i + 1000);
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

  return ok({ masteredCount: ids.length, maxFrq });
});
