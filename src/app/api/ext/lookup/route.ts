import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { candidateLemmas, lemmaBase } from "@/lib/lemma";
import { pickLemma } from "@/lib/dict";
import { dictLemmas, fetchYoudaoDict, lookupDictFields } from "@/lib/dict-db";
import { isValidWord } from "@/lib/words";
import { wordView } from "@/lib/word-view";
import { GLOBAL_SCOPE } from "@/lib/study";
import { EXT_CORS, extJson, resolveExtUser } from "@/lib/my-words";

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: EXT_CORS });
}

/** 浏览器插件查词接口：返回词义、音标、以及该词在 Voca 中的学习状态与是否已在生词本 */
export async function GET(req: Request) {
  const user = await resolveExtUser(req);
  if (!user) return extJson({ error: "invalid_token" }, 401);

  const u = new URL(req.url);
  const raw = (u.searchParams.get("w") ?? "").trim();
  const cands = candidateLemmas(raw).filter(isValidWord);
  if (!cands.length) return extJson({ error: "invalid_word" }, 400);
  const base = lemmaBase(raw);

  const [hits, lemmas, myBooks] = await Promise.all([
    prisma.word.findMany({ where: { spelling: { in: cands } } }),
    dictLemmas([base]),
    prisma.wordbook.findMany({ where: { ownerId: user.id, type: { not: "builtin" } }, select: { id: true } }),
  ]);
  const bySpelling = new Map(hits.map((h) => [h.spelling, h]));
  const dictLemma = lemmas.get(base);
  if (dictLemma && !bySpelling.has(base) && !cands.includes(dictLemma) && isValidWord(dictLemma)) {
    const h = await prisma.word.findUnique({ where: { spelling: dictLemma } });
    if (h) bySpelling.set(h.spelling, h);
  }
  const pick = pickLemma(raw, cands, (s) => bySpelling.has(s), { dictLemma, exchangeOf: (s) => bySpelling.get(s)?.exchange });
  const found = pick ? bySpelling.get(pick) : undefined;

  if (found) {
    const [prog, inBook] = await Promise.all([
      prisma.userWordProgress.findUnique({ where: { userId_wordId_scope: { userId: user.id, wordId: found.id, scope: GLOBAL_SCOPE } }, select: { status: true } }),
      myBooks.length
        ? prisma.wordbookWord.findFirst({ where: { wordbookId: { in: myBooks.map((b) => b.id) }, wordId: found.id }, select: { wordId: true } })
        : Promise.resolve(null),
    ]);
    const v = wordView(found, null);
    return extJson({
      spelling: found.spelling,
      display: found.display,
      phonetic: v.phonetic,
      meanings: v.meanings.map((m) => ({ pos: m.pos, defs: m.senses.map((s) => s.zh) })),
      status: prog?.status ?? "new",
      inMyWords: !!inBook,
    });
  }

  const dict = await lookupDictFields(cands);
  const hit = cands.map((c) => [c, dict.get(c)] as const).find(([, d]) => d);
  const dictRow = hit ? hit[1]! : await fetchYoudaoDict(cands[0]);
  const sp = hit ? hit[0] : cands[0];
  if (!dictRow) return extJson({ spelling: sp, display: null, phonetic: null, meanings: [], status: "new", inMyWords: false });

  const v = wordView({ spelling: sp, ...dictRow }, null);
  return extJson({
    spelling: sp,
    display: dictRow.display,
    phonetic: v.phonetic,
    meanings: v.meanings.map((m) => ({ pos: m.pos, defs: m.senses.map((s) => s.zh) })),
    status: "new",
    inMyWords: false,
  });
}
