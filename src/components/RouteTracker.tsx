"use client";
import { useEffect } from "react";
import { usePathname } from "next/navigation";

/**
 * 全局来源路径追踪器（挂在 (app)/layout.tsx）：
 * 覆盖所有页面（含不包 AppShell 的 /study、/study/done、以及二级 /wordbooks/[id]），
 * 确保从任意页面进入查词后，点击「返回」100% 精准回到最初来源页。
 */
export default function RouteTracker() {
  const pathname = usePathname();

  useEffect(() => {
    if (!pathname || pathname.startsWith("/word/")) return;
    try {
      const full = pathname + (typeof window !== "undefined" ? window.location.search : "");
      sessionStorage.setItem("voca_word_from", full);
    } catch { /* ignore */ }
  }, [pathname]);

  return null;
}
