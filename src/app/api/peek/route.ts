import { NextResponse } from "next/server";
import { handle, ApiError } from "@/lib/api";
import { prisma } from "@/lib/db";
import { candidateLemmas, lemmaBase } from "@/lib/lemma";
import { pickLemma } from "@/lib/dict";
import { dictLemmas, fetchYoudaoDict, lookupDictFields } from "@/lib/dict-db";
import { isStopword } from "@/lib/stopwords";
import { isValidWord } from "@/lib/words";
import { lemmaHint, wordView, type WordView } from "@/lib/word-view";
import type { WordStatus } from "@/lib/status";

type PeekResult = {
  spelling: string;
  display: string | null;
  status: WordStatus;
  phonetic: { us: string; uk: string } | null;
  core: string | null;
  meanings: Array<{ pos: string; defs: string[] }>;
  lemmaOf?: { base: string; label: string } | null;
  stopword?: boolean;
};

const PEEK_AI_SELECT = {
  aiDeepseek: { select: { phoneticUs: true, phoneticUk: true, core: true, corePos: true, meanings: true } },
} as const;

const serverPeekCache = new Map<string, PeekResult>();
const MAX_CACHE = 2000;

function jsonCached(data: PeekResult) {
  return NextResponse.json(data, { headers: { "Cache-Control": "private, max-age=3600" } });
}

const peek = (spelling: string, display: string | null, status: WordStatus, v: WordView, exchange: string | null | undefined): PeekResult => ({
  spelling, display, status, phonetic: v.phonetic, core: v.core,
  meanings: v.meanings.map((m) => ({ pos: m.pos, defs: m.senses.map((s) => s.zh) })),
  lemmaOf: lemmaHint(spelling, exchange, v.core),
});
const empty = (spelling: string, stopword = false): PeekResult => ({ spelling, display: null, status: "none" as const, phonetic: null, core: null, meanings: [], ...(stopword ? { stopword: true } : {}) });

/**
 * 点词弹框（纯静态词典查词）：不查登录态、学习状态和用户设置，并带服务端内存缓存，实现毫秒级响应。
 */
export const GET = handle(async (req) => {
  const u = new URL(req.url);
  const raw = (u.searchParams.get("w") ?? "").trim();
  const key = raw.toLowerCase();
  if (!key) throw new ApiError(400, "参数不正确");

  const cached = serverPeekCache.get(key);
  if (cached) return jsonCached(cached);

  const cands = candidateLemmas(raw).filter(isValidWord);
  if (!cands.length) throw new ApiError(400, "参数不正确");
  const base = lemmaBase(raw);

  const [hits, lemmas] = await Promise.all([
    prisma.word.findMany({ where: { spelling: { in: cands } }, include: PEEK_AI_SELECT }),
    dictLemmas([base]),
  ]);
  const bySpelling = new Map(hits.map((h) => [h.spelling, h]));
  const dictLemma = lemmas.get(base);
  if (dictLemma && !bySpelling.has(base) && !cands.includes(dictLemma) && isValidWord(dictLemma)) {
    for (const h of await prisma.word.findMany({ where: { spelling: dictLemma }, include: PEEK_AI_SELECT })) bySpelling.set(h.spelling, h);
  }
  const pick = pickLemma(raw, cands, (s) => bySpelling.has(s), { dictLemma, exchangeOf: (s) => bySpelling.get(s)?.exchange });
  const found = pick ? bySpelling.get(pick) : undefined;

  let result: PeekResult;
  if (found) {
    result = peek(found.spelling, found.display, "none", wordView(found, found.aiDeepseek, found.aiDeepseek ? "deepseek" : null), found.exchange);
  } else if (isStopword(cands[0])) {
    result = empty(cands[0], true);
  } else {
    const dict = await lookupDictFields(cands);
    const hit = cands.map((c) => [c, dict.get(c)] as const).find(([, d]) => d);
    if (hit) {
      result = peek(hit[0], hit[1]!.display, "none", wordView({ spelling: hit[0], ...hit[1]! }, null), hit[1]!.exchange);
    } else {
      const online = await fetchYoudaoDict(cands[0]);
      result = online
        ? peek(cands[0], online.display, "none", wordView({ spelling: cands[0], ...online }, null), online.exchange)
        : empty(cands[0]);
    }
  }

  serverPeekCache.set(key, result);
  if (serverPeekCache.size > MAX_CACHE) {
    const first = serverPeekCache.keys().next().value;
    if (first) serverPeekCache.delete(first);
  }
  return jsonCached(result);
});
