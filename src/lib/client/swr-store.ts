"use client";

type Entry = { ts: number; data: unknown };
const memory = new Map<string, Entry>();
const inflight = new Map<string, Promise<unknown>>();
const prefix = "voca_swr:";
const scope = (key: string, userId?: string) => userId ? `${userId}::${key}` : key;

export function getSwr<T>(key: string, userId?: string): T | null {
  const id = scope(key, userId);
  const hit = memory.get(id);
  if (hit) return hit.data as T;
  try {
    const raw = sessionStorage.getItem(prefix + id);
    if (raw) {
      const entry: Entry = JSON.parse(raw);
      if (Number.isFinite(entry.ts) && "data" in entry) {
        memory.set(id, entry);
        return entry.data as T;
      }
    }
  } catch { /* Storage may be disabled or corrupt. */ }
  return null;
}

export function setSwr<T>(key: string, data: T, userId?: string): void {
  const id = scope(key, userId);
  const entry = { ts: Date.now(), data };
  inflight.delete(id);
  memory.set(id, entry);
  try {
    sessionStorage.setItem(prefix + id, JSON.stringify(entry));
  } catch {
    try { sessionStorage.removeItem(prefix + id); } catch { /* Memory only. */ }
  }
}

function removeMatching(matches: (id: string) => boolean) {
  for (const id of memory.keys()) if (matches(id)) memory.delete(id);
  for (const id of inflight.keys()) if (matches(id)) inflight.delete(id);
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i);
      if (key?.startsWith(prefix) && matches(key.slice(prefix.length))) sessionStorage.removeItem(key);
    }
  } catch { /* Memory only. */ }
}

export function invalidateSwr(prefixOrKey: string, userId?: string): void {
  const start = scope(prefixOrKey, userId);
  removeMatching((id) => id.startsWith(start));
}

export function clearSwrForOtherUser(userId?: string): void {
  removeMatching((id) => userId ? !id.startsWith(scope("", userId)) : id.includes("::"));
}

export function fetchSwr<T>(
  key: string,
  fetcher: () => Promise<T>,
  opts?: { userId?: string; ttlMs?: number; force?: boolean },
): Promise<T> {
  const userId = opts?.userId;
  const id = scope(key, userId);
  const hit = memory.get(id);
  if (!opts?.force && hit && Date.now() - hit.ts < (opts?.ttlMs ?? 30_000)) {
    return Promise.resolve(hit.data as T);
  }
  const pending = inflight.get(id);
  if (pending) return pending as Promise<T>;
  const request = Promise.resolve().then(fetcher).then((data) => {
    // 失效或切换账号后，旧请求不能回填缓存。
    if (inflight.get(id) === request) setSwr(key, data, userId);
    return data;
  }).finally(() => {
    if (inflight.get(id) === request) inflight.delete(id);
  });
  inflight.set(id, request);
  return request;
}
