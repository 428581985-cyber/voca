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

// 自动从 .env.neon 读取 TOKENHUB_* / DEEPSEEK_API_KEY 与 NEON_DATABASE_URL（若未通过环境变量注入）
function loadEnvNeon() {
  const fp = path.join(process.cwd(), ".env.neon");
  if (!fs.existsSync(fp)) return;
  for (const line of fs.readFileSync(fp, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*"?([^"]*)"?\s*$/);
    if (!m) continue;
    const [, k, v] = m;
    if (
      (k === "DEEPSEEK_API_KEY" || k === "TOKENHUB_API_KEY" || k === "TOKENHUB_BASE_URL" || k === "TOKENHUB_MODEL") &&
      !process.env[k]
    ) {
      process.env[k] = v;
    }
    if (k === "NEON_DATABASE_URL" && !process.env.DATABASE_URL) process.env.DATABASE_URL = v;
  }
}
loadEnvNeon();

const argv = process.argv.slice(2);
const dryRun = argv.includes("--dry-run");
const previewOnly = argv.includes("--preview");
const countOnly = argv.includes("--count");
const allWords = argv.includes("--all");
const maxYuanArg = argv.find((a) => a.startsWith("--max-yuan="));
const limitArg = argv.find((a) => a.startsWith("--limit="));
const concurrencyArg = argv.find((a) => a.startsWith("--concurrency="));
const modelArg = argv.find((a) => a.startsWith("--model="));
const useTokenHub = Boolean(process.env.TOKENHUB_API_KEY);
const MAX_YUAN = maxYuanArg ? Number(maxYuanArg.split("=")[1]) : useTokenHub ? 9999 : 1.0;
const LIMIT = limitArg ? Number(limitArg.split("=")[1]) : allWords ? 50000 : 2500;
const CONCURRENCY = Math.max(1, Math.min(20, concurrencyArg ? Number(concurrencyArg.split("=")[1]) : useTokenHub ? 8 : 1));
const BATCH_SIZE = 30;

const FREE_MODEL_POOL = [
  "hy4",
  "hy4-flash",
  "glm-5.4",
  "glm-5.3-flashx",
  "glm-5.3-flash",
  "kimi-k3.1-pro",
];
let activeModelIdx = 0;
if (modelArg) {
  const requested = modelArg.split("=")[1];
  const idx = FREE_MODEL_POOL.indexOf(requested);
  if (idx >= 0) {
    FREE_MODEL_POOL.splice(idx, 1);
  }
  FREE_MODEL_POOL.unshift(requested);
}

// DeepSeek-chat 官方标准价（元 / 百万 token，TokenHub 免费额度按 0 计算）
const PRICE_CACHE_HIT = useTokenHub ? 0 : 0.2 / 1_000_000;
const PRICE_CACHE_MISS = useTokenHub ? 0 : 2.0 / 1_000_000;
const PRICE_OUTPUT = useTokenHub ? 0 : 8.0 / 1_000_000;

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

function extractJsonObject(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) return fenced[1].trim();
  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first >= 0 && last > first) return trimmed.slice(first, last + 1);
  return trimmed;
}

class QuotaExhaustedError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "QuotaExhaustedError";
  }
}

