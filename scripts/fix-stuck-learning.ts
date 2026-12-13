import { prisma } from "../src/lib/db";
import { GLOBAL_SCOPE } from "../src/lib/study";

async function main() {
  const user = await prisma.user.findFirst({ orderBy: { createdAt: "asc" }, select: { id: true } });
  if (!user) return;
  // 找刚才批量标熟（最近 15 分钟更新的 mastered 词）的最高 frq 截止线
  const since = new Date(Date.now() - 20 * 60_000);
  const recentMastered = await prisma.userWordProgress.findMany({
    where: { userId: user.id, scope: GLOBAL_SCOPE, status: "mastered", updatedAt: { gte: since } },
    include: { word: { select: { frq: true } } },
  });
  const maxFrq = recentMastered.reduce((m, r) => Math.max(m, r.word.frq ?? 0), 0);
  console.log("Recent bulk-mastered count:", recentMastered.length, "| detected maxFrq cutoff:", maxFrq);
  if (maxFrq < 100) return;

  const stuck = await prisma.userWordProgress.findMany({
    where: { userId: user.id, scope: GLOBAL_SCOPE, status: "learning", word: { frq: { gte: 1, lte: maxFrq } } },
    select: { wordId: true, word: { select: { spelling: true, frq: true } } },
  });
  if (stuck.length) {
    await prisma.userWordProgress.updateMany({
      where: { userId: user.id, scope: GLOBAL_SCOPE, wordId: { in: stuck.map((s) => s.wordId) } },
      data: { status: "mastered", interval: 60, dueDate: null },
    });
  }
  const remainReview = await prisma.userWordProgress.count({
    where: { userId: user.id, scope: GLOBAL_SCOPE, status: "learning" },
  });
  console.log(`Upgraded ${stuck.length} stuck learning words (e.g. ${stuck.slice(0, 8).map((s) => s.word.spelling).join(", ")}) -> mastered. Remaining learning/review: ${remainReview}`);
}

main().finally(() => prisma.$disconnect());
