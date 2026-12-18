import { prisma } from "./db";

export type DailyPoint = {
  date: string;
  newCount: number;
  reviewCount: number;
  total: number;
  minutes: number;
};

export type ForecastPoint = { date: string; count: number };

export type StudyStatsPayload = {
  today: string;
  days: number;
  summary: {
    streak: number;
    bestStreak: number;
    activeDays: number;
    totalLearned: number;
    totalMastered: number;
    retention30d: number | null;
    totalMinutes: number;
    todayMinutes: number;
    todayNew: number;
    todayReview: number;
  };
  heatmap: DailyPoint[];
  forecast: ForecastPoint[];
  overdueCount: number;
  memoryBuckets: { short: number; mid: number; long: number; mastered: number };
};

export type DayDetailWord = {
  wordId: string;
  spelling: string;
  display: string | null;
  def: string;
  result: string;
};

export type DayDetailPayload = {
  date: string;
  minutes: number;
  newWords: DayDetailWord[];
  reviewWords: DayDetailWord[];
};

function shiftDate(date: string, days: number): string {
  const d = new Date(date + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// Include eight seconds for the first answer of each session. PostgreSQL round
// on nonnegative numeric values matches Math.round used by the day detail.
export async function getStudyStats(userId: string, today: string, days = 180): Promise<StudyStatsPayload> {
  days = Number.isFinite(days) ? Math.min(365, Math.max(30, Math.trunc(days))) : 180;
  const [daily, progress] = await Promise.all([
    prisma.$queryRaw<(DailyPoint & { reviewRecords: number; retainedRecords: number })[]>`
      WITH valid AS (
        SELECT word_id, study_date, studied_at, result,
          MIN(study_date) OVER (PARTITION BY word_id) AS first_date,
          LAG(studied_at) OVER (PARTITION BY study_date ORDER BY studied_at, id) AS previous_at
        FROM study_log
        WHERE user_id = ${userId} AND source = 'study'
          AND result IN ('know', 'fuzzy', 'master')
      )
      SELECT to_char(study_date, 'YYYY-MM-DD') AS date,
        COUNT(DISTINCT word_id) FILTER (WHERE study_date = first_date)::int AS "newCount",
        COUNT(DISTINCT word_id) FILTER (WHERE study_date > first_date)::int AS "reviewCount",
        COUNT(DISTINCT word_id)::int AS total,
        GREATEST(1, ROUND(SUM(CASE
          WHEN previous_at IS NULL OR studied_at - previous_at > INTERVAL '120 seconds' THEN 8
          ELSE EXTRACT(EPOCH FROM studied_at - previous_at)
        END) / 60))::int AS minutes,
        COUNT(*) FILTER (WHERE study_date > first_date)::int AS "reviewRecords",
        COUNT(*) FILTER (WHERE study_date > first_date AND result IN ('know', 'master'))::int AS "retainedRecords"
      FROM valid GROUP BY study_date ORDER BY study_date
    `,
    prisma.userWordProgress.findMany({
      where: { userId, scope: "", status: { in: ["learning", "mastered"] } },
      select: { status: true, stability: true, interval: true, dueDate: true },
    }),
  ]);

  let bestStreak = 0;
  let run = 0;
  let previous: string | undefined;
  let totalMinutes = 0;
  let reviewRecords = 0;
  let retainedRecords = 0;
  const retentionStart = shiftDate(today, -29);
  for (const point of daily) {
    run = previous && shiftDate(previous, 1) === point.date ? run + 1 : 1;
    bestStreak = Math.max(bestStreak, run);
    previous = point.date;
    totalMinutes += point.minutes;
    if (point.date >= retentionStart && point.date <= today) {
      reviewRecords += point.reviewRecords;
      retainedRecords += point.retainedRecords;
    }
  }
  const activeDates = new Set(daily.map((p) => p.date));
  let cursor = activeDates.has(today) ? today : shiftDate(today, -1);
  let streak = 0;
  while (activeDates.has(cursor)) {
    streak++;
    cursor = shiftDate(cursor, -1);
  }
  const forecast = Array.from({ length: 14 }, (_, i) => ({ date: shiftDate(today, i), count: 0 }));
  const forecastByDate = new Map(forecast.map((p) => [p.date, p]));
  const memoryBuckets = { short: 0, mid: 0, long: 0, mastered: 0 };
  let overdueCount = 0;
  for (const p of progress) {
    if (p.status === "mastered") {
      memoryBuckets.mastered++;
      continue;
    }
    const stability = p.stability ?? p.interval ?? 0;
    memoryBuckets[stability < 4 ? "short" : stability < 15 ? "mid" : "long"]++;
    const due = p.dueDate?.toISOString().slice(0, 10);
    if (due && due < today) overdueCount++;
    const point = due ? forecastByDate.get(due) : undefined;
    if (point) point.count++;
  }
  const todayPoint = daily.find((p) => p.date === today);
  const start = shiftDate(today, 1 - days);
  return {
    today, days,
    summary: {
      streak, bestStreak, activeDays: daily.length,
      totalLearned: progress.length, totalMastered: memoryBuckets.mastered,
      retention30d: reviewRecords ? Math.round(retainedRecords / reviewRecords * 100) : null,
      totalMinutes, todayMinutes: todayPoint?.minutes ?? 0,
      todayNew: todayPoint?.newCount ?? 0, todayReview: todayPoint?.reviewCount ?? 0,
    },
    heatmap: daily.filter((p) => p.date >= start && p.date <= today)
      .map(({ date, newCount, reviewCount, total, minutes }) => ({ date, newCount, reviewCount, total, minutes })),
    forecast, overdueCount, memoryBuckets,
  };
}

export async function getStudyDayDetail(userId: string, date: string): Promise<DayDetailPayload> {
  const logs = await prisma.$queryRaw<{
    wordId: string; spelling: string; display: string | null; translation: string | null;
    result: string; studiedAt: Date; firstDate: string;
  }[]>`
    WITH day_logs AS (
      SELECT word_id, result, studied_at, id FROM study_log
      WHERE user_id = ${userId} AND study_date = ${date}::date
        AND source = 'study' AND result IN ('know', 'fuzzy', 'master')
    ), first_dates AS (
      SELECT word_id, MIN(study_date) AS first_date FROM study_log
      WHERE user_id = ${userId} AND source = 'study' AND result IN ('know', 'fuzzy', 'master')
        AND word_id IN (SELECT word_id FROM day_logs)
      GROUP BY word_id
    )
    SELECT l.word_id AS "wordId", w.spelling, w.display, w.translation,
      l.result::text AS result, l.studied_at AS "studiedAt",
      to_char(f.first_date, 'YYYY-MM-DD') AS "firstDate"
    FROM day_logs l JOIN first_dates f ON f.word_id = l.word_id
      JOIN word w ON w.id = l.word_id
    ORDER BY l.studied_at, l.id
  `;
  let seconds = 0;
  let previous: number | undefined;
  const words = new Map<string, { word: DayDetailWord; firstDate: string }>();
  for (const log of logs) {
    const time = log.studiedAt.getTime();
    const diff = previous === undefined ? Infinity : (time - previous) / 1000;
    seconds += diff > 120 ? 8 : diff;
    previous = time;
    words.set(log.wordId, {
      firstDate: log.firstDate,
      word: {
        wordId: log.wordId, spelling: log.spelling, display: log.display, result: log.result,
        def: (log.translation ?? "").split(/\r?\n/).map((s) => s.trim()).find(Boolean)?.slice(0, 100) ?? "",
      },
    });
  }
  const newWords: DayDetailWord[] = [];
  const reviewWords: DayDetailWord[] = [];
  for (const { word, firstDate } of words.values()) {
    (firstDate === date ? newWords : reviewWords).push(word);
  }
  return { date, minutes: logs.length ? Math.max(1, Math.round(seconds / 60)) : 0, newWords, reviewWords };
}
