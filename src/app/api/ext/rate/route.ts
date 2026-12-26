import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { resolveToday } from "@/lib/dates";
import { EXT_CORS, extJson, resolveExtUser } from "@/lib/my-words";
import type { RateResult } from "@/lib/scheduler";
import { GLOBAL_SCOPE, rateWord } from "@/lib/study";

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: EXT_CORS });
}

const ALLOWED = new Set<RateResult>(["know", "fuzzy", "master", "reset"]);

/** 桌面任务栏打分接口：支持 extra=true（额外巩固：不消耗网页端今日正式复习，只对称温和微调 D） */
export async function POST(req: Request) {
  const user = await resolveExtUser(req);
  if (!user) return extJson({ error: "invalid_token" }, 401);

  let body: {
    wordId?: string;
    result?: string;
    lapsed?: boolean;
    easy?: boolean;
    hard?: boolean;
    extra?: boolean;
    date?: string;
  } = {};
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return extJson({ error: "invalid_json" }, 400);
  }

  const wordId = body.wordId?.trim();
  const result = body.result as RateResult | undefined;
  if (!wordId || !result || !ALLOWED.has(result)) {
    return extJson({ error: "invalid_params" }, 400);
  }

  // 额外巩固模式（路线 A 平衡版）：绝不改 dueDate / interval / stability，不顶替网页端正式复习与默写，仅对称温和微调 difficulty
  if (body.extra && (result === "know" || result === "fuzzy")) {
    const existing = await prisma.userWordProgress.findUnique({
      where: { userId_wordId_scope: { userId: user.id, wordId, scope: GLOBAL_SCOPE } },
      select: { difficulty: true, interval: true, status: true },
    });
    if (!existing || existing.status === "mastered" || existing.status === "removed") {
      const curD = existing?.difficulty != null ? Number(Math.max(1, Math.min(10, existing.difficulty)).toFixed(1)) : null;
      return extJson({ ok: true, wordId, nextInterval: existing?.interval ?? 0, reviewLabel: "额外巩固", difficulty: curD });
    }
    const baseD = existing.difficulty ?? 5;
    let nextD = baseD;
    if (result === "fuzzy") {
      // 温和 +0.35（远低于正式 Again 的 +1.8），避免拉爆难度导致两极分化
      nextD = Math.min(10, Number((baseD + 0.35).toFixed(2)));
    } else if (result === "know" && !body.lapsed && !body.hard && baseD > 5.0) {
      // 跨词热身无提示认识：高难词温和 -0.15（秒认 -0.25），对称回落
      const step = body.easy ? 0.25 : 0.15;
      nextD = Math.max(5.0, Number((baseD - step).toFixed(2)));
    }
    if (nextD !== baseD) {
      await prisma.userWordProgress.update({
        where: { userId_wordId_scope: { userId: user.id, wordId, scope: GLOBAL_SCOPE } },
        data: { difficulty: nextD },
      });
    }
    return extJson({
      ok: true,
      wordId,
      nextInterval: existing.interval,
      reviewLabel: result === "fuzzy" ? "额外巩固 · 2 阶回炉" : "额外巩固 · 已记录",
      difficulty: Number(Math.max(1, Math.min(10, nextD)).toFixed(1)),
    });
  }

  const today = resolveToday(body.date);
  const res = await rateWord(
    user.id,
    wordId,
    result,
    today,
    `bar-${wordId}-${Date.now()}`,
    "study",
    false,
    GLOBAL_SCOPE,
    !!body.lapsed,
    false,
    undefined,
    !!body.easy,
    !!body.hard,
  );

  const reviewLabel =
    result === "reset"
      ? "已重置 · 重新学习"
      : result === "master" || res.nextInterval === -1
        ? "已标熟"
        : res.nextInterval <= 1
          ? "明天复习"
          : `${res.nextInterval} 天后复习`;

  const difficulty =
    res.progress?.difficulty != null
      ? Number(Math.max(1, Math.min(10, res.progress.difficulty)).toFixed(1))
      : null;

  return extJson({
    ok: true,
    wordId,
    nextInterval: res.nextInterval,
    reviewLabel,
    difficulty,
  });
}
