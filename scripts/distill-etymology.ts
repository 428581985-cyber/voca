/**
 * 词源逻辑图离线提炼脚本（基于已有权威词源原文 + DeepSeek 高缓存批量打包）
 *
 * 特点：
 * - 固定长 system prompt（命中 DeepSeek Context Cache，输入单价打 1 折）
 * - 每 20 词打包成 1 次请求，减少重复开销
 * - 硬预算上限 `--max-yuan=1.0`（实时按官方单价计算真实消耗，到额立即停机）
 * - 支持 `--dry-run` 只读预览（不写数据库）和 `--limit=20` 抽样验证
 *
 * 用法：
 *   npx tsx scripts/distill-etymology.ts --dry-run --limit=20
 *   npx tsx scripts/distill-etymology.ts --max-yuan=1.0
 */
import fs from "node:fs";
import path from "node:path";
import { prisma } from "../src/lib/db";
import { AiEtymologySchema } from "../src/lib/ai/schema";
import { getSettings } from "../src/lib/settings";
import { getCurrentWordbookId } from "../src/lib/study";

// 自动从 .env.neon 读取 DEEPSEEK_API_KEY 与 NEON_DATABASE_URL（若未通过环境变量注入）
function loadEnvNeon() {
  const fp = path.join(process.cwd(), ".env.neon");
  if (!fs.existsSync(fp)) return;
  for (const line of fs.readFileSync(fp, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*"?([^"]*)"?\s*$/);
    if (!m) continue;
    if (m[1] === "DEEPSEEK_API_KEY" && !process.env.DEEPSEEK_API_KEY) process.env.DEEPSEEK_API_KEY = m[2];
    if (m[1] === "NEON_DATABASE_URL" && !process.env.DATABASE_URL) process.env.DATABASE_URL = m[2];
  }
}
loadEnvNeon();

const argv = process.argv.slice(2);
const dryRun = argv.includes("--dry-run");
const previewOnly = argv.includes("--preview");
const countOnly = argv.includes("--count");
const maxYuanArg = argv.find((a) => a.startsWith("--max-yuan="));
const limitArg = argv.find((a) => a.startsWith("--limit="));
const MAX_YUAN = maxYuanArg ? Number(maxYuanArg.split("=")[1]) : 1.0;
const LIMIT = limitArg ? Number(limitArg.split("=")[1]) : 2500;
const BATCH_SIZE = 20;

// DeepSeek-chat 官方标准价（元 / 百万 token）
const PRICE_CACHE_HIT = 0.2 / 1_000_000;
const PRICE_CACHE_MISS = 2.0 / 1_000_000;
const PRICE_OUTPUT = 8.0 / 1_000_000;

/** 固定不变的长系统提示词，确保第 2 批开始 100% 命中 DeepSeek 前缀缓存 */
const SYSTEM_PROMPT = `你是《不背单词》风格的英语词根词源编辑。你的唯一任务是把给定的【权威词源原文】提炼成极简、直观、1 秒扫完的「词根词源卡片」JSON。

严格规则：
1. 严禁凭空编造！所有前缀/词根/后缀、古语源和义项演变必须严格依据给定的原文。
2. 输出 JSON 对象，key 为每个单词的小写拼写，value 为：
   {
     "items": [
       {"tag": "前缀", "text": "in- = 表否定；在里面"},
       {"tag": "词根", "text": "stinct = 刺"},
       {"tag": "后缀", "text": "-ive = 构成形容词或名词"}
     ],
     "formula": "instinctive = 来自 instinct（本能，直觉，天性）",
     "result": "本能的，天性的，直觉的"
   }
3. 标签与排版规则（严格控制字数，像参考卡片一样干净利落）：
   - tag 只能从 ["前缀", "词根", "后缀", "词源", "演变"] 5 个里选：
     * 有清晰构词拆解的词（如 instinctive, constrain, radiation）：优先用「前缀」「词根」「后缀」，text 格式严格为 "词素 = 释义"（例："con- = 共同，全部"、"strain = 拉紧"）。
     * 无词缀的原生词/外来词（如 grand, steward, wicked）：用「词源」写最早来源（例："拉丁语 grandis = 巨大的，强壮的"），再用 1~2 条「演变」写关键词义转折（例："16世纪 = 主要的，首要的"）。
   - items 数量 1~4 条，每条 text <= 28 字，不要年份堆砌、不要废话。
   - formula（必填，1 行，<= 42 字）：把词素或来源拼成一句推导公式，开头写 "<单词> = ..."（例："constrain = con-（全部）+ strain（拉紧）" 或 "grand = 宏大 → 主要的 → 壮观华丽"）。
   - result（必填，<= 24 字）：最终核心中文义，用中文逗号分隔（例："限制，约束，强迫"）。
4. 仅输出合法 JSON，不要任何解释文字或 markdown 代码块。

示范输出：
{
  "instinctive": {
    "items": [
      {"tag": "前缀", "text": "in- = 表否定；在里面"},
      {"tag": "词根", "text": "stinct = 刺"},
      {"tag": "后缀", "text": "-ive = 构成形容词或名词"}
    ],
    "formula": "instinctive = 来自 instinct（本能，直觉，天性）",
    "result": "本能的，天性的，直觉的"
  },
  "constrain": {
    "items": [
      {"tag": "前缀", "text": "con- = 共同，全部"},
      {"tag": "词根", "text": "strain = 拉紧，紧绷"}
    ],
    "formula": "constrain = con-（全部）+ strain（拉紧）",
    "result": "限制，约束，强迫"
  },
  "grand": {
    "items": [
      {"tag": "词源", "text": "拉丁语 grandis = 巨大的，强壮的"},
      {"tag": "演变", "text": "古法语 grant = 宏大的，有力的"},
      {"tag": "演变", "text": "16世纪 = 主要的，首要的"}
    ],
    "formula": "grand = 巨大强壮 → 重要首要 → 华丽壮观",
    "result": "壮丽的，宏伟的，重大的"
  },
  "steward": {
    "items": [
      {"tag": "词根", "text": "sty = 猪圈，屋舍"},
      {"tag": "词根", "text": "ward = 看管，守卫"},
      {"tag": "演变", "text": "庄园总管 → 船舱/航班服务人员"}
    ],
    "formula": "steward = sty（屋舍/猪圈）+ ward（看管）",
    "result": "管家，乘务员，服务员"
  }
}`;

