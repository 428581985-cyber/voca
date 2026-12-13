"use client";
import { useEffect, useState } from "react";

const THEMES = [
  { id: "ocean", name: "静谧深海" },
  { id: "dusk", name: "暮光山岚" },
  { id: "forest", name: "森林晨露" },
  { id: "paper", name: "极简纸感" },
] as const;

type BgId = (typeof THEMES)[number]["id"];
const KEY = "voca.bgTheme";

export default function ThemeBgButton() {
  const [bg, setBg] = useState<BgId>("ocean");

  useEffect(() => {
    try {
      const saved = localStorage.getItem(KEY) as BgId | null;
      const valid = THEMES.some((t) => t.id === saved) ? (saved as BgId) : "ocean";
      setBg(valid);
      document.documentElement.setAttribute("data-bg", valid);
    } catch {
      document.documentElement.setAttribute("data-bg", "ocean");
    }
  }, []);

  const cycle = () => {
    const idx = THEMES.findIndex((t) => t.id === bg);
    const next = THEMES[(idx + 1) % THEMES.length];
    setBg(next.id);
    document.documentElement.setAttribute("data-bg", next.id);
    try { localStorage.setItem(KEY, next.id); } catch { /* ignore */ }
  };

  const current = THEMES.find((t) => t.id === bg) ?? THEMES[0];

  return (
    <button
      type="button"
      className="bg-switch-btn"
      onClick={cycle}
      title={`当前氛围：${current.name}（点击切换）`}
      aria-label={`切换背景氛围，当前：${current.name}`}
    >
      <span className={`bg-dot bg-dot-${bg}`} />
      <span className="bg-label">{current.name}</span>
    </button>
  );
}
