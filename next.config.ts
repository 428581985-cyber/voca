import { execSync } from "node:child_process";
import type { NextConfig } from "next";

/**
 * 当前版本：Git 7 位短哈希 + 构建时刻北京时间（如「f467f79 · 12-14 19:55」）。
 * 写进 NEXT_PUBLIC_APP_VERSION，构建时内联进页面与服务端（/api/version 回的就是它）。
 */
function buildVersion(d: Date = new Date()): string {
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const p = Object.fromEntries(fmt.formatToParts(d).map((x) => [x.type, x.value]));
  const ts = `${p.month}-${p.day} ${p.hour}:${p.minute}`;
  let sha = (process.env.GITHUB_SHA || process.env.COMMIT_SHA || process.env.EO_COMMIT_SHA || "").slice(0, 7);
  if (!sha) {
    try { sha = execSync("git rev-parse --short HEAD", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim(); } catch { /* ignore */ }
  }
  return sha ? `${sha} · ${ts}` : ts;
}
const APP_VERSION = (process.env.NEXT_PUBLIC_APP_VERSION ||= buildVersion());

const nextConfig: NextConfig = {
  devIndicators: false,
  experimental: {
    // 恢复 Next.js 客户端动态路由缓存（30 秒）：配合 Link prefetch 与悬停预取，
    // 在 /home、/wordbooks、/settings、/word/xxx 之间切换与返回真正实现 0ms 瞬切，不再每次硬等跨洋 SSR
    staleTimes: { dynamic: 30, static: 180 },
  },
  env: { NEXT_PUBLIC_APP_VERSION: APP_VERSION },
  // 部署用最小产物：.next/standalone（配合 .next/static 与 public 同步到服务器）
  output: "standalone",
  // Edge-TTS 客户端（msedge-tts）走 Node 的 ws 与 axios，打进服务端包后 WebSocket 连不上，保持外部依赖按 Node 方式加载
  serverExternalPackages: ["msedge-tts"],
  // 不对外报框架版本（审计 F127）
  poweredByHeader: false,
  // 末尾斜杠的 308 由中间件自己做：存在的页面才跳到规范地址，不存在的路径直接 404 而不是先重定向一次（见 src/middleware.ts）
  skipTrailingSlashRedirect: true,
  // 基础安全响应头；CSP 涉及 Next 的内联脚本，留待单独评估
  async headers() {
    return [{
      source: "/:path*",
      headers: [
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "X-Frame-Options", value: "DENY" },
        { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), interest-cohort=()" },
      ],
    }];
  },
};

export default nextConfig;