type BatchItem = {
  wordId: string;
  spelling: string;
  origin: string;
  existingParts: Array<{ part: string; meaning: string }>;
};

async function callDeepSeek(items: BatchItem[]) {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) throw new Error("缺少 DEEPSEEK_API_KEY");

  const userMsg = items
    .map((it) => `${it.spelling}: ${it.origin}`)
    .join("\n");

  const res = await fetch("https://api.deepseek.com/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: "deepseek-chat",
      temperature: 0.1,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: userMsg },
      ],
    }),
  });

  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error(`DeepSeek HTTP ${res.status}: ${txt.slice(0, 200)}`);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data: any = await res.json();
  const usage = data.usage ?? {};
  const hit = Number(usage.prompt_cache_hit_tokens ?? 0);
  const miss = Number(usage.prompt_cache_miss_tokens ?? (Number(usage.prompt_tokens ?? 0) - hit));
  const comp = Number(usage.completion_tokens ?? 0);
  const cost = hit * PRICE_CACHE_HIT + miss * PRICE_CACHE_MISS + comp * PRICE_OUTPUT;
  const content = String(data.choices?.[0]?.message?.content ?? "{}");
  const parsed = JSON.parse(content) as Record<string, {
    items?: Array<{ tag: "前缀" | "词根" | "后缀" | "词源" | "演变"; text: string }>;
    formula?: string;
    result?: string;
  }>;
  return { parsed, hit, miss, comp, cost };
}

