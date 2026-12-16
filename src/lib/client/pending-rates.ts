"use client";
import { api, ClientApiError } from "./api";
import { reconcileRateMirror, queueRate } from "./offline";

/**
 * localStorage 保留兼容镜像；IndexedDB 保存可供后台同步的答题队列。
 * 按用户分开存：同一设备换账号后，不把上一个账号的打分补交到新账号。
 */
const pendingKey = (userId: string) => `aiword.pendingRates.${userId}`;
export function readPendingRates(userId: string): unknown[] { try { return JSON.parse(localStorage.getItem(pendingKey(userId)) || "[]"); } catch { return []; } }
export function writePendingRates(userId: string, list: unknown[]) { try { localStorage.setItem(pendingKey(userId), JSON.stringify(list)); } catch { /* ignore */ } }

/** 登录过期、限流、超时也必须保留，不能当永久错误丢掉离线答题。 */
export function isRetriableRateError(e: unknown): boolean {
  const st = e instanceof ClientApiError ? e.status : 0;
  return st === 401 || st === 403 || st === 408 || st === 429 || !(st >= 400 && st < 500);
}
export function stashPendingRate(userId: string, body: unknown) { writePendingRates(userId, [...readPendingRates(userId), body]); void queueRate(userId, body).catch(() => {}); }

/** 认识与「记错了」共用题目标识，但结果不同：只摘掉实际成功发送的那一条。 */
export function removePendingRate(userId: string, body: unknown) {
  const pending = readPendingRates(userId);
  const serialized = JSON.stringify(body);
  const index = pending.findIndex((x) => JSON.stringify(x) === serialized);
  if (index >= 0) { pending.splice(index, 1); writePendingRates(userId, pending); }
}

/** 恢复后按存入顺序逐条补交（审计 F180 / F037）：4xx 丢掉；网络 / 5xx 停下，剩下的留到下次 */
export async function flushPendingRates(userId: string): Promise<void> {
  await reconcileRateMirror(userId).catch(() => {});
  try { localStorage.removeItem("aiword.pendingRates"); } catch { /* ignore */ } // 旧版不分用户的 key，无法归属，直接清掉
  for (const item of readPendingRates(userId)) {
    try { await api("/api/study/rate", { method: "POST", json: item }); }
    catch (e) { if (isRetriableRateError(e)) break; }
    // 逐条从暂存里摘掉：整体覆盖会把补交期间新写入的打分一起丢掉
    removePendingRate(userId, item);
  }
}
