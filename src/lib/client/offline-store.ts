"use client";
// Schema is also used by public/sw.js. Keep the name/version/stores in sync.
export const OFFLINE_DB = "voca-offline-v1";
let opening: Promise<IDBDatabase> | undefined;
export function offlineDb(): Promise<IDBDatabase> {
  return opening ??= new Promise((resolve, reject) => {
    const r = indexedDB.open(OFFLINE_DB, 1);
    r.onupgradeneeded = () => { for (const s of ["kv", "words", "outbox", "acks"]) if (!r.result.objectStoreNames.contains(s)) r.result.createObjectStore(s); };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => { opening = undefined; reject(r.error); };
  });
}
export async function dbGet<T>(key: string, store = "kv"): Promise<T | undefined> {
  const db = await offlineDb();
  return new Promise((resolve, reject) => { const r = db.transaction(store).objectStore(store).get(key); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
}
export async function dbPut(key: string, value: unknown, store = "kv"): Promise<void> { return dbBatch([[key, value]], store); }
export async function dbCommit(groups: Record<string, [string, unknown][]>): Promise<void> {
  const db = await offlineDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(Object.keys(groups), "readwrite");
    for (const [s, items] of Object.entries(groups)) for (const [k, v] of items) t.objectStore(s).put(v, k);
    t.oncomplete = () => resolve(); t.onerror = () => reject(t.error); t.onabort = () => reject(t.error);
  });
}
export async function dbBatch(items: [string, unknown][], store = "kv"): Promise<void> {
  const db = await offlineDb();
  return new Promise((resolve, reject) => { const t = db.transaction(store, "readwrite"); for (const [k, v] of items) t.objectStore(store).put(v, k); t.oncomplete = () => resolve(); t.onerror = () => reject(t.error); t.onabort = () => reject(t.error); });
}
export async function dbDelete(key: string, store = "kv"): Promise<void> {
  const db = await offlineDb();
  return new Promise((resolve, reject) => { const t = db.transaction(store, "readwrite"); t.objectStore(store).delete(key); t.oncomplete = () => resolve(); t.onerror = () => reject(t.error); });
}
export async function dbAll<T>(store = "kv"): Promise<T[]> {
  const db = await offlineDb();
  return new Promise((resolve, reject) => { const r = db.transaction(store).objectStore(store).getAll(); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
}
