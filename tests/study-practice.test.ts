import { beforeEach, describe, expect, it, vi } from "vitest";
import { correctPracticeDifficulty, practiceDifficulty, reviewTask } from "../src/lib/study-practice";
import { NEW_PROGRESS } from "../src/lib/scheduler";

const { tx, db } = vi.hoisted(() => {
  const tx = {
    $executeRaw: vi.fn(),
    userWordProgress: { findUnique: vi.fn(), upsert: vi.fn() },
    studyPractice: { findUnique: vi.fn(), upsert: vi.fn() },
    studyLog: { findUnique: vi.fn(), findFirst: vi.fn(), create: vi.fn() },
  };
  return { tx, db: { $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)) } };
});
vi.mock("../src/lib/db", () => ({ prisma: db }));
vi.mock("../src/lib/config", () => ({ getConfig: vi.fn(async () => ""), getConfigInt: vi.fn(async () => 60) }));
import { ratePractice, rateWord } from "../src/lib/study";

describe("个人困难值与复习题型", () => {
  it("未知或困难的词保留例句，只有跨过难度门槛才开放盲听和拼写", () => {
    expect(reviewTask(undefined)).toBe("context");
    expect(reviewTask(null)).toBe("context");
    expect(reviewTask(8.8)).toBe("context");
    expect(reviewTask(5.01)).toBe("context");
    expect(reviewTask(5)).toBe("blind");
    expect(reviewTask(3.01)).toBe("blind");
    expect(reviewTask(3)).toBe("spell");
    expect(reviewTask(practiceDifficulty(4.8, false))).toBe("context");
  });
  it("答对逐次降低，答错升高，限定在 1–10；边界处记错也可正确撤销", () => {
    expect(practiceDifficulty(8.8, true)).toBe(8.5);
    expect(practiceDifficulty(8.8, false)).toBe(9.6);
    expect(practiceDifficulty(null, true)).toBe(5.2);
    expect(practiceDifficulty(1.1, true)).toBe(1);
    expect(practiceDifficulty(9.8, false)).toBe(10);
    expect(correctPracticeDifficulty(8.5, -0.3)).toBe(9.6);
    expect(correctPracticeDifficulty(1, -0.1)).toBe(1.9);
  });
});

describe("逐题保存与重试", () => {
  const existing = { ...NEW_PROGRESS, status: "learning", difficulty: 8.8, reps: 9, lapses: 2, interval: 7, stability: 10, lastReview: new Date("2026-12-09T00:00:00Z"), dueDate: new Date("2026-12-16T00:00:00Z") };
  beforeEach(() => {
    vi.clearAllMocks();
    tx.userWordProgress.findUnique.mockResolvedValue(existing);
    tx.studyPractice.findUnique.mockResolvedValue(null);
    tx.studyLog.findFirst.mockResolvedValue(null);
  });
  it("立即保存困难值，不改变复习次数、遗忘次数、日期或完成记录", async () => {
    const r = await ratePractice("u", "w", false, "2026-12-16", "attempt", "book");
    expect(r.progress).toMatchObject({ difficulty: 9.6, interval: 7, reps: 9, lapses: 2, lastReview: "2026-12-09", dueDate: "2026-12-16" });
    expect(tx.userWordProgress.upsert.mock.calls[0][0].update).toEqual({ difficulty: 9.6 });
    expect(tx.studyPractice.upsert.mock.calls[0][0].create).toMatchObject({ userId: "u", wordId: "w", scope: "book", clientTs: "attempt", result: "fuzzy" });
    expect(tx.studyLog.create).not.toHaveBeenCalled();
  });
  it("同一题重复提交不重复扣分，认识改记错只计一次失败", async () => {
    tx.userWordProgress.findUnique.mockResolvedValue({ ...existing, difficulty: 8.5 });
    tx.studyPractice.findUnique.mockResolvedValue({ wordId: "w", scope: "book", result: "know", difficultyDelta: -0.3 });
    expect((await ratePractice("u", "w", true, "2026-12-16", "a", "book")).progress.difficulty).toBe(8.5);
    expect(tx.userWordProgress.upsert).not.toHaveBeenCalled();
    expect((await ratePractice("u", "w", false, "2026-12-16", "a", "book")).progress.difficulty).toBe(9.6);
    tx.studyPractice.findUnique.mockResolvedValue({ wordId: "w", scope: "book", result: "fuzzy", difficultyDelta: 0.8 });
    tx.userWordProgress.upsert.mockClear();
    await ratePractice("u", "w", false, "2026-12-16", "a", "book");
    expect(tx.userWordProgress.upsert).not.toHaveBeenCalled();
  });
  it("新词题内反馈仅建立难度记录，不提前毕业", async () => {
    tx.userWordProgress.findUnique.mockResolvedValue(null);
    const r = await ratePractice("u", "w", true, "2026-12-16", "a", "");
    expect(r.progress).toMatchObject({ status: "new", reps: 0, interval: 0, difficulty: 5.2 });
    expect(tx.userWordProgress.upsert.mock.calls[0][0].create).toEqual({ userId: "u", wordId: "w", scope: "", difficulty: 5.2 });
  });
  it("过期请求与已掌握词不覆盖新进度；标识不能跨词或跨作用域复用", async () => {
    tx.userWordProgress.findUnique.mockResolvedValue({ ...existing, status: "mastered" });
    await ratePractice("u", "w", false, "2026-12-16", "a", "book");
    expect(tx.userWordProgress.upsert).not.toHaveBeenCalled();
    tx.userWordProgress.findUnique.mockResolvedValue({ ...existing, lastReview: new Date("2026-12-17T00:00:00Z") });
    await ratePractice("u", "w", false, "2026-12-16", "a", "book");
    expect(tx.userWordProgress.upsert).not.toHaveBeenCalled();
    tx.studyPractice.findUnique.mockResolvedValue({ wordId: "other", scope: "book" });
    await expect(ratePractice("u", "w", false, "2026-12-16", "a", "book")).rejects.toThrow("练习标识不匹配");
  });
  it("四轮毕业保留逐题困难值，仍安排次日复习且只增加一次遗忘", async () => {
    const r = await rateWord("u", "w", "know", "2026-12-16", undefined, "study", false, "book", true, true);
    expect(r.progress).toMatchObject({ difficulty: 8.8, interval: 1, dueDate: "2026-12-17", reps: 10, lapses: 3 });
    expect(tx.studyLog.create).toHaveBeenCalledOnce();
  });
});
