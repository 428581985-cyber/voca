import { z } from "zod";
import { withUser, ok, readJson } from "@/lib/api";
import { rateWord, ratePractice, schedulerOptions, scopeOfBook } from "@/lib/study";
import { resolveToday } from "@/lib/dates";
import { rateLabels } from "@/lib/scheduler";

export const POST = withUser(async (req, _ctx, user) => {
  const body = z.object({
    wordId: z.string(), result: z.enum(["know", "fuzzy", "master", "reset", "remove"]),
    clientTs: z.string().max(64).optional(), date: z.string().optional(),
    // 单词列表的「加进度」与跑步模式里的「加进度 / 已掌握」也走这里（要 know 的那几条守卫），但来源是 list：
    // 首页的「今日已完成」和当天新词配额只算学习卡上的打分（审计 F024）
    source: z.enum(["study", "list"]).optional(),
    // 只算不写：列表的「加进度」先拿结果本地显示、撤销期过后再真正提交（见 rateWord）
    preview: z.boolean().optional(),
    // 打在哪本词库的进度上（需求 3.3.6 独立进度）：学习页传队列拉出来时的当前词库、列表页传这本；不传按当前学习词库
    wordbookId: z.string().max(64).optional(),
    // 本轮 4 步学习/重学中曾答错：过关后按隔天（+1 天）安排复习，而非当天重排
    lapsed: z.boolean().optional(),
    // 强输出证据（如听音拼写一次过）：映射为 FSRS Rating.Easy
    easy: z.boolean().optional(),
    hard: z.boolean().optional(),
    practice: z.boolean().optional(),
    practiceRated: z.boolean().optional(),
    offlineBaseReps: z.number().int().min(0).optional(),
  }).refine((b) => !b.practice || (!!b.clientTs && (b.result === "know" || b.result === "fuzzy")), "练习需要唯一标识和作答结果").parse(await readJson(req));
  const today = resolveToday(body.date);
  const scope = await scopeOfBook(user.id, body.wordbookId);
  const r = body.practice
    ? await ratePractice(user.id, body.wordId, body.result === "know", today, body.clientTs!, scope)
    : await rateWord(user.id, body.wordId, body.result, today, body.clientTs, body.source ?? "study", body.preview ?? false, scope, body.lapsed ?? false, body.practiceRated ?? false, body.offlineBaseReps, body.easy ?? false, body.hard ?? false);
  return ok({ ...r, wordId: body.wordId, scope, labels: rateLabels(r.progress, await schedulerOptions(), today) });
});
