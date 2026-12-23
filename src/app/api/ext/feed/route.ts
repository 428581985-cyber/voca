import { NextResponse } from "next/server";
import { resolveToday } from "@/lib/dates";
import { EXT_CORS, extJson, resolveExtUser } from "@/lib/my-words";
import { applyRating, NEW_PROGRESS } from "@/lib/scheduler";
import { buildRunList, buildSmartReviewFeed, buildTodayQueue, schedulerOptions, type RunSource, type SmartReviewPreviewD } from "@/lib/study";

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: EXT_CORS });
}

type FeedSource = "review" | "learn" | RunSource;
const RUN_SOURCES: RunSource[] = ["today", "done", "leech", "mywords"];

function formatPhonetic(p: unknown): string {
  if (!p) return "";
  if (typeof p === "string") return p.trim();
  if (typeof p === "object") {
    const obj = p as { us?: string; uk?: string };
    return (obj.us || obj.uk || "").trim();
  }
  return "";
}

type FeedWord = {
  wordId: string;
  spelling: string;
  display: string;
  phonetic: string;
  def: string;
  exEn: string;
  exZh: string;
  kind: string;
  difficulty?: number | null;
  lapses?: number;
  tier?: string;
  doneToday?: boolean;
  previewD?: SmartReviewPreviewD;
};

/** 桌面任务栏词条 & 微背词拉取接口：支持 review/learn 真实学习队列、随看音源及 ?stream=1 NDJSON 流式返回 */
export async function GET(req: Request) {
  const user = await resolveExtUser(req);
  if (!user) return extJson({ error: "invalid_token" }, 401);

  const sp = new URL(req.url).searchParams;
  const today = resolveToday(sp.get("date"));
  const rawSource = (sp.get("source") ?? "review") as FeedSource;
  const limit = Math.min(100, Math.max(10, Number(sp.get("limit")) || 50));
  const wantStream = sp.get("stream") === "1";
  const excludeIds = (sp.get("exclude") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 180);

  let usedSource: FeedSource = rawSource;
  let mapped: FeedWord[] = [];
  let reviewCount = 0;
  let newCount = 0;
  let freeReview = false;

  if (rawSource === "review") {
    const smart = await buildSmartReviewFeed(user.id, today, limit, excludeIds);
    reviewCount = smart.reviewCount;
    newCount = smart.newCount;
    freeReview = smart.freeReview;
    mapped = smart.items.map((it) => ({
      wordId: it.wordId,
      spelling: it.spelling,
      display: it.display,
      phonetic: formatPhonetic(it.phonetic),
      def: it.def,
      exEn: it.exEn,
      exZh: it.exZh,
      kind: it.kind,
      difficulty: it.difficulty,
      lapses: it.lapses,
      tier: it.tier,
      doneToday: it.doneToday,
      previewD: it.previewD,
    }));
  } else if (rawSource === "learn") {
    const [q, opts] = await Promise.all([
      buildTodayQueue(user.id, today, { mode: "learn" }),
      schedulerOptions(user.id),
    ]);
    const roundD = (v: number | null | undefined) =>
      v != null ? Number(Math.max(1, Math.min(10, v)).toFixed(1)) : null;
    const newPreviewD: SmartReviewPreviewD = {
      know: roundD(applyRating(NEW_PROGRESS, "know", today, opts).progress.difficulty),
      hard: roundD(applyRating(NEW_PROGRESS, "know", today, { ...opts, hard: true }).progress.difficulty),
      easy: roundD(applyRating(NEW_PROGRESS, "know", today, { ...opts, easy: true }).progress.difficulty),
      fuzzy: roundD(applyRating(NEW_PROGRESS, "fuzzy", today, opts).progress.difficulty),
    };
    reviewCount = q.stats.reviewCount;
    newCount = q.stats.newCount;
    mapped = q.items.slice(0, limit).map((it) => {
      const meanings = it.preview?.meanings ?? [];
      const def = meanings
        .slice(0, 3)
        .map((m) => `${m.pos ? m.pos + " " : ""}${m.senses.slice(0, 2).map((s) => s.zh).join("；")}`)
        .filter(Boolean)
        .join("  ");
      const ex = it.preview?.examples?.[0];
      return {
        wordId: it.wordId,
        spelling: it.spelling,
        display: it.display ?? it.spelling,
        phonetic: formatPhonetic(it.phonetic),
        def,
        exEn: ex?.en ?? "",
        exZh: ex?.zh ?? "",
        kind: it.kind,
        difficulty: it.progress?.reps && it.progress.difficulty != null ? Number(it.progress.difficulty.toFixed(1)) : null,
        lapses: it.progress?.lapses ?? 0,
        tier: "learn",
        doneToday: false,
        previewD: newPreviewD,
      };
    });
  } else {
    let runSrc: RunSource = RUN_SOURCES.includes(rawSource as RunSource) ? (rawSource as RunSource) : "today";
    let data = await buildRunList(user.id, today, limit, runSrc);
    if (!data.words.length) {
      const fallbacks: RunSource[] = (["today", "leech", "mywords", "done"] as RunSource[]).filter((s) => s !== runSrc);
      for (const fb of fallbacks) {
        const next = await buildRunList(user.id, today, limit, fb);
        if (next.words.length) {
          data = next;
          runSrc = fb;
          break;
        }
      }
    }
    usedSource = runSrc;
    mapped = data.words.map((w) => ({
      wordId: w.wordId,
      spelling: w.spelling,
      display: w.display ?? w.spelling,
      phonetic: formatPhonetic(w.phonetic),
      def: w.def ?? "",
      exEn: w.examples?.[0]?.en ?? "",
      exZh: w.examples?.[0]?.zh ?? "",
      kind: w.kind,
    }));
  }

  const meta = { meta: true, source: usedSource, requested: rawSource, total: mapped.length, reviewCount, newCount, freeReview };

  if (wantStream) {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(JSON.stringify(meta) + "\n"));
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
    requested: rawSource,
    total: mapped.length,
    reviewCount,
    newCount,
    freeReview,
    words: mapped,
  });
}
