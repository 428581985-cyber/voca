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

const EXAM_TAG_MAP: Array<[string, string]> = [
  ["zk", "中考"],
  ["gk", "高考"],
  ["cet4", "四级"],
  ["cet6", "六级"],
  ["ky", "考研"],
  ["toefl", "托福"],
  ["ielts", "雅思"],
  ["gre", "GRE"],
];

function parseExamTags(raw: string[] | string | null | undefined): string[] {
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : raw.split(/\s+/);
  const set = new Set(list.map((s) => s.trim().toLowerCase()).filter(Boolean));
  return EXAM_TAG_MAP.filter(([k]) => set.has(k)).map(([, label]) => label);
}

function richDict(spelling: string, display: string | null, tags: Parameters<typeof parseExamTags>[0], details: ReturnType<typeof wordView>) {
  const et = details.etymology;
  return {
    spelling,
    display,
    phoneticUs: details.phonetic?.us ?? "",
    phoneticUk: details.phonetic?.uk ?? "",
    tags: parseExamTags(tags),
    meanings: details.meanings.map((m) => ({ pos: m.pos, defs: m.senses.map((s) => s.zh) })),
    etymology: et ? {
      items: et.items.length ? et.items : et.parts.map(({ part, meaning }) => ({ tag: part, text: meaning })),
      formula: et.formula ?? "",
      result: et.result ?? "",
      origin: et.origin ?? "",
    } : null,
    examples: details.examples.slice(0, 3).map(({ en, zh }) => ({ en, zh })),
    phrases: (details.phrases.length ? details.phrases : details.collocations).slice(0, 3),
  };
}

/** 浏览器插件查词接口：返回词义、音标、考试等级标签、以及该词在 Voca 中的学习状态与是否已在生词本 */
export async function GET(req: Request) {
  const user = await resolveExtUser(req);
  if (!user) return extJson({ error: "invalid_token" }, 401);

  const u = new URL(req.url);
  const rich = u.searchParams.get("rich") === "1";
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
    const fields = { phoneticUs: true, phoneticUk: true, meanings: true, etymology: true, examples: true, phrases: true, collocations: true } as const;
    const [prog, inBook, content] = await Promise.all([
      // Keep the original dictionary-only response independent of optional AI data.
      prisma.userWordProgress.findUnique({ where: { userId_wordId_scope: { userId: user.id, wordId: found.id, scope: GLOBAL_SCOPE } }, select: { status: true } }),
      myBooks.length
        ? prisma.wordbookWord.findFirst({ where: { wordbookId: { in: myBooks.map((b) => b.id) }, wordId: found.id }, select: { wordId: true } })
        : Promise.resolve(null),
      rich ? prisma.word.findUnique({
        where: { id: found.id },
        select: { aiDeepseek: { select: fields }, aiOpenai: { select: fields } },
      }).catch(() => null) : null,
    ]);
    const v = wordView(found, null);
    const details = rich ? wordView(found, content?.aiDeepseek ?? content?.aiOpenai) : null;
    return extJson({
      ...(details && { dict: richDict(found.spelling, found.display, found.tags, details) }),
      spelling: found.spelling,
      display: found.display,
      phonetic: v.phonetic,
      meanings: v.meanings.map((m) => ({ pos: m.pos, defs: m.senses.map((s) => s.zh) })),
      tags: parseExamTags(found.tags),
      status: prog?.status ?? "new",
      inMyWords: !!inBook,
    });
  }

  const dict = await lookupDictFields(cands);
  const hit = cands.map((c) => [c, dict.get(c)] as const).find(([, d]) => d);
  const dictRow = hit ? hit[1]! : await fetchYoudaoDict(cands[0]);
  const sp = hit ? hit[0] : cands[0];
  if (!dictRow) return extJson({
    ...(rich && { dict: richDict(sp, null, [], wordView({ spelling: sp }, null)) }),
    spelling: sp, display: null, phonetic: null, meanings: [], tags: [], status: "new", inMyWords: false,
  });

  const v = wordView({ spelling: sp, ...dictRow }, null);
  return extJson({
    ...(rich && { dict: richDict(sp, dictRow.display, dictRow.tags, v) }),
    spelling: sp,
    display: dictRow.display,
    phonetic: v.phonetic,
    meanings: v.meanings.map((m) => ({ pos: m.pos, defs: m.senses.map((s) => s.zh) })),
    tags: parseExamTags(dictRow.tags),
    status: "new",
    inMyWords: false,
  });
}
