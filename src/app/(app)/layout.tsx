import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/auth";
import { getSettings } from "@/lib/settings";
import { getCurrentWordbookId } from "@/lib/study";
import { getConfig } from "@/lib/config";
import { UserProvider } from "@/components/UserContext";
import OfflineManager from "@/components/OfflineManager";
import RouteTracker from "@/components/RouteTracker";
import { WordOverlayProvider } from "@/components/WordOverlay";

/**
 * 登录后的主框架：服务端校验会话，未登录跳登录页。
 * 站内查词由 WordOverlayProvider 纯客户端栈式浮层接管，底层页面永不卸载、0ms 逐层/一键返回。
 */
export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const user = await getCurrentUser();
  if (!user) {
    // 会话过期但 Cookie 还在时是走到这里的，带上原路径，登录后能回到深链接（审计 NU09）
    const path = (await headers()).get("x-pathname");
    redirect(path && path.startsWith("/") ? `/login?next=${encodeURIComponent(path)}` : "/login");
  }
  // 设置来自会话那次查询（getSettings 走请求级缓存，不再查库），当前词库与条款版本各一次轻查询；
  // 有了它们客户端就不用再打 /api/me（性能优化 P1-1）
  const [settings, version] = await Promise.all([
    getSettings(user.id), getConfig("legal.version"),
  ]);
  const currentWordbookId = settings.activeBookIds?.[0] ?? await getCurrentWordbookId(user.id);
  return (
    <UserProvider user={{ id: user.id, email: user.email, settings, currentWordbookId, termsOutdated: user.termsVersion !== version }}>
      <WordOverlayProvider>
        <RouteTracker />
        <OfflineManager />
        {children}
      </WordOverlayProvider>
    </UserProvider>
  );
}
