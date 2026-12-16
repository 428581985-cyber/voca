"use client";
import { useEffect } from "react";
import { useUser } from "./UserContext";
import { activateOffline, isOfflinePage, offlineHref, prepareOffline, refreshOfflinePlan, syncOfflineRates, markShellReady } from "@/lib/client/offline";

export default function OfflineManager() {
  const user = useUser();
  useEffect(() => {
    if (!user || !("indexedDB" in window)) return;
    let active = true;
    let updating = false;
    const refresh = async () => {
      if (!active || updating || !navigator.onLine) return;
      updating = true;
      try {
        await syncOfflineRates();
        await refreshOfflinePlan();
        void prepareOffline();
      } catch { /* Retained locally; retry on focus / reconnect. */ }
      finally { updating = false; }
    };
    void activateOffline(user).then(refresh).catch(() => {});
    const visible = () => { if (document.visibilityState === "visible") void refresh(); };
    const message = (e: MessageEvent) => { if (e.data?.type === "voca-synced") void refresh(); if (e.data?.type === "voca-shell-ready") void markShellReady(); };
    void navigator.serviceWorker?.ready.then((registration) => { if (active && navigator.onLine) registration.active?.postMessage({ type: "voca-prepare-shell" }); });
    const navigate = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey || (navigator.onLine && !isOfflinePage())) return;
      const a = (e.target as Element)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a || a.target || a.download || a.origin !== location.origin || !/^\/(home|study|word|wordbooks|settings|run)(\/|$)/.test(a.pathname)) return;
      e.preventDefault(); e.stopPropagation(); location.href = offlineHref(a.pathname + a.search);
    };
    window.addEventListener("online", refresh);
    window.addEventListener("focus", visible);
    window.addEventListener("voca-offline-refresh", refresh);
    document.addEventListener("visibilitychange", visible);
    document.addEventListener("click", navigate, true);
    navigator.serviceWorker?.addEventListener("message", message);
    const interval = setInterval(visible, 120000);
    return () => { active = false; clearInterval(interval); window.removeEventListener("online", refresh); window.removeEventListener("focus", visible); window.removeEventListener("voca-offline-refresh", refresh); document.removeEventListener("visibilitychange", visible); document.removeEventListener("click", navigate, true); navigator.serviceWorker?.removeEventListener("message", message); };
  }, [user]);
  return null;
}