async function callLlm(items: BatchItem[], model: string) {
  const apiKey = useTokenHub ? process.env.TOKENHUB_API_KEY : process.env.DEEPSEEK_API_KEY;
  if (!apiKey) throw new Error("缺少 TOKENHUB_API_KEY / DEEPSEEK_API_KEY");

  const baseUrl = useTokenHub
    ? (process.env.TOKENHUB_BASE_URL || "https://tokenhub.tencentmaas.com/v1").replace(/\/+$/, "")
    : "https://api.deepseek.com";

  const userMsg = items.map((it) => `${it.spelling}: ${it.origin}`).join("\n");

  const payload: Record<string, unknown> = {
    model,
    temperature: model.startsWith("kimi") ? 1 : 0.1,
    max_tokens: 12000,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: userMsg },
    ],
  };

  // deepseek 与 hy4 系列支持关闭思考，省下 30%~40% 免费 Token 并提速
  if (useTokenHub && (model.startsWith("deepseek") || model.startsWith("hy4"))) {
    payload.enable_thinking = false;
    payload.thinking = { type: "disabled" };
  }

  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    const lower = txt.toLowerCase();
    if (
      useTokenHub &&
      (res.status === 402 ||
        res.status === 403 ||
        lower.includes("quota") ||
        lower.includes("arrear") ||
        lower.includes("balance") ||
        lower.includes("exhausted") ||
        lower.includes("免费额度") ||
        lower.includes("资源包") ||
        lower.includes("欠费") ||
        lower.includes("未开通"))
    ) {
      throw new QuotaExhaustedError(`[${model}] HTTP ${res.status}: ${txt.slice(0, 200)}`);
    }
    throw new Error(`[${model}] HTTP ${res.status}: ${txt.slice(0, 200)}`);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data: any = await res.json();
  const usage = data.usage ?? {};
  const hit = Number(usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? 0);
  const miss = Number(usage.prompt_cache_miss_tokens ?? Math.max(0, Number(usage.prompt_tokens ?? 0) - hit));
  const comp = Number(usage.completion_tokens ?? 0);
  const cost = hit * PRICE_CACHE_HIT + miss * PRICE_CACHE_MISS + comp * PRICE_OUTPUT;
  const content = extractJsonObject(String(data.choices?.[0]?.message?.content ?? "{}"));
  const parsed = JSON.parse(content) as Record<
    string,
    {
      items?: Array<{ tag: "前缀" | "词根" | "后缀" | "词源" | "演变"; text: string }>;
      formula?: string;
      result?: string;
    }
  >;
  return { parsed, hit, miss, comp, cost, model };
}

