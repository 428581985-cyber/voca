import { cookies } from "next/headers";
import { requireUser } from "@/lib/auth";
import { buildTodayQueue } from "@/lib/study";
import { DATE_COOKIE, resolveToday } from "@/lib/dates";
import HomeClient from "./home-client";

/**
 * 极简首页服务端取数：只跑一次 statsOnly 队列统计，去掉已不展示的 totals / wordbookProgressMany 等 5 个冗余串行查询，
 * 跨国连 Neon 时首屏 TTFB 直接减半以上。
 */
export default async function HomePage() {
  const user = await requireUser();
  const today = resolveToday((await cookies()).get(DATE_COOKIE)?.value);
  const q = await buildTodayQueue(user.id, today, { statsOnly: true });
  return (
    <HomeClient
      initial={{ today, hasBook: q.hasBook, stats: q.stats, totals: { learned: 0, mastered: 0 } }}
      initialBook={q.hasBook && q.bookId ? { id: q.bookId, name: "", wordCount: 0, learned: 0, isCurrent: true, ownProgress: false } : null}
    />
  );
}
