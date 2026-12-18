import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import "./globals.css";
import { ToastProvider } from "@/components/Toast";
import NavTracker from "@/components/NavTracker";
import Analytics from "@/components/Analytics";
import { siteUrl } from "@/lib/site";
import { analyticsConfig } from "@/lib/analytics";

// Vendor the font so production builds and offline startup never depend on Google Fonts.
const inter = localFont({ src: "./fonts/InterVariable.woff2", weight: "100 900", style: "normal", variable: "--font-inter", display: "swap" });

const DESCRIPTION = "功能完整、免费开源的背单词网站：FSRS 间隔重复、21 本内置词库、AI 填充的词条资料、真人级发音，跑步模式熄屏也能循环听今天的词。数据完善、操作易用、无广告、不卖数据；仅中文界面，面向海外英语学习者。";

export const metadata: Metadata = {
  metadataBase: new URL(siteUrl()),
  title: { default: "Voca", template: "%s · Voca" },
  description: DESCRIPTION,
  // 分享到微信 / Telegram / X 时的预览卡片；图片是 public/og.png（1200×630），登录后的页面沿用同一张
  openGraph: { type: "website", siteName: "Voca", title: "Voca", description: DESCRIPTION, locale: "zh_CN", images: [{ url: "/og.png", width: 1200, height: 630, alt: "Voca" }] },
  twitter: { card: "summary_large_image", title: "Voca", description: DESCRIPTION, images: ["/og.png"] },
  manifest: "/manifest.webmanifest?v=2",
  appleWebApp: { capable: true, title: "Voca", statusBarStyle: "black-translucent" },
  // 图标：src/app/icon.svg 与 favicon.ico 由 Next 自动加上；这里补 iOS 主屏图标
  icons: { icon: "/icons/icon.svg?v=2", apple: "/apple-touch-icon.png?v=2" },
};
export const viewport: Viewport = { width: "device-width", initialScale: 1, viewportFit: "cover", themeColor: "#0e0e14" };

/** 主题在首屏渲染前应用，避免闪烁 */
const themeScript = `(function(){try{var t=localStorage.getItem('aiword.theme');if(t==='light'||t==='dark'){document.documentElement.setAttribute('data-theme',t)}var b=localStorage.getItem('voca.bgTheme');if(b){document.documentElement.setAttribute('data-bg',b)}}catch(e){}})();`;
/** 基础 PWA：注册 Service Worker（仅生产环境） */
const swScript = `if('serviceWorker' in navigator && location.hostname!=='localhost'){window.addEventListener('load',function(){navigator.serviceWorker.register('/sw.js').catch(function(){})})}`;
/**
 * 安装引导（需求 4.1）：Chromium 的 beforeinstallprompt 可能在 React 挂载前就抛出，这里先截下来存到 window，
 * 并压掉浏览器自己的安装小条（由应用内横幅统一引导，见 lib/client/install.ts）；装完记一笔，横幅与设置入口不再出现
 */
const installScript = `window.addEventListener('beforeinstallprompt',function(e){e.preventDefault();window.__aiwordInstall=e;window.dispatchEvent(new Event('aiword:install'))});window.addEventListener('appinstalled',function(){window.__aiwordInstall=null;try{localStorage.setItem('aiword.installed','1')}catch(e){}window.dispatchEvent(new Event('aiword:install'))});`;

/** 访问统计（需求 4.1）：NEXT_PUBLIC_* 要按字面量引用才会在构建时内联；两项都配了才有配置，没配就不渲染 */
const analytics = analyticsConfig({ script: process.env.NEXT_PUBLIC_UMAMI_SCRIPT, websiteId: process.env.NEXT_PUBLIC_UMAMI_WEBSITE_ID, siteUrl: siteUrl() });

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN" className={inter.variable} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: swScript }} />
        <script dangerouslySetInnerHTML={{ __html: installScript }} />
      </head>
      <body>
        <NavTracker />
        <Analytics config={analytics} />
        <ToastProvider>{children}</ToastProvider>
      </body>
    </html>
  );
}
