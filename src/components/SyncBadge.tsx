"use client";
import { useEffect, useState } from "react";
import { offlineStatus, type OfflineStatus } from "@/lib/client/offline";

export default function SyncBadge({ home = false }: { home?: boolean }) {
  const [state, setState] = useState<OfflineStatus | null>(null);
  useEffect(() => {
    let live = true;
    const update = () => { void offlineStatus().then((s) => { if (live) setState(s); }).catch(() => {}); };
    update();
    for (const e of ["online", "offline", "voca-offline-status"]) window.addEventListener(e, update);
    return () => { live = false; for (const e of ["online", "offline", "voca-offline-status"]) window.removeEventListener(e, update); };
  }, []);
  if (!state || (home && state.connected)) return null;
  const offline = !state.connected;
  const saved = !offline && !state.pending && !!state.syncedAt;
  const text = offline ? "未联网" : state.pending ? state.syncing ? "同步中…" : "待同步" : saved ? "已同步" : state.syncing ? "同步中…" : "已联网";
  return <span className={`sync-badge${offline ? " offline" : saved ? " saved" : ""}`} role="status" aria-live="polite"><span aria-hidden="true" />{text}</span>;
}
