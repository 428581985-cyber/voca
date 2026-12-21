import { NextResponse } from "next/server";
import { resolveToday } from "@/lib/dates";
import { EXT_CORS, extJson, resolveExtUser } from "@/lib/my-words";
import { GLOBAL_SCOPE, rateWord } from "@/lib/study";

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: EXT_CORS });
}

/** 桌面任务栏一键标熟接口：使用 extToken 鉴权 */
export async function POST(req: Request) {
  const user = await resolveExtUser(req);
  if (!user) return extJson({ error: "invalid_token" }, 401);

  let body: { wordId?: string; date?: string } = {};
  try {
    body = (await req.json()) as { wordId?: string; date?: string };
  } catch {
    return extJson({ error: "invalid_json" }, 400);
  }

  const wordId = body.wordId?.trim();
  if (!wordId) return extJson({ error: "missing_wordId" }, 400);

  const today = resolveToday(body.date);
  const res = await rateWord(user.id, wordId, "master", today, `bar-${wordId}-${Date.now()}`, "list", false, GLOBAL_SCOPE);
  return extJson({ ok: true, wordId, nextInterval: res.nextInterval });
}
