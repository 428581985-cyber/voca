/* Only the public offline shell is cached as HTML. Private HTML / APIs are never shared. */
const VERSION = "aiword-v4";
const SHELL = "voca-shell-v1";
const AUDIO = "voca-audio-v1";
const STATIC = /\/_next\/static\//;
const downloads = new Set();
async function downloadAllowed() {
  const d = await db();
  const read = (key) => new Promise((resolve, reject) => { const r = d.transaction("kv").objectStore("kv").get(key); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
  const controls = await read("download-controls");
  if (controls) return controls.enabled && !controls.paused;
  const account = await read("account"); const state = account ? await read(`status:${account.id}`) : null;
  return !state?.paused;
}
async function putResource(cache, key, response) {
  const work = async () => { if (await downloadAllowed()) await cache.put(key, response); };
  if (self.navigator.locks) await self.navigator.locks.request("voca-offline-resource-write", work); else await work();
}
async function fetchDownload(input, init) {
  if (!await downloadAllowed()) throw new Error("Downloads paused");
  const controller = new AbortController(); downloads.add(controller);
  try {
    const r = await fetch(input, { ...init, signal: controller.signal });
    // Buffer background responses so cancellation covers the entire download, including its body.
    const blob = await r.blob();
    if (!await downloadAllowed()) throw new Error("Downloads paused");
    const headers = new Headers(r.headers); headers.delete("Content-Encoding"); headers.delete("Transfer-Encoding"); headers.set("Content-Length", String(blob.size));
    return new Response(blob, { status: r.status, headers });
  } finally { downloads.delete(controller); }
}
function audioKey(url) { const u = new URL(url); if (u.pathname === "/api/tts" && u.searchParams.get("kind") === "word" && !u.searchParams.get("t")?.includes(" ")) u.searchParams.set("voice", "female"); return u.href; }
async function prepareShell() {
  const r = await fetchDownload("/offline", { cache: "reload" });
  if (!r.ok || !r.headers.get("Content-Type")?.includes("text/html")) throw new Error("Offline shell unavailable");
  const html = await r.clone().text();
  const assets = [...new Set([...html.matchAll(/(?:src|href)="([^" ]*\/_next\/static\/[^" ]+)"/g)].map((m) => m[1].replaceAll("&amp;", "&")))];
  const c = await caches.open(VERSION);
  await Promise.all(assets.map(async (url) => { if (await c.match(url)) return; const res = await fetchDownload(url); if (!res.ok) throw new Error("Offline asset unavailable"); await putResource(c, url, res); }));
  await putResource(await caches.open(SHELL), "/offline", r);
}
// Activate even while paused: the old worker must stop caching as soon as the controls change.
self.addEventListener("install", (e) => { e.waitUntil(self.skipWaiting()); });
self.addEventListener("activate", (e) => { e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => /^aiword-v/.test(k) && k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const u = new URL(req.url);
  if (u.origin !== location.origin) return;
  if (STATIC.test(u.pathname)) {
    e.respondWith(caches.open(VERSION).then(async (c) => (await c.match(req)) || fetch(req).then((r) => { if (r.ok) e.waitUntil(putResource(c, req, r.clone())); return r; })));
  } else if (u.pathname === "/api/tts" || u.pathname.startsWith("/api/audio/")) {
    if (req.headers.has("X-Voca-Offline-Download")) { e.respondWith(fetchDownload(req)); return; }
    e.respondWith(caches.open(AUDIO).then(async (c) => (await c.match(audioKey(req.url))) || fetch(req).then((r) => { if (r.ok && r.headers.get("Content-Type")?.startsWith("audio/")) e.waitUntil(putResource(c, audioKey(req.url), r.clone())); return r; })));
  } else if (req.mode === "navigate") {
    if (u.pathname === "/offline") {
      e.respondWith(caches.open(SHELL).then(async (c) => (await c.match("/offline")) || fetch(req)));
    } else if (/^\/(home|study|word|wordbooks|settings|run)(\/|$)/.test(u.pathname)) {
      e.respondWith(fetch(req).then((r) => { if (r.status >= 500) throw new Error("Server unavailable"); return r; }).catch(async () => {
        u.searchParams.set("route", u.pathname); u.pathname = "/offline";
        if (await (await caches.open(SHELL)).match("/offline")) return Response.redirect(u.href, 302);
        return new Response("请先联网打开 Voca，完成离线资料准备。", { status: 503, headers: { "Content-Type": "text/plain;charset=utf-8" } });
      }));
    }
  }
});

// Schema must match src/lib/client/offline-store.ts.
let database;
function db() { return database ??= new Promise((resolve, reject) => { const r = indexedDB.open("voca-offline-v1", 1); r.onupgradeneeded = () => { for (const s of ["kv", "words", "outbox", "acks"]) if (!r.result.objectStoreNames.contains(s)) r.result.createObjectStore(s); }; r.onsuccess = () => resolve(r.result); r.onerror = () => { database = null; reject(r.error); }; }); }
async function rows(store) { const d = await db(); return new Promise((resolve, reject) => { const r = d.transaction(store).objectStore(store).getAll(); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); }); }
async function acknowledge(row) { const d = await db(); return new Promise((resolve, reject) => { const t = d.transaction(["outbox", "acks"], "readwrite"); t.objectStore("acks").put({ key: row.key, userId: row.userId }, row.key); t.objectStore("outbox").delete(row.key); t.oncomplete = resolve; t.onerror = () => reject(t.error); }); }
async function syncRates() {
  const work = async () => {
    const r = await fetch("/api/me", { credentials: "same-origin", cache: "no-store" });
    if (!r.ok) throw new Error("Sign in again to sync; answers retained");
    const user = await r.json();
    const pending = (await rows("outbox")).filter((row) => row.userId === user.id).sort((a, b) => a.created - b.created);
    for (const row of pending) {
      const response = await fetch("/api/study/rate", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...row.body, offlineBaseReps: row.baseReps }) });
      if (!response.ok) throw new Error("Sync deferred; answers retained");
      await acknowledge(row);
    }
    for (const client of await self.clients.matchAll({ type: "window" })) client.postMessage({ type: "voca-synced" });
  };
  if (self.navigator.locks) await self.navigator.locks.request("voca-rate-sync", work); else await work();
}
self.addEventListener("sync", (e) => { if (e.tag === "voca-rates") e.waitUntil(syncRates()); });
self.addEventListener("message", (e) => {
  if (e.data?.type === "voca-offline-controls") e.waitUntil(downloadAllowed().then((allowed) => { if (!allowed) for (const controller of downloads) controller.abort(); }));
  if (e.data?.type === "voca-prepare-shell") e.waitUntil(prepareShell().then(async () => { if (await downloadAllowed()) e.source?.postMessage({ type: "voca-shell-ready" }); }).catch(() => {}));
});
