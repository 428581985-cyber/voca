import { NextResponse } from "next/server";
import { resolveToday } from "@/lib/dates";
import { EXT_CORS, extJson, resolveExtUser } from "@/lib/my-words";
import type { RateResult } from "@/lib/scheduler";
import { GLOBAL_SCOPE, rateWord } from "@/lib/study";

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: EXT_CORS });
}

const ALLOWED = new Set<RateResult>(["know", "fuzzy", "master", "reset"]);

/** 桌面任务栏微复习 / 微学习打分接口：直连 FSRS-4.5 引擎并记入 study_log 与热力图 */
export async function POST(req: Request) {
  const user = await resolveExtUser(req);
  if (!user) return extJson({ error: "invalid_token" }, 401);

  let body: {
    wordId?: string;
    result?: string;
    lapsed?: boolean;
    easy?: boolean;
    hard?: boolean;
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
