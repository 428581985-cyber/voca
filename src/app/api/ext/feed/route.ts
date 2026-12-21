import { NextResponse } from "next/server";
import { resolveToday } from "@/lib/dates";
import { EXT_CORS, extJson, resolveExtUser } from "@/lib/my-words";
import { buildRunList, type RunSource } from "@/lib/study";

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: EXT_CORS });
}

const SOURCES: RunSource[] = ["today", "done", "leech", "mywords"];

function formatPhonetic(p: unknown): string {
  if (!p) return "";
  if (typeof p === "string") return p.trim();
  if (typeof p === "object") {
    const obj = p as { us?: string; uk?: string };
    return (obj.us || obj.uk || "").trim();
  }
  return "";
}

/** 桌面任务栏词条拉取接口：支持 ?stream=1 NDJSON 流式返回，首词秒出 */
export async function GET(req: Request) {
  const user = await resolveExtUser(req);
  if (!user) return extJson({ error: "invalid_token" }, 401);

  const sp = new URL(req.url).searchParams;
  const today = resolveToday(sp.get("date"));
  const rawSource = sp.get("source") as RunSource | null;
  const requested: RunSource = rawSource && SOURCES.includes(rawSource) ? rawSource : "today";
  const limit = Math.min(100, Math.max(10, Number(sp.get("limit")) || 50));
  const wantStream = sp.get("stream") === "1";

  let usedSource: RunSource = requested;
  let data = await buildRunList(user.id, today, limit, usedSource);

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

  const mapped = data.words.map((w) => ({
    wordId: w.wordId,
    spelling: w.spelling,
    display: w.display ?? w.spelling,
    phonetic: formatPhonetic(w.phonetic),
    def: w.def ?? "",
    kind: w.kind,
  }));

  if (wantStream) {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(JSON.stringify({ meta: true, source: usedSource, requested, total: mapped.length }) + "\n"));
        for (const w of mapped) {
          controller.enqueue(encoder.encode(JSON.stringify(w) + "\n"));
        }
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        ...EXT_CORS,
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }

  return extJson({
    source: usedSource,
    requested,
    total: mapped.length,
    words: mapped,
  });
}
