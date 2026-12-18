import { describe, expect, it } from "vitest";
import { reconcileReviewGroup, smartGroupGoal } from "../src/lib/study-group";

const word = (id: number, patch: Partial<{ stage: number; active: boolean; dueAt: number; graduated: boolean; mastered: boolean; lapsed: boolean; difficulty: number; practiceRated: boolean }> = {}) => ({
  wordId: `w${id}`, stage: 0, active: false, dueAt: 0, graduated: false, mastered: false, difficulty: 5, ...patch,
});
const words = (start: number, end: number) => Array.from({ length: end - start + 1 }, (_, i) => word(start + i));
const ids = (pool: ReturnType<typeof words>) => pool.map((it) => it.wordId);

describe("按剩余词数分组", () => {
  it("20 个一组时，剩余 21–26 个全部合并；27 个先背 20 个", () => {
    expect(smartGroupGoal(19, 20)).toBe(19);
    expect(smartGroupGoal(20, 20)).toBe(20);
    expect(smartGroupGoal(21, 20)).toBe(21);
    expect(smartGroupGoal(26, 20)).toBe(26);
    expect(smartGroupGoal(27, 20)).toBe(20);
    expect(smartGroupGoal(41, 20)).toBe(20);
    expect(smartGroupGoal(14, 10)).toBe(14);
    expect(smartGroupGoal(15, 10)).toBe(10);
  });
  it("旧组 0/20，最新剩余 21 个，恢复成 0/21", () => {
    const fresh = words(1, 21);
    const r = reconcileReviewGroup({ pool: words(1, 20), done: 0, curId: "w1" }, fresh, ids(fresh), 20);
    expect(r.total).toBe(21);
    expect(ids(r.pool)).toEqual(ids(fresh));
    expect(r.curId).toBe("w1");
  });
  it("已经背了 5 个时只补进零头，反复恢复也不会多加一整组", () => {
    const completed = words(1, 5).map((it) => ({ ...it, graduated: true, stage: 4 }));
    const fresh = words(6, 21);
    const saved = { pool: [...completed, ...words(6, 20)], done: 5, curId: "w6" };
    const r = reconcileReviewGroup(saved, fresh, ids(fresh), 20);
    expect(r.total).toBe(21);
    expect(r.pool.filter((it) => it.graduated)).toEqual(completed);
    expect(r.pool.filter((it) => !it.graduated)).toHaveLength(16);
    const restoredAgain = reconcileReviewGroup({ ...saved, pool: r.pool }, fresh, ids(fresh), 20);
    expect(restoredAgain.total).toBe(21);
    expect(ids(restoredAgain.pool)).toEqual(ids(r.pool));
  });
  it("旧池里有 6 个不再待复习的词时，移除它们并补齐当前全部 21 个", () => {
    const fresh = [...words(1, 14), ...words(21, 27)];
    const r = reconcileReviewGroup({ pool: words(1, 20), done: 0, curId: "w20" }, fresh, ids(fresh), 20);
    expect(r.total).toBe(21);
    expect(new Set(ids(r.pool))).toEqual(new Set(ids(fresh)));
    expect(new Set(ids(r.pool)).size).toBe(r.pool.length);
    expect(r.curId).toBeNull();
  });
  it("复习总量仍很大时继续原组，保留答错词的学习进度和当前词", () => {
    const completed = words(201, 205).map((it) => ({ ...it, graduated: true }));
    const pending = words(50, 64).map((it) => it.wordId === "w55" ? { ...it, stage: 2, lapsed: true, active: true, dueAt: 30, practiceRated: true } : it);
    const r = reconcileReviewGroup({ pool: [...completed, ...pending], done: 5, curId: "w55" }, words(1, 20), ids(words(1, 100)), 20);
    expect(r.total).toBe(20);
    expect(ids(r.pool)).toEqual(ids([...completed, ...pending]));
    expect(r.pool.find((it) => it.wordId === "w55")).toMatchObject({ stage: 2, lapsed: true, active: true, dueAt: 30, practiceRated: true });
    expect(r.curId).toBe("w55");
  });
  it("更新词条数据时保留当前题内进度，不把答错词重置", () => {
    const old = word(1, { stage: 2, lapsed: true, active: true, dueAt: 9, difficulty: 8.8 });
    const fresh = word(1, { difficulty: 9.6 });
    const r = reconcileReviewGroup({ pool: [old], done: 0, curId: "w1" }, [fresh], ["w1"], 20);
    expect(r.pool[0]).toMatchObject({ difficulty: 9.6, stage: 2, lapsed: true, active: true, dueAt: 9 });
  });
  it("尾数合并使用整组阈值，接近完成时也不会留下独立的 1–6 个词", () => {
    const completed = words(1, 19).map((it) => ({ ...it, graduated: true }));
    const fresh = words(20, 26);
    const r = reconcileReviewGroup({ pool: [...completed, word(20)], done: 19, curId: "w20" }, fresh, ids(fresh), 20);
    expect(r.total).toBe(26);
    expect(r.pool.filter((it) => !it.graduated)).toHaveLength(7);
  });
  it("不把服务器已经移出待复习名单的词复活", () => {
    const r = reconcileReviewGroup({ pool: words(1, 20), done: 0, curId: "w1" }, [], [], 20);
    expect(r).toEqual({ pool: [], total: 0, curId: null });
  });
  it("自由巩固模式禁用尾数合并，已背 5 个续背时始终保持 20 个一组", () => {
    const completed = words(1, 5).map((it) => ({ ...it, graduated: true }));
    const pending = words(6, 20);
    const fresh = words(6, 25);
    const r = reconcileReviewGroup({ pool: [...completed, ...pending], done: 5, curId: "w6" }, fresh, ids(fresh), 20, false);
    expect(r.total).toBe(20);
    expect(r.pool.filter((it) => !it.graduated)).toHaveLength(15);
  });
});
