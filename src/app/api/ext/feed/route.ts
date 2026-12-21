import { NextResponse } from "next/server";
import { resolveToday } from "@/lib/dates";
import { EXT_CORS, extJson, resolveExtUser } from "@/lib/my-words";
import { buildRunList, type RunSource } from "@/lib/study";

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: EXT_CORS });
}

const SOURCES: RunSource[] = ["today", "done", "leech", "mywords"];

/** 桌面任务栏词条拉取接口：使用 extToken 鉴权，自动兜底避免空词表 */
export async function GET(req: Request) {
  const user = await resolveExtUser(req);
  if (!user) return extJson({ error: "invalid_token" }, 401);

  const sp = new URL(req.url).searchParams;
  const today = resolveToday(sp.get("date"));
  const rawSource = sp.get("source") as RunSource | null;
  const requested: RunSource = rawSource && SOURCES.includes(rawSource) ? rawSource : "today";
  const limit = Math.min(100, Math.max(10, Number(sp.get("limit")) || 50));

  let usedSource: RunSource = requested;
  let data = await buildRunList(user.id, today, limit, usedSource);

  // 若所选音源今日为空，按优先级自动兜底，确保任务栏词条始终有词可看
  if (!data.words.length) {
    const fallbacks: RunSource[] = (["today", "leech", "mywords", "done"] as RunSource[]).filter((s) => s !== requested);
    for (const fb of fallbacks) {
      const next = await buildRunList(user.id, today, limit, fb);
      if (next.words.length) {
        data = next;
        usedSource = fb;
        break;
      }
    }
  }

  return extJson({
    source: usedSource,
    requested,
    total: data.words.length,
    words: data.words.map((w) => ({
      wordId: w.wordId,
      spelling: w.spelling,
      display: w.display ?? w.spelling,
      phonetic: w.phonetic ?? "",
      def: w.def ?? "",
      kind: w.kind,
    })),
  });
}
