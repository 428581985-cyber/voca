"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import Logo from "./Logo";
import TermsNotice from "./TermsNotice";
import RunPill from "./RunPill";
import WordSearch from "./WordSearch";
import { IconBooks, IconSettings, IconStudy } from "./Icons";
import { useUser } from "./UserContext";
import { prefetchMyWords } from "@/lib/client/prefetch";

const NAV = [
  { key: "study", label: "学习", href: "/home", Icon: IconStudy },
  { key: "books", label: "词库", href: "/wordbooks", Icon: IconBooks },
  { key: "settings", label: "设置", href: "/settings", Icon: IconSettings },
] as const;

export type NavKey = (typeof NAV)[number]["key"];

/** 主框架：桌面顶部导航 / 手机底部 Tab（需求 4.1），顶栏右侧有单词搜索（需求 3.9）与番茄钟按钮（需求 3.8）；tabbar=false 的子页面（详情、学习）不显示底部 Tab */
export default function AppShell({ nav, tabbar = true, hideHeader = true, children }: { nav: NavKey; tabbar?: boolean; hideHeader?: boolean; children: React.ReactNode }) {
  const user = useUser();
  const pathname = usePathname();
  const [navLoading, setNavLoading] = useState(false);

  useEffect(() => {
    setNavLoading(false);
  }, [pathname]);

  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as HTMLElement | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a || a.target === "_blank" || a.hasAttribute("download")) return;
      const href = a.getAttribute("href") ?? "";
      if (!href.startsWith("/") || href === pathname) return;
      setNavLoading(true);
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, [pathname]);

  const links = NAV.map(({ key, label, href, Icon }) => (
    <Link
      key={key}
      href={href}
      prefetch={true}
      className={key === nav ? "active" : undefined}
      aria-label={label}
      title={label}
      onMouseEnter={key === "books" ? () => { void prefetchMyWords().catch(() => {}); } : undefined}
    >
      <Icon /><span>{label}</span>
    </Link>
  ));
  return (
    <>
      {navLoading && <div className="top-nav-progress" aria-hidden />}
      {!hideHeader && (
        <header className="app-header">
          <div className="inner">
            <Link className="brand" href="/home"><Logo size={26} />Voca</Link>
            <nav className="app-nav">{links}</nav>
            <div className="header-right">
              <WordSearch mode="app" ai={user?.settings.aiProvider} />
            </div>
          </div>
        </header>
      )}
      {hideHeader && (
        <div className="floating-corner-tools">
          <span />
          <div className="floating-corner-right">
            <WordSearch mode="app" ai={user?.settings.aiProvider} />
          </div>
        </div>
      )}
      <TermsNotice />
      <div className={tabbar ? "has-tabbar" : undefined}>{children}</div>
      <RunPill />
      {tabbar && <nav className={"tabbar" + (hideHeader ? " always-show" : "")}>{links}</nav>}
    </>
  );
}
