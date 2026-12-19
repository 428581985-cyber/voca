import { withUser, ok, fail } from "@/lib/api";
import { buildRunList, RUN_WORD_OPTIONS, type RunSource } from "@/lib/study";
import { resolveToday } from "@/lib/dates";
import { synthesizeEdge } from "@/lib/tts/edge";

const sources: RunSource[] = ["today", "done", "leech", "mywords"];

export const GET = withUser(async (req, _ctx, user) => {
  const sp = new URL(req.url).searchParams;
  // /api/tts 仅支持英文音色，释义与例句译文共用中文神经语音。
  if (sp.get("kind") === "definition") {
    const text = sp.get("t")?.trim();
    if (!text || text.length > 320) return fail(400, "中文片段长度不合法");
    try {
      const data = await synthesizeEdge(text, "zh-CN-XiaoxiaoNeural", "-4%", 3, true);
      return new Response(new Uint8Array(data), { headers: { "Content-Type": "audio/mpeg", "Cache-Control": "private, max-age=86400" } });
    } catch {
      return fail(503, "中文语音暂不可用");
    }
  }
  const today = resolveToday(sp.get("date"));
  const limit = (RUN_WORD_OPTIONS as readonly number[]).find((n) => n === Number(sp.get("limit")));
  const source = sources.find(s => s === sp.get("source")) ?? "today";
  return ok(await buildRunList(user.id, today, limit, source));
});
