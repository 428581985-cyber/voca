import fs from "node:fs";
import path from "node:path";
import { prisma } from "../src/lib/db";
import { parseImportText } from "../src/lib/words";
import { lookupDictFields } from "../src/lib/dict-db";
import { wordCreateData } from "../src/lib/dict";
import { createOwnWordbook, GLOBAL_SCOPE } from "../src/lib/study";

async function main() {
  const user = await prisma.user.findFirst({ orderBy: { createdAt: "asc" }, select: { id: true, email: true } });
  if (!user) throw new Error("数据库里还没有登录用户");
  console.log("Target user:", user.email, user.id);

  // 1. 导入熟词库（已标熟 + 复习完成）
  const masteredFiles = ["bubei-mastered.txt", "bubei-reviewed.txt"].filter((f) => fs.existsSync(path.resolve("..", f)));
  const mWords = Array.from(new Set(masteredFiles.flatMap((f) => parseImportText(fs.readFileSync(path.resolve("..", f), "utf8")).words)));
  for (let i = 0; i < mWords.length; i += 500) {
    const part = mWords.slice(i, i + 500);
    const mDict = await lookupDictFields(part);
    await prisma.word.createMany({
      data: part.map((spelling) => wordCreateData(spelling, mDict.get(spelling))),
      skipDuplicates: true,
    });
  }
  const mRows = await prisma.word.findMany({ where: { spelling: { in: mWords } }, select: { id: true } });
  const mIds = mRows.map((r) => r.id);
  for (let i = 0; i < mIds.length; i += 500) {
    const chunk = mIds.slice(i, i + 500);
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
  const totalMastered = await prisma.userWordProgress.count({ where: { userId: user.id, scope: GLOBAL_SCOPE, status: "mastered" } });
  console.log(`Mastered imported: ${mIds.length}/${mWords.length} | Total mastered in account: ${totalMastered}`);

  // 2. 导入生词本为自定义词库
  const newRaw = fs.readFileSync(path.resolve("..", "bubei-newwords.txt"), "utf8");
  const newParsed = parseImportText(newRaw);
  const nWords = newParsed.words;
  const nDict = await lookupDictFields(nWords);
  await prisma.word.createMany({
    data: nWords.map((spelling) => wordCreateData(spelling, nDict.get(spelling))),
    skipDuplicates: true,
  });
  const nRows = await prisma.word.findMany({ where: { spelling: { in: nWords } }, select: { id: true, spelling: true } });
  const idOf = new Map(nRows.map((r) => [r.spelling, r.id]));
  const members = nWords.filter((s) => idOf.has(s)).map((s, k) => ({ wordId: idOf.get(s)!, sortOrder: k }));

  const existing = await prisma.wordbook.findFirst({ where: { ownerId: user.id, name: "不背单词生词本" } });
  if (existing) {
    await prisma.wordbookWord.createMany({
      data: members.map((m) => ({ wordbookId: existing.id, ...m })),
      skipDuplicates: true,
    });
    const cnt = await prisma.wordbookWord.count({ where: { wordbookId: existing.id } });
    await prisma.wordbook.update({ where: { id: existing.id }, data: { wordCount: cnt } });
    console.log(`Updated existing wordbook "不背单词生词本": ${cnt} words`);
  } else {
    const book = await prisma.$transaction(async (tx) => {
      const b = await createOwnWordbook(tx, user.id, { name: "不背单词生词本", type: "import", wordCount: members.length });
      await tx.wordbookWord.createMany({
        data: members.map((m) => ({ wordbookId: b.id, ...m })),
        skipDuplicates: true,
      });
      return b;
    });
    console.log(`Created wordbook "不背单词生词本" (${book.id}): ${members.length} words`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