async function main() {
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
  } else if (allWords) {
    rows = await prisma.wordAiDeepseek.findMany({
      where: {
        source: "youdao-rich-v1",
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
        ...(activeWordIds ? { wordId: { in: activeWordIds } } : {}),
      },
      select: {
        wordId: true,
        etymology: true,
        word: { select: { spelling: true } },
      },
    });
  }

  let alreadyConverted = 0;
  let shortOrigin = 0;
  let noOrigin = 0;
  const candidates: BatchItem[] = [];
  for (const r of rows) {
    const e = r.etymology as { origin?: string | null; parts?: Array<{ part: string; meaning: string }>; items?: unknown[] } | null;
    if (Array.isArray(e?.items) && e.items.length > 0) {
      alreadyConverted++;
      continue;
    }
    if (!e?.origin) {
      noOrigin++;
      continue;
    }
    if (e.origin.length < 18) {
      shortOrigin++;
      continue;
    }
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
    console.log(
      JSON.stringify({
        scope: allWords ? "ALL_DB" : "ACTIVE_BOOKS",
        totalRows: rows.length,
        alreadyConverted,
        needConvert: candidates.length,
        long100Plus: ge100,
        mid40to99: mid,
        short18to39: short,
        shortLt18: shortOrigin,
        noOrigin,
      }),
    );
    return;
  }

  const providerLabel = useTokenHub ? `TokenHub 免费额度 (主模型=${FREE_MODEL_POOL[activeModelIdx]}, 并发=${CONCURRENCY})` : "DeepSeek 官方";
  console.log(
    `待提炼词源：${targets.length} 词 | 通道：${providerLabel} | 模式：${dryRun ? "只读预览 (--dry-run)" : "写入云端 Neon"}`,
  );

  const batches: BatchItem[][] = [];
  for (let i = 0; i < targets.length; i += BATCH_SIZE) {
    batches.push(targets.slice(i, i + BATCH_SIZE));
  }

  let totalHit = 0;
  let totalMiss = 0;
  let totalComp = 0;
  let totalCost = 0;
  let updated = 0;
  let doneBatches = 0;
  let nextBatchIdx = 0;
  let stopped = false;
  const modelStats: Record<string, { words: number; tokens: number }> = {};
  const t0 = Date.now();

  async function processOneBatch(batchIdx: number, batch: BatchItem[]) {
    let resBatch: Awaited<ReturnType<typeof callLlm>> | null = null;
    for (let attempt = 1; attempt <= 6; attempt++) {
      if (stopped) return;
      const reqModel = useTokenHub ? FREE_MODEL_POOL[activeModelIdx] : "deepseek-chat";
      try {
        resBatch = await callLlm(batch, reqModel);
        break;
      } catch (err) {
        if (err instanceof QuotaExhaustedError && useTokenHub) {
          if (FREE_MODEL_POOL[activeModelIdx] === reqModel) {
            if (activeModelIdx + 1 < FREE_MODEL_POOL.length) {
              activeModelIdx++;
              console.warn(
                `⚠️ 模型 ${reqModel} 免费额度已耗尽，自动切至下一梯队：${FREE_MODEL_POOL[activeModelIdx]}`,
              );
            } else {
              console.error("❌ 所有免费模型额度均已耗尽，安全停机！");
              stopped = true;
              return;
            }
          }
          continue;
        }
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[批次 ${batchIdx + 1}] (${reqModel}) 第 ${attempt} 次调用失败: ${msg}`);
        if (attempt < 6) {
          const waitMs = msg.includes("429") ? 4000 * attempt : 2500 * attempt;
          await new Promise((r) => setTimeout(r, waitMs));
        }
      }
    }
    if (!resBatch) {
      doneBatches++;
      return;
    }

    const { parsed, hit, miss, comp, cost, model } = resBatch;
    totalHit += hit;
    totalMiss += miss;
    totalComp += comp;
    totalCost += cost;

    const toWrite: Array<{ wordId: string; spelling: string; data: ReturnType<typeof AiEtymologySchema.parse> }> = [];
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
          console.log(`\n=== [${item.spelling}] (${model}) ===`);
          for (const row of valid.data.items) {
            console.log(`  [${row.tag}]  ${row.text}`);
          }
          if (valid.data.formula) console.log(`  ${valid.data.formula}`);
          if (valid.data.result) console.log(`  ⇨ ${valid.data.result}`);
        }
        updated++;
      } else {
        toWrite.push({ wordId: item.wordId, spelling: item.spelling, data: valid.data });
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

    if (!modelStats[model]) modelStats[model] = { words: 0, tokens: 0 };
    modelStats[model].words += toWrite.length;
    modelStats[model].tokens += hit + miss + comp;

    doneBatches++;
    if (totalCost >= MAX_YUAN) {
      console.log(`⚠️ 已触及预算上限 ¥${MAX_YUAN.toFixed(2)}，自动安全停止！`);
      stopped = true;
    }
    const elapsedSec = Math.max(1, Math.round((Date.now() - t0) / 1000));
    const speed = updated / elapsedSec;
    const pct = ((doneBatches / batches.length) * 100).toFixed(1);
    const remainSec = speed > 0 ? Math.round(Math.max(0, targets.length - updated) / speed) : 0;
    const etaStr = remainSec >= 60 ? `${Math.floor(remainSec / 60)}分${remainSec % 60}秒` : `${remainSec}秒`;
    const sample = toWrite.slice(0, 3).map((w) => w.spelling).join(", ");
    const totalTokK = ((totalHit + totalMiss + totalComp) / 1000).toFixed(1);
    const hitRate = totalHit + totalMiss > 0 ? ((totalHit / (totalHit + totalMiss)) * 100).toFixed(1) : "0.0";
    console.log(
      `[${pct}% | 批 ${doneBatches}/${batches.length} | ${model}] 已写 ${updated}/${targets.length} 词 | ${speed.toFixed(1)}词/s | 预计剩 ${etaStr} | 总Token ${totalTokK}k (缓存${hitRate}%) | 样本: ${sample}`,
    );
  }

  async function worker() {
    while (!stopped) {
      const idx = nextBatchIdx++;
      if (idx >= batches.length) break;
      await processOneBatch(idx, batches[idx]);
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, batches.length) }, () => worker()));

  const totalSec = Math.max(1, Math.round((Date.now() - t0) / 1000));
  console.log(`\n✅ 结束！共提炼 ${updated} 词 | 用时 ${Math.floor(totalSec / 60)}分${totalSec % 60}秒 | 总计费用 ¥${totalCost.toFixed(4)}`);
  console.log("📊 各模型用量明细:", JSON.stringify(modelStats));
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
