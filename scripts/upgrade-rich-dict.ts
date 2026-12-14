/**
 * 权威词库清洗与升级脚本（童理民词源 + 真题例句 + 牛津10搭配 + 标准IPA）
 *
 * 用法：
 *   npx tsx scripts/upgrade-rich-dict.ts --active --clear-legacy   # 方案 A：清空旧 kajweb 脏数据，先洗当前在学词库 + 我的生词（约 3 分钟）
 *   npx tsx scripts/upgrade-rich-dict.ts --all                     # 方案 B：全量断点续传洗完全库 2.8 万词（挂机约 25-35 分钟）
 *
 * 环境变量 DATABASE_URL 指向目标库（Neon 云端或本机 Postgres）。
 */
import { prisma } from "../src/lib/db";
import { RICH_SOURCE, upgradeWordWithYoudaoRich } from "../src/lib/youdao-rich";
import { getSettings } from "../src/lib/settings";
import { getCurrentWordbookId } from "../src/lib/study";

const args = new Set(process.argv.slice(2));
const modeAll = args.has("--all");
const clearLegacy = args.has("--clear-legacy");
const CONCURRENCY = 8;

async function main() {
  const startAt = Date.now();

  if (clearLegacy) {
    const del = await prisma.wordAiDeepseek.deleteMany({
      where: { NOT: { source: RICH_SOURCE } },
    });
    console.log(`[clear-legacy] 已清空旧版 kajweb/杂源脏数据：${del.count} 行`);
  }

  let targets: Array<{ id: string; spelling: string }> = [];

  if (modeAll) {
    // 全量模式：跳过已升级为 youdao-rich-v1 的词（天然断点续传）
    targets = await prisma.word.findMany({
      where: {
        kind: "word",
        OR: [{ aiDeepseek: null }, { aiDeepseek: { source: { not: RICH_SOURCE } } }],
      },
      orderBy: [{ frq: { sort: "asc", nulls: "last" } }, { spelling: "asc" }],
      select: { id: true, spelling: true },
    });
    console.log(`[--all] 全库待升级单词：${targets.length} 个`);
  } else {
    // 方案 A：仅升级用户在学词库 + 所有非内置生词本里的未掌握词
    const user = await prisma.user.findUnique({ where: { email: "428581985@qq.com" }, select: { id: true } });
    if (!user) throw new Error("未找到用户账号 428581985@qq.com");

    const [settings, curBookId, ownBooks] = await Promise.all([
      getSettings(user.id),
      getCurrentWordbookId(user.id),
      prisma.wordbook.findMany({ where: { ownerId: user.id, type: { not: "builtin" } }, select: { id: true } }),
    ]);
    const bookIds = Array.from(new Set([
      ...(settings.activeBookIds ?? []),
      ...(curBookId ? [curBookId] : []),
      ...ownBooks.map((b) => b.id),
    ]));
    console.log(`[--active] 目标词库数：${bookIds.length}`);

    const members = await prisma.wordbookWord.findMany({
      where: {
        wordbookId: { in: bookIds },
        word: {
          progress: { none: { userId: user.id, status: { in: ["mastered", "removed"] } } },
          OR: [{ aiDeepseek: null }, { aiDeepseek: { source: { not: RICH_SOURCE } } }],
        },
      },
      distinct: ["wordId"],
      select: { word: { select: { id: true, spelling: true } } },
    });
    targets = members.map((m) => m.word);
    console.log(`[--active] 当前在学 + 生词本待升级单词：${targets.length} 个`);
  }

  if (!targets.length) {
    console.log("所有目标词均已升级完毕！");
    return;
  }

  let cursor = 0;
  let okCount = 0;
  let missCount = 0;

  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= targets.length) break;
      const t = targets[idx];
      try {
        const ok = await upgradeWordWithYoudaoRich(t.id, t.spelling);
        if (ok) okCount++;
        else missCount++;
      } catch {
        missCount++;
      }
      const done = okCount + missCount;
      if (done % 100 === 0 || done === targets.length) {
        const sec = Math.max(1, Math.round((Date.now() - startAt) / 1000));
        const speed = (done / sec).toFixed(1);
        const eta = Math.round((targets.length - done) / Math.max(0.1, done / sec));
        console.log(`[进度] ${done}/${targets.length} | 成功 ${okCount} | 跳过 ${missCount} | ${speed} 词/秒 | 预计剩余 ${eta}s`);
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  const totalSec = Math.round((Date.now() - startAt) / 1000);
  console.log(`✅ 全部完成！耗时 ${totalSec}s | 成功升级 ${okCount} 词 | 无结果跳过 ${missCount} 词`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
