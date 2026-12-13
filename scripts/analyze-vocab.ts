import fs from "node:fs";
import path from "node:path";
import { prisma } from "../src/lib/db";
import { parseImportText } from "../src/lib/words";

async function analyze(label: string, files: string[]) {
  const words = Array.from(new Set(files.flatMap((f) => parseImportText(fs.readFileSync(path.resolve("..", f), "utf8")).words)));
  const rows = await prisma.dictEntry.findMany({
    where: { spelling: { in: words } },
    select: { spelling: true, tag: true, bnc: true, frq: true, collins: true, oxford: true },
  });
  const bySp = new Map<string, typeof rows[0]>();
  for (const r of rows) {
    const prev = bySp.get(r.spelling);
    if (!prev || (r.tag?.length ?? 0) > (prev.tag?.length ?? 0)) bySp.set(r.spelling, r);
  }
  const tierOrder = ["zk", "gk", "cet4", "cet6", "ky", "ielts", "toefl", "gre"];
  const tierCounts: Record<string, number> = { zk: 0, gk: 0, cet4: 0, cet6: 0, ky: 0, ielts: 0, toefl: 0, gre: 0, other: 0 };
  const bands = { "1-2k": 0, "2k-4k": 0, "4k-6k": 0, "6k-10k": 0, "10k+": 0, unknown: 0 };
  const frqs: number[] = [];
  const hardSamples: Array<{ w: string; frq: number; tag: string }> = [];

  for (const w of words) {
    const r = bySp.get(w);
    const tags = (r?.tag ?? "").split(/\s+/).filter(Boolean);
    const lowest = tierOrder.find((t) => tags.includes(t));
    tierCounts[lowest ?? "other"]++;
    const rank = r?.frq && r.frq > 0 ? r.frq : (r?.bnc && r.bnc > 0 ? r.bnc : 0);
    if (!rank) bands.unknown++;
    else {
      frqs.push(rank);
      if (rank <= 2000) bands["1-2k"]++;
      else if (rank <= 4000) bands["2k-4k"]++;
      else if (rank <= 6000) bands["4k-6k"]++;
      else if (rank <= 10000) bands["6k-10k"]++;
      else bands["10k+"]++;
      if (rank >= 6000) hardSamples.push({ w, frq: rank, tag: tags.join(",") });
    }
  }
  frqs.sort((a, b) => a - b);
  const p50 = frqs[Math.floor(frqs.length * 0.5)] ?? 0;
  const p75 = frqs[Math.floor(frqs.length * 0.75)] ?? 0;
  const p90 = frqs[Math.floor(frqs.length * 0.9)] ?? 0;
  hardSamples.sort((a, b) => b.frq - a.frq);

  console.log(`\n=== ${label} (${words.length} words, matched ${bySp.size}) ===`);
  console.log("Lowest exam tier:", tierCounts);
  console.log("Frequency bands:", bands);
  console.log(`Frequency percentiles: P50=${p50}, P75=${p75}, P90=${p90}`);
  console.log("Hardest samples:", hardSamples.slice(0, 12).map((x) => `${x.w}(#${x.frq})`).join(", "));
}

async function main() {
  await analyze("熟词 + 复习完成", ["bubei-mastered.txt", "bubei-reviewed.txt"]);
  await analyze("生词本", ["bubei-newwords.txt"]);
}

main().finally(() => prisma.$disconnect());
