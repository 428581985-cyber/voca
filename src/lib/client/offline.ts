"use client";
import type { ShellUser } from "@/components/UserContext";
import type { WordDetail, QueueItem } from "@/lib/study";
import { wordView } from "@/lib/word-view";
import { NEW_PROGRESS, applyRating, rateLabels, type ProgressState, type SchedulerOptions, type RateResult } from "@/lib/scheduler";
import { practiceDifficulty, correctPracticeDifficulty, INITIAL_DIFFICULTY } from "@/lib/study-practice";
import { smartGroupGoal } from "@/lib/study-group";
import { playbackText } from "@/lib/tts/text";
import { dbAll, dbBatch, dbCommit, dbDelete, dbGet, dbPut } from "./offline-store";
import { canDownload, download, DownloadStopped, initOfflineControls, offlineControls, resourceWrite, setOfflineControls } from "./offline-controls";

type Basic = { id: string; spelling: string; display: string | null; phonetic: string | null; translation: string | null; exchange: string | null };
type Target = Partial<QueueItem> & { wordId: string; spelling: string; bookId: string | null; scope: string; kind: "new" | "review"; progress?: ProgressState };
type Plan = { today: string; bookId: string | null; scope: string; settings: ShellUser["settings"]; targets: Target[]; nextNewIds?: string[]; scheduler: SchedulerOptions; excluded: Array<{ wordId: string; scope: string; status: string }> };
type Full = { detail: WordDetail; saved: number; audioReady?: string };
type Rate = { wordId: string; result: RateResult; clientTs?: string; date?: string; wordbookId?: string; practice?: boolean; lapsed?: boolean; practiceRated?: boolean; offlineBaseReps?: number; preview?: boolean };
export type Outbox = { key: string; userId: string; body: Rate; created: number; baseReps: number };
export type OfflineStatus = { phase: string; basic: number; basicTotal: number; full: number; fullTotal: number; audio: number; audioTotal: number; pending: number; lastSync?: number; error?: string; paused?: boolean; enabled?: boolean; persistent?: boolean; shell?: boolean; connected?: boolean; syncing?: boolean; syncedAt?: number };
export const AUDIO_CACHE = "voca-audio-v1";
const initialStatus: OfflineStatus = { phase: "等待准备", basic: 0, basicTotal: 0, full: 0, fullTotal: 0, audio: 0, audioTotal: 0, pending: 0 };
let account: ShellUser | null = null;
let preparing: Promise<void> | null = null;
let refreshing = false;
let revision = 0;
let offlineNetwork = false;
let syncing = false;
const fetching = new Map<string, Promise<Full>>();
let enqueueChain: Promise<unknown> = Promise.resolve();
let lastEnqueued = 0;
let fullActive = 0;
const fullWaiters: Array<() => void> = [];
async function fullSlot<T>(work: () => Promise<T>): Promise<T> {
  if (fullActive >= 2) await new Promise<void>((resolve) => fullWaiters.push(resolve));
  fullActive++;
  try { return await work(); } finally { fullActive--; fullWaiters.shift()?.(); }
}
const day = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
const pk = (id: string) => `plan:${id}`;
const fullKey = (id: string, spelling: string, book: string | null) => `full:${id}:${book || ""}:${spelling.toLowerCase()}`;
const progressKey = (id: string, scope: string, word: string) => `progress:${id}:${scope}:${word}`;
export function isOfflinePage() { return typeof location !== "undefined" && location.pathname === "/offline"; }
export function offlineHref(path: string) { const u = new URL(path, location.origin); u.searchParams.set("route", u.pathname); return `/offline?${u.searchParams}`; }
export function navigateStudy(path: string, replace: (url: string) => void) { if (!navigator.onLine || offlineNetwork) location.replace(offlineHref(path)); else replace(path); }
export function isOfflineNetwork() { return offlineNetwork; }
export function offlineOwner() { return account?.id; }
export async function savedOfflineUser() { return dbGet<ShellUser>("account"); }
export async function activateOffline(user: ShellUser) {
  account = { ...user, settings: { ...user.settings, extToken: "" } };
  await initOfflineControls((await dbGet<OfflineStatus>(`status:${user.id}`))?.paused);
  await dbPut("account", account);
  await dbPut(`user:${user.id}`, account);
}
export async function offlineStatus(): Promise<OfflineStatus> {
  if (!account) return { ...initialStatus, connected: navigator.onLine && !offlineNetwork };
  const s = await dbGet<OfflineStatus>(`status:${account.id}`) || initialStatus;
  const pending = (await dbAll<Outbox>("outbox")).filter((r) => r.userId === account!.id).length;
  const controls = await offlineControls();
  return { ...s, ...controls, pending, connected: navigator.onLine && !offlineNetwork, syncing, syncedAt: await dbGet<number>(`synced:${account.id}`), phase: !controls.enabled ? "离线功能已关闭" : controls.paused ? "下载已暂停" : s.phase };
}
async function status(patch: Partial<OfflineStatus>) {
  if (!account) return;
  await dbPut(`status:${account.id}`, { ...await offlineStatus(), ...patch });
  window.dispatchEvent(new Event("voca-offline-status"));
}
async function json<T>(url: string): Promise<T> {
  let r: Response;
  try { r = await fetch(url, { credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(45000) }); }
  catch (e) { markOfflineNetwork(true); throw e; }
  markOfflineNetwork(false);
  if (!r.ok) throw new Error(r.status === 401 ? "登录已过期，答题已保留，请联网登录后同步" : `下载暂未完成（${r.status}），稍后会继续`);
  return r.json();
}
function audioUrl(text: string, sentence = false) {
  const s = account!.settings;
  return `/api/tts?t=${encodeURIComponent(sentence ? playbackText(text) : text.trim())}&accent=${s.accent}&voice=${s.voice}&kind=${sentence ? "sentence" : "word"}`;
}
const voice = () => `${account!.settings.accent}_${account!.settings.voice}`;
async function saveAudio(url: string) {
  if (!await canDownload()) throw new DownloadStopped();
  const c = await caches.open(AUDIO_CACHE);
  const key = audioCacheKey(url);
  if (await c.match(key)) return;
  const blob = await download(url, async (r) => {
    if (!(r.headers.get("Content-Type") || "").startsWith("audio/")) throw new Error("部分发音暂时下载失败，联网后会继续补齐");
    return r.blob();
  }, 30000);
  if (blob.size < 100) throw new Error("发音文件不完整，稍后会重试");
  await resourceWrite(() => c.put(key, new Response(blob, { headers: { "Content-Type": blob.type || "audio/mpeg", "Content-Length": String(blob.size) } })));
}
function audioCacheKey(url: string) {
  const u = new URL(url, location.origin);
  if (u.pathname === "/api/tts" && u.searchParams.get("kind") === "word" && !u.searchParams.get("t")?.includes(" ")) u.searchParams.set("voice", "female");
  return u.href;
}
async function spaceCheck() {
  const e = await navigator.storage?.estimate();
  if (e?.quota && e.quota - (e.usage || 0) < 32 * 1024 * 1024) throw new Error("可用空间不足，下载已暂停。已下载资料和未同步答题会保留");
}
async function ensureFull(target: Target, force = false): Promise<Full> {
  const user = account!;
  const k = fullKey(user.id, target.spelling, target.bookId);
  const prior = fetching.get(k);
  if (prior) return prior;
  const task = fullSlot(async () => {
    if (!await canDownload()) throw new DownloadStopped();
    if (account?.id !== user.id) throw new Error("账号已切换，停止旧账号下载");
    let entry = await dbGet<Full>(k);
    // Refresh daily and after explicit collection / generation changes.
    if (force || !entry || Date.now() - entry.saved > 86400000) {
      const detail = await download<WordDetail>(`/api/words/${encodeURIComponent(target.spelling)}?date=${day()}${target.bookId ? `&book=${encodeURIComponent(target.bookId)}` : ""}`, (r) => r.json());
      if (account?.id !== user.id) throw new Error("账号已切换，停止旧账号下载");
      entry = { detail, saved: Date.now() };
      await resourceWrite(() => dbPut(k, entry));
    }
    const audio = await caches.open(AUDIO_CACHE);
    const clips = [audioUrl(target.spelling), ...entry.detail.view.examples.filter((e) => e.en).map((e) => audioUrl(e.en, true))];
    const present = await Promise.all(clips.map((url) => audio.match(audioCacheKey(url))));
    if (entry.audioReady !== voice() || present.some((r) => !r)) {
      await spaceCheck();
      await saveAudio(audioUrl(target.spelling));
      for (const ex of entry.detail.view.examples) if (ex.en) await saveAudio(audioUrl(ex.en, true));
      entry.audioReady = voice();
      await resourceWrite(() => dbPut(k, entry));
    }
    return entry;
  }).finally(() => fetching.delete(k));
  fetching.set(k, task);
  return task;
}
async function dictionary() {
  const sync = await dbGet<{ since: string; until?: string; cursor?: string }>("dictionary-sync") || { since: new Date(0).toISOString() };
  let next = sync.cursor;
  let until = sync.until;
  do {
    if (!await canDownload()) throw new DownloadStopped();
    const page = await download<{ words: Basic[]; total: number; until: string; next: string | null }>(`/api/offline/dictionary?since=${encodeURIComponent(sync.since)}${until ? `&until=${encodeURIComponent(until)}` : ""}${next ? `&cursor=${encodeURIComponent(next)}` : ""}`, (r) => r.json());
    until = page.until;
    await resourceWrite(() => dbBatch(page.words.map((w) => [w.spelling, w]), "words"));
    next = page.next || undefined;
    await dbPut("dictionary-sync", next ? { since: sync.since, until, cursor: next } : { since: until });
    const words = await dbAll<Basic>("words");
    await status({ phase: "准备全站基础释义", basic: words.length, basicTotal: page.total });
  } while (next);
}
export async function refreshOfflinePlan() {
  if (!account || !navigator.onLine || refreshing || !(await offlineControls()).enabled) return;
  refreshing = true;
  try {
    const userId = account.id;
    const previous = await dbGet<Plan>(pk(userId));
    const keep = previous?.nextNewIds || (previous?.targets || []).filter((t) => t.kind === "new").map((t) => t.wordId).slice(0, 100);
    const plan = await json<Plan>(`/api/offline/plan?date=${day()}&keep=${encodeURIComponent(keep.join(","))}`);
    if (account?.id !== userId) return;
    await dbPut(pk(userId), plan);
    account = { ...account, settings: { ...plan.settings, extToken: "" }, currentWordbookId: plan.bookId };
    await dbPut("account", account);
    await dbPut(`user:${userId}`, account);
    revision++;
    await status({ lastSync: Date.now(), error: undefined });
  } finally { refreshing = false; }
}
export async function prepareOffline() {
  if (!account || !await canDownload()) return;
  if (preparing) return preparing;
  const userId = account.id;
  preparing = (async () => {
    if (!await canDownload()) return;
    await status({ phase: "更新学习包", error: undefined });
    await refreshOfflinePlan();
    const prepareTargets = async (): Promise<void> => {
      const startedRevision = revision;
      const plan = await dbGet<Plan>(pk(userId));
      if (!plan) return;
      const pins = await dbGet<Target[]>(`pins:${userId}`) || [];
      const unique = new Map<string, Target>();
      // Recently collected words and the exact visible queue take priority.
      for (const t of [...pins, ...plan.targets]) unique.set(fullKey(userId, t.spelling, t.bookId), t);
      const targets = [...unique.values()];
      let done = 0;
      await status({ phase: "准备完整学习包与发音", full: 0, fullTotal: targets.length });
      for (const t of targets) {
        if (!await canDownload() || account?.id !== userId) throw new DownloadStopped();
        if (startedRevision !== revision) return prepareTargets();
        try { await ensureFull(t); done++; }
        catch (e) { if (e instanceof DownloadStopped || !await canDownload()) throw new DownloadStopped(); await status({ error: (e as Error).message }); }
        await status({ full: done });
      }
    };
    await prepareTargets();
    if (!await canDownload()) return;
    await tidyOfflineResources();
    await dictionary();
    const words = await dbAll<Basic>("words");
    const stampKey = `base-audio:${account!.settings.accent}`;
    const stamp = await dbGet<{ count: number; at: number }>(stampKey);
    if (stamp?.count === words.length && Date.now() - stamp.at < 6 * 3600000) {
      const s = await offlineStatus();
      await status({ audio: words.length, audioTotal: words.length, phase: s.full < s.fullTotal ? "完整学习包仍有缺项，联网时继续补齐" : "离线资料已准备" });
      return;
    }
    const cachedKeys = await (await caches.open(AUDIO_CACHE)).keys();
    const cached = new Set(cachedKeys.map((r) => r.url));
    const cachedCount = words.filter((w) => cached.has(audioCacheKey(audioUrl(w.spelling)))).length;
    await status({ phase: "准备全站单词发音", audioTotal: words.length, audio: cachedCount });
    let done = 0;
    let seenRevision = revision;
    let failures = 0;
    // A small pool avoids flooding TTS / the phone. Each successful clip is a resumable checkpoint.
    for (let i = 0; i < words.length; i += 3) {
      if (!await canDownload() || account?.id !== userId) throw new DownloadStopped();
      if (revision !== seenRevision) { await prepareTargets(); seenRevision = revision; }
      if (i % 90 === 0) await spaceCheck();
      const results = await Promise.allSettled(words.slice(i, i + 3).map((w) => saveAudio(audioUrl(w.spelling))));
      done += results.filter((r) => r.status === "fulfilled").length;
      failures += results.filter((r) => r.status === "rejected").length;
      if (i % 30 === 0 || i + 3 >= words.length) await status({ audio: Math.max(cachedCount, done) });
      if (failures > 30 && done < 10) throw new Error("发音服务暂不可用，已暂停重试，请稍后继续准备");
    }
    const s = await offlineStatus();
    if (!failures) await dbPut(stampKey, { count: words.length, at: Date.now() });
    await status({ phase: failures || s.full < s.fullTotal ? "离线资料仍有缺项，联网时继续补齐" : "离线资料已准备", ...(failures ? { error: `${failures} 个发音稍后重试` } : {}) });
  })().catch(async (e) => { if (!await canDownload() || e instanceof DownloadStopped) return; await status({ phase: "稍后继续准备", error: (e as Error).message }); }).finally(() => { preparing = null; });
  return preparing;
}
async function pruneFull() {
  if (!account) return;
  const plan = await dbGet<Plan>(pk(account.id));
  const pins = await dbGet<Target[]>(`pins:${account.id}`) || [];
  const keep = new Set([...(plan?.targets || []), ...pins].map((t) => fullKey(account!.id, t.spelling, t.bookId)));
  const db = await import("./offline-store").then((m) => m.offlineDb());
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction("kv", "readwrite"); const r = tx.objectStore("kv").openCursor();
    r.onsuccess = () => { const c = r.result; if (!c) return; const k = String(c.key); if (k.startsWith(`full:${account!.id}:`) && !keep.has(k) && Date.now() - (c.value as Full).saved > 7 * 86400000) c.delete(); c.continue(); };
    tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error);
  });
}
export async function changeOfflineControls(patch: { enabled?: boolean; paused?: boolean }) {
  const next = await setOfflineControls(patch);
  await status({ paused: !next.enabled || next.paused, error: undefined, phase: next.enabled ? next.paused ? "下载已暂停" : "继续准备" : "离线功能已关闭" });
  if (next.enabled && !next.paused) {
    if (preparing) void preparing.finally(() => { void prepareOffline(); });
    else void prepareOffline();
  }
}
export async function persistOfflineStorage() { const persistent = await navigator.storage?.persist?.() || false; await status({ persistent }); return persistent; }
let usageReading: Promise<number> | null = null;
let usageSnapshot = { at: 0, bytes: 0 };
const resourceSizes = new Map<string, number>();
/** Measure only offline payloads, not Chromium's HTTP/code caches or pending answers. */
export async function offlineResourceBytes(force = false): Promise<number> {
  if (force) { if (usageReading) await usageReading; usageSnapshot.at = 0; }
  if (Date.now() - usageSnapshot.at < 20000) return usageSnapshot.bytes;
  if (usageReading) return usageReading;
  usageReading = (async () => {
    const [words, records] = await Promise.all([dbAll<Basic>("words"), dbAll<Full>()]);
    let bytes = new Blob([JSON.stringify(words), JSON.stringify(records.filter((r) => r?.detail))]).size;
    const cache = await caches.open(AUDIO_CACHE);
    for (const key of await cache.keys()) {
      const known = resourceSizes.get(key.url); if (known != null) { bytes += known; continue; }
      const r = await cache.match(key); if (!r) continue;
      const length = Number(r.headers.get("Content-Length"));
      const size = length > 0 ? length : (await r.blob()).size;
      resourceSizes.set(key.url, size); bytes += size;
    }
    usageSnapshot = { at: Date.now(), bytes };
    return bytes;
  })().finally(() => { usageReading = null; });
  return usageReading;
}
export async function maintainOfflineResources() {
  if (!(await offlineControls()).enabled || !account) return;
  if (Date.now() - (await dbGet<number>("offline-maintained") || 0) < 86400000) return;
  await persistOfflineStorage().catch(() => false);
  await tidyOfflineResources();
  await dbPut("offline-maintained", Date.now());
}
export async function markShellReady() { await status({ shell: true }); }
/** Full texts have a seven-day grace period; remove only unreferenced sentence audio. */
export async function tidyOfflineResources() {
  await pruneFull();
  const all = await dbAll<Full & { settings?: ShellUser["settings"] }>();
  const keep = new Set<string>();
  for (const entry of all) {
    if (!entry.detail?.view) continue;
    const [accent, voice] = (entry.audioReady || `${account!.settings.accent}_${account!.settings.voice}`).split("_");
    for (const ex of entry.detail.view.examples) keep.add(new URL(`/api/tts?t=${encodeURIComponent(playbackText(ex.en))}&accent=${accent}&voice=${voice}&kind=sentence`, location.origin).href);
  }
  const cache = await caches.open(AUDIO_CACHE);
  let removed = 0;
  for (const r of await cache.keys()) {
    const u = new URL(r.url);
    if (u.pathname !== "/api/tts") continue;
    const sentence = u.searchParams.get("kind") === "sentence";
    if (sentence && !keep.has(u.href)) { if (await cache.delete(r)) removed++; }
    else if (!sentence && audioCacheKey(r.url) !== r.url && await cache.match(audioCacheKey(r.url))) { if (await cache.delete(r)) removed++; }
  }
  await status({});
  return removed;
}
async function pin(targets: Target[]) {
  if (!account || !(await offlineControls()).enabled) return;
  if ((await offlineControls()).paused) targets = targets.map((t) => ({ wordId: t.wordId, spelling: t.spelling, bookId: t.bookId, scope: t.scope, kind: t.kind, progress: t.progress }));
  const old = await dbGet<Target[]>(`pins:${account.id}`) || [];
  const unique = new Map<string, Target>();
  for (const t of [...targets, ...old]) { const k = fullKey(account.id, t.spelling, t.bookId); if (!unique.has(k)) unique.set(k, t); }
  await dbPut(`pins:${account.id}`, [...unique.values()].slice(0, 200));
  revision++;
  if (await canDownload()) for (const t of targets.slice(0, 30)) void ensureFull(t).catch(() => {});
}
export async function rememberResponse(path: string, data: unknown, method: string, body?: unknown) {
  if (!account) return;
  const u = new URL(path, location.origin);
  const d = data as Record<string, unknown>;
  const controls = await offlineControls();
  if (method === "GET" && u.pathname === "/api/study/today" && Array.isArray(d?.items)) {
    const plan = await dbGet<Plan>(pk(account.id));
    await pin((d.items as QueueItem[]).map((w) => ({ ...w, bookId: (d.bookId as string) || null, scope: plan?.scope || "" })));
  }
  if (method === "GET" && /^\/api\/words\/[^/]+$/.test(u.pathname) && d?.view && controls.enabled && !controls.paused) {
    const detail = data as WordDetail;
    const bookId = u.searchParams.get("book") || account.currentWordbookId;
    const k = fullKey(account.id, detail.spelling, bookId);
    const old = await dbGet<Full>(k);
    const sameExamples = old && JSON.stringify(old.detail.view.examples.map((e) => e.en).sort()) === JSON.stringify(detail.view.examples.map((e) => e.en).sort());
    await resourceWrite(() => dbPut(k, { detail, saved: Date.now(), ...(sameExamples ? { audioReady: old.audioReady } : {}) }));
    await pin([{ wordId: detail.id, spelling: detail.spelling, bookId, scope: detail.ownProgress ? bookId || "" : "", kind: detail.progress.status === "new" ? "new" : "review", progress: detail.progress }]);
  }
  if (method === "GET" && u.pathname === "/api/study/session") await dbPut(`sessions:${account.id}`, data);
  if (method !== "GET" && u.pathname !== "/api/study/rate" && u.pathname !== "/api/study/session" && /^\/api\/(my-words|wordbooks|settings|words\/)/.test(u.pathname)) {
    const spelling = (d?.spelling || (body as { spelling?: string })?.spelling) as string | undefined;
    if (spelling && d?.wordId) await pin([{ wordId: d.wordId as string, spelling, bookId: d.bookId as string || account.currentWordbookId, scope: "", kind: "new" }]);
    window.dispatchEvent(new Event("voca-offline-refresh"));
  }
  if (u.pathname === "/api/auth/logout" && method === "POST") { account = null; await dbDelete("account"); }
}
async function progressOf(t: Target) {
  const local = await dbGet<{ progress: ProgressState; at: number }>(progressKey(account!.id, t.scope, t.wordId));
  // Server plan is refreshed only after outbox reconciliation; local events remain authoritative until then.
  return local?.progress || t.progress || (await dbGet<Full>(fullKey(account!.id, t.spelling, t.bookId)))?.detail.progress || { ...NEW_PROGRESS };
}
export async function offlineResponse(path: string): Promise<unknown | undefined> {
  if (!account || !(await offlineControls()).enabled) return undefined;
  const u = new URL(path, location.origin);
  const plan = await dbGet<Plan>(pk(account.id));
  if (u.pathname === "/api/me") return account;
  if (u.pathname === "/api/study/session") return await dbGet(`sessions:${account.id}`) || { sessions: {}, clearedAt: {}, carry: null };
  if ((u.pathname === "/api/study/today" || u.pathname === "/api/study/extra") && plan) {
    const today = u.searchParams.get("date") || day(); const mode = u.pathname === "/api/study/extra" ? "learn" : u.searchParams.get("mode") || "all";
    const candidates = [...await dbGet<Target[]>(`pins:${account.id}`) || [], ...plan.targets].filter((t) => t.scope === plan.scope && (t.scope !== "" || !t.bookId || t.bookId === plan.bookId || plan.settings.activeBookIds.includes(t.bookId) || t.kind === "review") && !(plan.excluded || []).some((w) => w.wordId === t.wordId && w.scope === t.scope && (w.status === "mastered" || w.status === "removed" || plan.today === today)));
    const byId = new Map(candidates.map((t) => [t.wordId, t]));
    const items: QueueItem[] = [];
    const completedIds = new Set((plan.excluded || []).filter((w) => w.status === "mastered" || w.status === "removed" || plan.today === today).map((w) => w.wordId));
    for (const t of byId.values()) {
      const p = await progressOf(t);
      if (p.status === "mastered" || p.status === "removed" || p.lastReview === today) { completedIds.add(t.wordId); continue; }
      const kind = p.status === "new" ? "new" : "review";
      if (kind === "review" && (!p.dueDate || p.dueDate > today)) continue;
      const full = await dbGet<Full>(fullKey(account.id, t.spelling, t.bookId));
      const basic = await dbGet<Basic>(t.spelling, "words");
      const v = full?.detail.view || (basic ? wordView(basic, null, null) : t.preview);
      if (!v) continue;
      items.push({ ...t, display: t.display || full?.detail.display || basic?.display || null, wordId: t.wordId, spelling: t.spelling, kind, reps: p.reps, progress: p, preview: v, phonetic: v.phonetic, examples: v.examples.map((e) => e.en) });
    }
    const reviews = items.filter((t) => t.kind === "review").sort((a, b) => (a.progress?.dueDate || "").localeCompare(b.progress?.dueDate || "")).slice(0, plan.settings.reviewLimit);
    const news = items.filter((t) => t.kind === "new");
    // Full views supply distractors too, preserving the four-round learning flow.
    for (const item of items) {
      if (item.choices?.length === 4 || !item.preview?.core) continue;
      const used = new Set([item.preview.core]);
      const others = items.filter((w) => { const zh = w.preview?.core; if (!zh || used.has(zh)) return false; used.add(zh); return true; }).slice(0, 3);
      if (others.length === 3) {
        const choices = [item, ...others].map((w) => ({ word: w.display || w.spelling, pos: w.preview?.meanings[0]?.pos || "", zh: w.preview!.core!, correct: w.wordId === item.wordId }));
        const at = item.spelling.length % 4;
        item.choices = [...choices.slice(at), ...choices.slice(0, at)];
      }
    }
    const group = smartGroupGoal(mode === "review" ? reviews.length : mode === "learn" ? news.length : items.length, mode === "review" ? plan.settings.reviewGroupSize : plan.settings.learnGroupSize);
    return { items: (mode === "review" ? reviews : mode === "learn" ? news : [...reviews, ...news]).slice(0, mode === "review" ? group : group + 20), reviewIds: reviews.map((w) => w.wordId), completedIds: [...completedIds], groupGoal: group, stats: { newCount: news.length, reviewCount: reviews.length, newRemaining: news.length }, settings: plan.settings, hasBook: !!plan.bookId, bookId: plan.bookId };
  }
  if (u.pathname === "/api/search") {
    const q = (u.searchParams.get("q") || "").toLowerCase().trim();
    if (!q) return { hits: [], fuzzy: false };
    const words = await dbAll<Basic>("words");
    const matches = words.filter((w) => w.spelling.startsWith(q) || w.translation?.includes(q)).sort((a, b) => Number(b.spelling === q) - Number(a.spelling === q)).slice(0, 10);
    return { hits: matches.map((w) => ({ spelling: w.spelling, display: w.display, pos: "", def: wordView(w, null, null).core })), fuzzy: false };
  }
  const spelling = u.pathname === "/api/peek" ? u.searchParams.get("w")?.toLowerCase() : /^\/api\/words\/[^/]+$/.test(u.pathname) ? decodeURIComponent(u.pathname.split("/").at(-1)!).toLowerCase() : null;
  if (spelling) {
    const bookId = u.searchParams.get("book") || account.currentWordbookId;
    const full = await dbGet<Full>(fullKey(account.id, spelling, bookId));
    const b = await dbGet<Basic>(spelling, "words");
    if (!full && !b) return undefined;
    const v = full?.detail.view || wordView(b!, null, null);
    const wordId = full?.detail.id || b!.id;
    const scope = full?.detail.ownProgress ? bookId || "" : "";
    const local = await dbGet<{ progress: ProgressState }>(progressKey(account.id, scope, wordId));
    const p = local?.progress || full?.detail.progress || NEW_PROGRESS;
    if (u.pathname === "/api/peek") return { spelling, display: b?.display || full?.detail.display, phonetic: v.phonetic, status: p.status === "removed" ? "none" : p.status, core: v.core, meanings: v.meanings.map((m) => ({ pos: m.pos, defs: m.senses.map((s) => s.zh) })) };
    return { ...(full?.detail || { id: wordId, spelling, display: b?.display, freq: {}, categories: [], note: null, history: [], ownProgress: !!scope, bookId, bookName: "离线资料", bookIsCurrent: true, aiAvailable: [], view: v }), progress: p, status: p.status === "removed" ? "none" : p.status, labels: rateLabels(p, plan?.scheduler || {}, day()) };
  }
  return undefined;
}
export function markOfflineNetwork(value: boolean) { if (offlineNetwork === value) return; offlineNetwork = value; window.dispatchEvent(new Event("voca-offline-status")); }
export function rateKey(userId: string, body: unknown) { return `${userId}:${JSON.stringify(body)}`; }
export function queueRate(userId: string, input: unknown): Promise<Outbox> {
  const job = enqueueChain.catch(() => {}).then(() => queueRateInner(userId, input));
  enqueueChain = job;
  return job;
}
async function queueRateInner(userId: string, input: unknown): Promise<Outbox> {
  const body = input as Rate;
  const key = rateKey(userId, input);
  const old = await dbGet<Outbox>(key, "outbox");
  if (old) return old;
  if (await dbGet(key, "acks")) return { key, body, userId, created: 0, baseReps: 0 };
  const plan = await dbGet<Plan>(pk(userId));
  const scope = body.wordbookId && body.wordbookId !== plan?.bookId ? (plan?.targets.find((t) => t.wordId === body.wordId && t.bookId === body.wordbookId)?.scope || "") : plan?.scope || "";
  const pins = await dbGet<Target[]>(`pins:${userId}`) || [];
  const t = [...plan?.targets || [], ...pins].find((t) => t.wordId === body.wordId && t.scope === scope);
  const k = progressKey(userId, scope, body.wordId);
  const p = (await dbGet<{ progress: ProgressState }>(k))?.progress || t?.progress || (t ? (await dbGet<Full>(fullKey(userId, t.spelling, t.bookId)))?.detail.progress : undefined) || NEW_PROGRESS;
  const created = Math.max(Date.now(), lastEnqueued + 1); lastEnqueued = created;
  const row: Outbox = { key, body, userId, created, baseReps: p.reps };
  const updates: [string, unknown][] = [];
  if (!body.preview) {
    let next = p;
    if (body.practice) {
      const practiceKey = `practice:${userId}:${body.clientTs}`;
      const prior = await dbGet<{ passed: boolean; delta: number }>(practiceKey);
      if (!prior || (prior.passed && body.result === "fuzzy")) {
        const before = p.difficulty ?? INITIAL_DIFFICULTY;
        const difficulty = prior ? correctPracticeDifficulty(before, prior.delta) : practiceDifficulty(before, body.result === "know");
        next = { ...p, difficulty };
        updates.push([practiceKey, { passed: body.result === "know", delta: (prior?.delta || 0) + difficulty - before }]);
      }
    } else { next = applyRating(p, body.result, body.date || day(), { ...plan?.scheduler, lapsed: body.lapsed }).progress; if (body.practiceRated) next.difficulty = p.difficulty; }
    updates.push([k, { progress: next, at: row.created }]);
  }
  // The answer and its local progress become durable together, including on abrupt closure.
  await dbCommit({ outbox: [[key, row]], kv: updates });
  await registerRateSync();
  window.dispatchEvent(new Event("voca-offline-status"));
  return row;
}
export async function ackRate(row: Outbox) {
  // ACK is retained until the legacy localStorage mirror has been reconciled.
  await dbPut(row.key, { userId: row.userId, key: row.key }, "acks");
  await dbDelete(row.key, "outbox");
  if (!(await dbAll<Outbox>("outbox")).some((r) => r.userId === row.userId)) await dbPut(`synced:${row.userId}`, Date.now());
  window.dispatchEvent(new Event("voca-offline-status"));
}
export async function registerRateSync() {
  if (!("serviceWorker" in navigator)) return;
  const registration = await navigator.serviceWorker.getRegistration();
  if (!registration) return;
  const sync = (registration as ServiceWorkerRegistration & { sync?: { register(tag: string): Promise<void> } }).sync;
  await sync?.register("voca-rates").catch(() => {});
}
export async function reconcileRateMirror(userId: string) {
  const k = `aiword.pendingRates.${userId}`;
  const pending: unknown[] = JSON.parse(localStorage.getItem(k) || "[]");
  const retained: unknown[] = [];
  for (const body of pending) {
    const key = rateKey(userId, body);
    if (!await dbGet(key, "acks")) { retained.push(body); await queueRate(userId, body); }
  }
  localStorage.setItem(k, JSON.stringify(retained));
}
export async function syncOfflineRates() {
  if (!account || !navigator.onLine) return;
  const owner = account.id;
  const started = Date.now();
  const work = async () => {
    syncing = true; window.dispatchEvent(new Event("voca-offline-status"));
    try {
    const me = await json<{ id: string }>("/api/me");
    if (me.id !== owner) return;
    markOfflineNetwork(false);
    await reconcileRateMirror(owner);
    const rows = (await dbAll<Outbox>("outbox")).filter((r) => r.userId === owner).sort((a, b) => a.created - b.created);
    for (const row of rows) {
      const r = await fetch("/api/study/rate", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...row.body, offlineBaseReps: row.baseReps }), signal: AbortSignal.timeout(20000) });
      if (!r.ok) break; // Retain even permanent failures for visible recovery; never silently erase answers.
      await ackRate(row);
    }
    await reconcileRateMirror(owner);
    if (!(await dbAll<Outbox>("outbox")).some((r) => r.userId === owner)) {
      await refreshOfflinePlan();
      // Drop optimistic overlays only after the cloud has accepted every event.
      const db = await import("./offline-store").then((m) => m.offlineDb());
      await new Promise<void>((resolve, reject) => { const tx = db.transaction("kv", "readwrite"); const r = tx.objectStore("kv").openCursor(); r.onsuccess = () => { const c = r.result; if (!c) return; if (String(c.key).startsWith(`progress:${owner}:`) && (c.value as { at: number }).at < started) c.delete(); c.continue(); }; tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error); });
      await status({ lastSync: Date.now() });
      await dbPut(`synced:${owner}`, Date.now());
    }
    } catch (e) { if (e instanceof TypeError || e instanceof DOMException) markOfflineNetwork(true); throw e; }
    finally { syncing = false; window.dispatchEvent(new Event("voca-offline-status")); }
  };
  if (navigator.locks) await navigator.locks.request("voca-rate-sync", work); else await work();
}
