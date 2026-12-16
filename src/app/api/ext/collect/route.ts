import { NextResponse } from "next/server";
import { z } from "zod";
import { getOrCreateWord } from "@/lib/dict-db";
import { isValidWord, normalizeWord } from "@/lib/words";
import { addWordsToMyWordsAndReset, EXT_CORS, extJson, resolveExtUser, type WordSource } from "@/lib/my-words";

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: EXT_CORS });
}

/** 浏览器插件一键收词接口：加入「我的生词」并自动重置为新词重背 */
export async function POST(req: Request) {
  const user = await resolveExtUser(req);
  if (!user) return extJson({ error: "invalid_token" }, 401);

  try {
    const body = z.object({
      spelling: z.string().min(1).max(80).optional(),
      word: z.string().min(1).max(80).optional(),
      source: z.enum(["ext", "mobile", "web", "import"]).optional(),
    }).parse(await req.json());
    const raw = (body.spelling ?? body.word ?? "").trim();
    if (!raw) return extJson({ error: "missing_word" }, 400);
    const spelling = normalizeWord(raw);
    if (!isValidWord(spelling)) return extJson({ error: "invalid_word" }, 400);
    const source: WordSource = body.source ?? "ext";

    const word = await getOrCreateWord(spelling);
    const r = await addWordsToMyWordsAndReset(user.id, [word.id], source);
    return extJson({
      ok: true,
      added: r.addedCount > 0,
      reset: r.resetCount > 0,
      resetToNew: r.resetCount > 0,
      spelling: word.spelling,
      display: word.display,
      status: "new",
      source,
    });
  } catch (e) {
    return extJson({ error: (e as Error).message || "bad_request" }, 400);
  }
}
