"use client";
import Link from "next/link";
import Logo from "./Logo";
import TermsNotice from "./TermsNotice";
import RunPill from "./RunPill";
import WordSearch from "./WordSearch";
import { IconBooks, IconSettings, IconStudy } from "./Icons";
import { useUser } from "./UserContext";

const NAV = [
  { key: "study", label: "学习", href: "/home", Icon: IconStudy },
  { key: "books", label: "词库", href: "/wordbooks", Icon: IconBooks },
  { key: "settings", label: "设置", href: "/settings", Icon: IconSettings },
] as const;

export type NavKey = (typeof NAV)[number]["key"];

/** 主框架：桌面顶部导航 / 手机底部 Tab（需求 4.1），顶栏右侧有单词搜索（需求 3.9）与番茄钟按钮（需求 3.8）；tabbar=false 的子页面（详情、学习）不显示底部 Tab */
export default function AppShell({ nav, tabbar = true, hideHeader = true, children }: { nav: NavKey; tabbar?: boolean; hideHeader?: boolean; children: React.ReactNode }) {
  const user = useUser();
  const email = user?.email;
  const links = NAV.map(({ key, label, href, Icon }) => (
    <Link key={key} href={href} className={key === nav ? "active" : undefined} aria-label={label} title={label}><Icon /><span>{label}</span></Link>
  ));
  return (
    <>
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
