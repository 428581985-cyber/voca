import "dotenv/config";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

/**
 * 修复词库中专有名词的大小写（如 american -> American, china -> China, monday -> Monday）：
 * 在 dict_entry 中找出「存在大写形式、但不存在全小写形式」的词条，批量回填到 word.display 与 word_ai_deepseek.family。
 */
async function main() {
  const words = await prisma.word.findMany({ select: { id: true, spelling: true, display: true } });
  const spellings = words.map((w) => w.spelling);

  const entries = await prisma.dictEntry.findMany({
    where: { spelling: { in: spellings } },
    select: { word: true, spelling: true },
  });

  const formsBySpelling = new Map<string, string[]>();
  for (const e of entries) {
    const arr = formsBySpelling.get(e.spelling) ?? [];
    arr.push(e.word);
    formsBySpelling.set(e.spelling, arr);
  }

  const properMap = new Map<string, string>();
  for (const [sp, forms] of formsBySpelling) {
    const hasLower = forms.some((f) => f === sp);
    if (hasLower) continue;
    const cap = forms.find((f) => /^[A-Z]/.test(f) && f.toLowerCase() === sp);
    if (cap) properMap.set(sp, cap);
  }

  let wordUpdated = 0;
  for (const w of words) {
    const target = properMap.get(w.spelling);
    if (target && w.display !== target) {
      await prisma.word.update({ where: { id: w.id }, data: { display: target } });
      wordUpdated++;
    }
  }

  const aiRows = await prisma.wordAiDeepseek.findMany({
    where: { family: { not: undefined } },
    select: { wordId: true, family: true },
  });
  let familyUpdated = 0;
  for (const r of aiRows) {
    if (!Array.isArray(r.family)) continue;
    let changed = false;
    const next = (r.family as Array<{ w: string; pos?: string; zh: string }>).map((item) => {
      const cap = properMap.get(item.w.toLowerCase());
      if (cap && item.w !== cap) { changed = true; return { ...item, w: cap }; }
      return item;
    });
    if (changed) {
      await prisma.wordAiDeepseek.update({ where: { wordId: r.wordId }, data: { family: next } });
      familyUpdated++;
    }
  }

  console.log(`专有名词大小写修复完成：识别 ${properMap.size} 个专有名词，更新 word.display ${wordUpdated} 条，更新派生词表 ${familyUpdated} 条。`);
}

main().catch((e) => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
