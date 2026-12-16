"use client";
import { useEffect } from "react";
import { useUser } from "./UserContext";
import { activateOffline, offlineHref, prepareOffline, refreshOfflinePlan, syncOfflineRates, markShellReady, maintainOfflineResources, markOfflineNetwork, isOfflineNetwork } from "@/lib/client/offline";
import { offlineControls } from "@/lib/client/offline-controls";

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
        window.dispatchEvent(new Event("voca-offline-synced"));
        await refreshOfflinePlan();
        await maintainOfflineResources();
        void prepareOffline();
      } catch { /* Keep pending answers; connectivity is determined by the actual network request. */ }
      finally { updating = false; }
    };
    void activateOffline(user).then(refresh).catch(() => {});
    const visible = () => { if (document.visibilityState === "visible") void refresh(); };
    const message = (e: MessageEvent) => { if (e.data?.type === "voca-synced") void refresh(); if (e.data?.type === "voca-shell-ready") void markShellReady(); };
    const worker = async () => {
      const registration = await navigator.serviceWorker?.getRegistration();
      const controls = await offlineControls();
      registration?.active?.postMessage({ type: "voca-offline-controls" });
      if (active && navigator.onLine && controls.enabled && !controls.paused) registration?.active?.postMessage({ type: "voca-prepare-shell" });
    };
    void navigator.serviceWorker?.ready.then(worker);
    const controlsChanged = () => { void worker(); void refresh(); };
    const disconnected = () => { markOfflineNetwork(true); };
    const navigate = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey || (navigator.onLine && !isOfflineNetwork())) return;
      const a = (e.target as Element)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a || a.target || a.download || a.origin !== location.origin || !/^\/(home|study|word|wordbooks|settings|run)(\/|$)/.test(a.pathname)) return;
      e.preventDefault(); e.stopPropagation(); location.href = offlineHref(a.pathname + a.search);
    };
    window.addEventListener("online", refresh);
    window.addEventListener("offline", disconnected);
    window.addEventListener("focus", visible);
    window.addEventListener("voca-offline-refresh", refresh);
    window.addEventListener("voca-offline-controls", controlsChanged);
    document.addEventListener("visibilitychange", visible);
    document.addEventListener("click", navigate, true);
    navigator.serviceWorker?.addEventListener("message", message);
    navigator.serviceWorker?.addEventListener("controllerchange", worker);
    const interval = setInterval(visible, 120000);
    return () => { active = false; clearInterval(interval); window.removeEventListener("online", refresh); window.removeEventListener("offline", disconnected); window.removeEventListener("focus", visible); window.removeEventListener("voca-offline-refresh", refresh); window.removeEventListener("voca-offline-controls", controlsChanged); document.removeEventListener("visibilitychange", visible); document.removeEventListener("click", navigate, true); navigator.serviceWorker?.removeEventListener("message", message); navigator.serviceWorker?.removeEventListener("controllerchange", worker); };
  }, [user]);
  return null;
}