async function main() {
  // 只精准提炼用户当前在学词库 + 「我的生词」里的未掌握词，把每一分钱都花在刀刃上
  const prioritySpellings = ["instinctive", "grand", "constrain", "steward", "wicked", "radiation", "advocate", "prevail"];
  let rows: Array<{ wordId: string; etymology: unknown; word: { spelling: string } }>;
  if (previewOnly) {
    console.log("正在从 Neon 拉取 8 个代表词的词源原文...");
    rows = await prisma.wordAiDeepseek.findMany({
      where: {
        source: "youdao-rich-v1",
        word: { spelling: { in: prioritySpellings } },
      },
      select: {
        wordId: true,
        etymology: true,
        word: { select: { spelling: true } },
      },
    });
  } else {
    const user = await prisma.user.findUnique({ where: { email: "428581985@qq.com" }, select: { id: true } });
    let activeWordIds: string[] | null = null;
    if (user) {
      const [settings, curBookId, ownBooks] = await Promise.all([
        getSettings(user.id),
        getCurrentWordbookId(user.id),
        prisma.wordbook.findMany({ where: { ownerId: user.id, type: { not: "builtin" } }, select: { id: true } }),
      ]);
      const bookIds = Array.from(new Set([...(settings.activeBookIds ?? []), ...(curBookId ? [curBookId] : []), ...ownBooks.map((b) => b.id)]));
      const members = await prisma.wordbookWord.findMany({
        where: {
          wordbookId: { in: bookIds },
          word: { progress: { none: { userId: user.id, status: { in: ["mastered", "removed"] } } } },
        },
        distinct: ["wordId"],
        select: { wordId: true },
      });
      activeWordIds = members.map((m) => m.wordId);
    }

    rows = await prisma.wordAiDeepseek.findMany({
      where: {
        source: "youdao-rich-v1",
        etymology: { not: undefined },
        ...(activeWordIds ? { wordId: { in: activeWordIds } } : {}),
      },
      select: {
        wordId: true,
        etymology: true,
        word: { select: { spelling: true } },
      },
    });
  }

  const candidates: BatchItem[] = [];
  for (const r of rows) {
    const e = r.etymology as { origin?: string | null; parts?: Array<{ part: string; meaning: string }>; items?: unknown[] } | null;
    if (!e?.origin || e.origin.length < 18) continue;
    if (Array.isArray(e.items) && e.items.length > 0) continue; // 已经提炼过，自动跳过
    candidates.push({
      wordId: r.wordId,
      spelling: r.word.spelling,
      origin: e.origin,
      existingParts: Array.isArray(e.parts) ? e.parts : [],
    });
  }

  candidates.sort((a, b) => {
    const pa = prioritySpellings.indexOf(a.spelling);
    const pb = prioritySpellings.indexOf(b.spelling);
    if (pa !== -1 || pb !== -1) return (pa === -1 ? 99 : pa) - (pb === -1 ? 99 : pb);
    return b.origin.length - a.origin.length; // 优先处理字数最长的小作文词源
  });

  const targets = candidates.slice(0, LIMIT);
  if (countOnly) {
    const ge100 = candidates.filter((c) => c.origin.length >= 100).length;
    const mid = candidates.filter((c) => c.origin.length >= 40 && c.origin.length < 100).length;
    const short = candidates.filter((c) => c.origin.length < 40).length;
    console.log(JSON.stringify({ totalRowsInActiveBooks: rows.length, needConvert: candidates.length, long100Plus: ge100, mid40to99: mid, short18to39: short }));
    return;
  }
  console.log(`待提炼词源：${targets.length} 词 | 模式：${dryRun ? "只读预览 (--dry-run)" : "写入云端 Neon"} | 预算上限：¥${MAX_YUAN.toFixed(2)}`);

  let totalHit = 0;
  let totalMiss = 0;
  let totalComp = 0;
  let totalCost = 0;
  let updated = 0;

  for (let i = 0; i < targets.length; i += BATCH_SIZE) {
    if (totalCost >= MAX_YUAN) {
      console.log(`⚠️ 已触及预算上限 ¥${MAX_YUAN.toFixed(2)}，自动安全停止！`);
      break;
    }
    const batch = targets.slice(i, i + BATCH_SIZE);
    let resBatch: Awaited<ReturnType<typeof callDeepSeek>> | null = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        resBatch = await callDeepSeek(batch);
        break;
      } catch (err) {
        console.error(`[批次 ${Math.floor(i / BATCH_SIZE) + 1}] 第 ${attempt} 次调用失败:`, err instanceof Error ? err.message : err);
        if (attempt < 3) await new Promise((r) => setTimeout(r, 2000 * attempt));
      }
    }
    if (!resBatch) continue;
    const { parsed, hit, miss, comp, cost } = resBatch;
    totalHit += hit;
    totalMiss += miss;
    totalComp += comp;
    totalCost += cost;

    const toWrite: Array<{ wordId: string; data: ReturnType<typeof AiEtymologySchema.parse> }> = [];
    for (const item of batch) {
      const out = parsed[item.spelling] ?? parsed[item.spelling.toLowerCase()];
      if (!out) continue;
      const merged = {
        origin: null,
        parts: item.existingParts.slice(0, 4),
        items: (out.items ?? []).slice(0, 5),
        formula: out.formula ?? null,
        result: out.result ?? null,
      };
      const valid = AiEtymologySchema.safeParse(merged);
      if (!valid.success || !valid.data.items.length) continue;

      if (dryRun) {
        if (updated < 10) {
          console.log(`\n=== [${item.spelling}] ===`);
          for (const row of valid.data.items) {
            console.log(`  [${row.tag}]  ${row.text}`);
          }
          if (valid.data.formula) console.log(`  ${valid.data.formula}`);
          if (valid.data.result) console.log(`  ⇨ ${valid.data.result}`);
        }
        updated++;
      } else {
        toWrite.push({ wordId: item.wordId, data: valid.data });
      }
    }

    if (!dryRun && toWrite.length) {
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          await Promise.all(
            toWrite.map((w) =>
              prisma.wordAiDeepseek.update({
                where: { wordId: w.wordId },
                data: { etymology: w.data },
              }),
            ),
          );
          break;
        } catch (err) {
          console.error(`[写库] 第 ${attempt} 次失败:`, err instanceof Error ? err.message : err);
          if (attempt === 3) throw err;
          await new Promise((r) => setTimeout(r, 2000 * attempt));
        }
      }
      updated += toWrite.length;
    }

    const hitRate = totalHit + totalMiss > 0 ? ((totalHit / (totalHit + totalMiss)) * 100).toFixed(1) : "0.0";
    console.log(
      `[批次 ${Math.floor(i / BATCH_SIZE) + 1}] 已处理 ${Math.min(i + BATCH_SIZE, targets.length)}/${targets.length} | 有效 ${updated} | 缓存命中率 ${hitRate}% (hit=${totalHit}, miss=${totalMiss}, out=${totalComp}) | 累计费用 ¥${totalCost.toFixed(4)}`,
    );
  }

  console.log(`\n✅ 结束！共提炼 ${updated} 词 | 总计费用 ¥${totalCost.toFixed(4)}`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
