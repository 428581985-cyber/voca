"use client";
import { dbGet, dbPut } from "./offline-store";

export type OfflineControls = { enabled: boolean; paused: boolean };
const key = "voca.offline.controls";
const controllers = new Set<AbortController>();
export class DownloadStopped extends Error { constructor() { super("离线下载已停止"); } }
export async function offlineControls(): Promise<OfflineControls> {
  try { const raw = localStorage.getItem(key); if (raw) return JSON.parse(raw) as OfflineControls; } catch { /* IndexedDB fallback */ }
  return await dbGet<OfflineControls>("download-controls") || { enabled: true, paused: false };
}
export async function canDownload() { const c = await offlineControls(); return c.enabled && !c.paused && navigator.onLine; }
function abortDownloads() { for (const c of controllers) c.abort(new DownloadStopped()); }
if (typeof window !== "undefined") window.addEventListener("storage", (e) => { if (e.key === key) { abortDownloads(); window.dispatchEvent(new Event("voca-offline-controls")); } });
export async function resourceWrite<T>(work: () => Promise<T>): Promise<T> {
  const run = async () => { if (!await canDownload()) throw new DownloadStopped(); return work(); };
  return navigator.locks ? navigator.locks.request("voca-offline-resource-write", run) : run();
}
export async function setOfflineControls(patch: Partial<OfflineControls>) {
  const next = { ...await offlineControls(), ...patch };
  // Stop this tab immediately, and notify other tabs before waiting for an existing write to finish.
  abortDownloads();
  localStorage.setItem(key, JSON.stringify(next));
  const save = () => dbPut("download-controls", next);
  if (navigator.locks) await navigator.locks.request("voca-offline-resource-write", save); else await save();
  navigator.serviceWorker?.controller?.postMessage({ type: "voca-offline-controls" });
  window.dispatchEvent(new Event("voca-offline-controls"));
  window.dispatchEvent(new Event("voca-offline-status"));
  return next;
}
export async function initOfflineControls(legacyPaused?: boolean) {
  if (!await dbGet("download-controls")) await setOfflineControls({ paused: legacyPaused || false });
}
export async function download<T>(url: string, consume: (r: Response) => Promise<T>, timeout = 45000): Promise<T> {
  if (!await canDownload()) throw new DownloadStopped();
  const controller = new AbortController(); controllers.add(controller);
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const r = await fetch(url, { credentials: "same-origin", cache: "no-store", headers: { "X-Voca-Offline-Download": "1" }, signal: controller.signal });
    if (!r.ok) throw new Error(`下载暂未完成（${r.status}），联网后自动重试`);
    const data = await consume(r);
    if (!await canDownload()) throw new DownloadStopped();
    return data;
  } finally { clearTimeout(timer); controllers.delete(controller); }
}
