import { beforeEach, describe, expect, it, vi } from "vitest";
import { reviewTask } from "../src/lib/study-practice";
import { applyRating, NEW_PROGRESS } from "../src/lib/scheduler";

const { tx, db } = vi.hoisted(() => {
  const tx = {
    $executeRaw: vi.fn(),
    userWordProgress: { findUnique: vi.fn(), upsert: vi.fn() },
    studyLog: { findUnique: vi.fn(), findFirst: vi.fn(), create: vi.fn() },
    wordbook: { findMany: vi.fn(async () => []) },
  };
  return {
    tx,
    db: {
      userWordProgress: { findUnique: vi.fn() },
      $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
    },
  };
});
vi.mock("../src/lib/db", () => ({ prisma: db }));
vi.mock("../src/lib/config", () => ({ getConfig: vi.fn(async () => ""), getConfigInt: vi.fn(async () => 60) }));
import { ratePractice, rateWord } from "../src/lib/study";

describe("FSRS 单核题型升级与难度纯净性", () => {
  it("复习题型按记忆稳定性 S（天）升级：S < 4 例句、4 ≤ S < 15 盲听、S ≥ 15 拼写", () => {
    expect(reviewTask(undefined)).toBe("context");
    expect(reviewTask(null)).toBe("context");
    expect(reviewTask(0)).toBe("context");
    expect(reviewTask(3.99)).toBe("context");
    expect(reviewTask(4)).toBe("blind");
    expect(reviewTask(14.99)).toBe("blind");
    expect(reviewTask(15)).toBe("spell");
    expect(reviewTask(45)).toBe("spell");
  });

  it("拼写一次过（easy: true）比普通认识（Good）获得更高的 FSRS 稳定性增长", () => {
    const base = {
      ...NEW_PROGRESS,
      status: "learning" as const,
      difficulty: 5.5,
      stability: 16,
      interval: 16,
      reps: 3,
      lapses: 0,
      lastReview: "2026-12-01",
      dueDate: "2026-12-17",
    };
    const good = applyRating(base, "know", "2026-12-17");
    const easy = applyRating(base, "know", "2026-12-17", { easy: true });
    expect(easy.progress.stability!).toBeGreaterThan(good.progress.stability!);
    expect(easy.progress.difficulty!).toBeLessThan(good.progress.difficulty!);
  });
});

describe("FSRS 单核打分保护", () => {
  const existing = {
    ...NEW_PROGRESS,
    status: "learning",
    difficulty: 7.2,
    reps: 4,
    lapses: 1,
    interval: 7,
    stability: 10,
    lastReview: new Date("2026-12-10T00:00:00Z"),
    dueDate: new Date("2026-12-17T00:00:00Z"),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    db.userWordProgress.findUnique.mockResolvedValue(existing);
    tx.userWordProgress.findUnique.mockResolvedValue(existing);
    tx.studyLog.findFirst.mockResolvedValue(null);
  });

  it("ratePractice 不再覆盖或污染 FSRS difficulty", async () => {
    const r = await ratePractice("u", "w", false, "2026-12-17", "attempt", "book");
    expect(r.progress.difficulty).toBe(7.2);
    expect(tx.userWordProgress.upsert).not.toHaveBeenCalled();
    expect(tx.studyLog.create).not.toHaveBeenCalled();
  });

  it("rateWord 走 FSRS 自身计算并更新 difficulty 与 stability", async () => {
    const r = await rateWord("u", "w", "know", "2026-12-17", undefined, "study", false, "book", false, true, undefined, true);
    expect(r.progress.stability!).toBeGreaterThan(10);
    expect(r.progress.difficulty!).toBeLessThan(7.2);
    expect(tx.studyLog.create).toHaveBeenCalledOnce();
  });
});
