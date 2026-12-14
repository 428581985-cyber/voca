"use client";
import { api, localToday } from "./api";

type CacheEntry<T> = { ts: number; data?: T; inflight?: Promise<T> };

const TTL_MS = 60_000;
const queueCache = new Map<string, CacheEntry<unknown>>();
let myWordsCache: CacheEntry<unknown> | null = null;

export function studyQueueUrl(mode: "all" | "learn" | "review", extra = false): string {
  return extra
    ? `/api/study/extra?date=${localToday()}`
    : `/api/study/today?date=${localToday()}${mode !== "all" ? `&mode=${mode}` : ""}`;
}

/** 鼠标悬停 Learn/Review 时提前预拉学习队列，点进去 0ms 秒开 */
export function prefetchStudyQueue(mode: "all" | "learn" | "review", extra = false): void {
  const url = studyQueueUrl(mode, extra);
  const hit = queueCache.get(url);
  if (hit && Date.now() - hit.ts < TTL_MS && (hit.data || hit.inflight)) return;
  const inflight = api<unknown>(url)
    .then((data) => {
      queueCache.set(url, { ts: Date.now(), data });
      return data;
    })
    .catch((e) => {
      queueCache.delete(url);
      throw e;
    });
  queueCache.set(url, { ts: Date.now(), inflight });
}

/** 学习页挂载时优先消费预拉好的队列（命中则 0ms，正在拉则复用同一请求不重复发） */
export function takeStudyQueue<T>(url: string): Promise<T> {
  const hit = queueCache.get(url);
  if (hit && Date.now() - hit.ts < TTL_MS) {
    queueCache.delete(url);
    if (hit.data !== undefined) return Promise.resolve(hit.data as T);
    if (hit.inflight) return hit.inflight as Promise<T>;
  }
  return api<T>(url);
}

/** 鼠标悬停「词库」Tab 时提前预拉「我的生词」，同时支持 SWR 秒开 */
export function prefetchMyWords<T = unknown>(): Promise<T> {
  if (myWordsCache && Date.now() - myWordsCache.ts < TTL_MS) {
    if (myWordsCache.inflight) return myWordsCache.inflight as Promise<T>;
    if (myWordsCache.data !== undefined) return Promise.resolve(myWordsCache.data as T);
  }
  const inflight = api<T>("/api/my-words")
    .then((data) => {
      myWordsCache = { ts: Date.now(), data };
      return data;
    })
    .catch((e) => {
      if (myWordsCache?.inflight) myWordsCache = myWordsCache.data ? { ts: myWordsCache.ts, data: myWordsCache.data } : null;
      throw e;
    });
  myWordsCache = { ts: Date.now(), data: myWordsCache?.data, inflight };
  return inflight;
}

export function getCachedMyWords<T = unknown>(): T | null {
  return (myWordsCache?.data as T | undefined) ?? null;
}

export function setCachedMyWords<T = unknown>(data: T): void {
  myWordsCache = { ts: Date.now(), data };
}
