"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import AppShell from "@/components/AppShell";
import SyncBadge from "@/components/SyncBadge";
import { api, localToday } from "@/lib/client/api";
import { prefetchStudyQueue } from "@/lib/client/prefetch";
import { useMe } from "@/lib/client/useMe";
import { getSwr, setSwr } from "@/lib/client/swr-store";
import "./home.css";

export type Today = {
  today: string; hasBook: boolean;
  stats: { leechCount?: number; newCount: number; reviewCount: number; doneToday: number; reviewDeferred: number; newRemaining: number };
  totals: { learned: number; mastered: number };
};
type Book = { id: string; name: string; wordCount: number; learned: number; isCurrent: boolean; ownProgress: boolean };

export default function HomeClient({ initial }: { initial?: Today; initialBook?: Book | null }) {
  const { me } = useMe();
  const [data, setData] = useState<Today | null>(() => getSwr<Today>("home:today", me?.id) ?? initial ?? null);
  useEffect(() => {
    // 配合 0ms 路由缓存：进入首页立刻展示缓存数字，同时后台静默拉最新 Learn/Review 计数
    let active = true;
    const refresh = () => { void api<Today>(`/api/study/today?date=${localToday()}&statsOnly=1`)
      .then((t) => {
        if (!active) return;
        setData(t);
        setSwr("home:today", t, me?.id);
        prefetchStudyQueue(t.stats.newCount > 0 ? "learn" : "all", t.stats.newCount <= 0);
        prefetchStudyQueue("review", false, t.stats.reviewCount <= 0);
      })
      .catch(() => {}); };
    refresh();
    window.addEventListener("voca-offline-synced", refresh);
    return () => { active = false; window.removeEventListener("voca-offline-synced", refresh); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [me?.id]);
  const [dateLine, setDateLine] = useState("");
  useEffect(() => {
    const d = new Date();
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    setDateLine(`${months[d.getMonth()]} ${d.getDate()} · 星期${"日一二三四五六"[d.getDay()]}`);
  }, []);

  const learnHref = data === null || data.stats.newCount > 0 ? "/study?mode=learn" : "/study?extra=1";

  return (
    <AppShell nav="study" hideHeader>
      <main className="bubei-home">
        <div className="bubei-top-note">
          <SyncBadge home />
        </div>

        {data?.hasBook === false ? (
          <div className="bubei-hero">
            <div className="bubei-hero-date">{dateLine || "\u00a0"}</div>
            <p className="bubei-hero-sub">选一本词库，开始今天的背词</p>
            <Link className="btn btn-primary btn-lg mt-24" href="/wordbooks">去选择词库</Link>
          </div>
        ) : (
          <>
            <div className="bubei-hero">
              <div className="bubei-hero-date">{dateLine || "\u00a0"}</div>
            </div>

            <div className="bubei-bottom">
              <div className="bubei-cards">
                <Link
                  href={learnHref}
                  prefetch={true}
                  className="bubei-action-card"
                  onMouseEnter={() => prefetchStudyQueue((data?.stats.newCount ?? 0) > 0 ? "learn" : "all", (data?.stats.newCount ?? 0) <= 0)}
                  onPointerDown={() => prefetchStudyQueue((data?.stats.newCount ?? 0) > 0 ? "learn" : "all", (data?.stats.newCount ?? 0) <= 0)}
                >
                  <span className="bubei-card-label">Learn</span>
                  <span className="bubei-card-num">{data?.stats.newCount ?? "—"}</span>
                </Link>
                <Link
                  href={data === null || data.stats.reviewCount > 0 ? "/study?mode=review" : "/study?mode=review&free=1"}
                  prefetch={true}
                  className="bubei-action-card"
                  onMouseEnter={() => prefetchStudyQueue("review", false, data !== null && data.stats.reviewCount <= 0)}
                  onPointerDown={() => prefetchStudyQueue("review", false, data !== null && data.stats.reviewCount <= 0)}
                >
                  <span className="bubei-card-label">Review</span>
                  <span className="bubei-card-num">
                    {data === null ? "—" : data.stats.reviewCount > 0 ? data.stats.reviewCount : "额外复习"}
                  </span>
                </Link>
              </div>
              {(data?.stats.leechCount ?? 0) >= 5 && (
                <Link href="/study?mode=leech" className="home-leech-pill" onMouseEnter={() => prefetchStudyQueue("leech")} onPointerDown={() => prefetchStudyQueue("leech")}>专攻顽固词 · {data?.stats.leechCount}</Link>
              )}
              {(data?.stats.reviewCount ?? 0) >= 200 && (
                <p style={{ margin: "10px 0 0", textAlign: "center", fontSize: 12, color: "rgba(240,163,94,.78)" }}>
                  待复习较多，建议先清复习再学新词
                </p>
              )}
            </div>
          </>
        )}
      </main>
    </AppShell>
  );
}
