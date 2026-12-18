"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import AppShell from "@/components/AppShell";
import SyncBadge from "@/components/SyncBadge";
import { api, localToday } from "@/lib/client/api";
import { prefetchStudyQueue } from "@/lib/client/prefetch";
import "./home.css";

export type Today = {
  today: string; hasBook: boolean;
  stats: { newCount: number; reviewCount: number; doneToday: number; reviewDeferred: number; newRemaining: number };
  totals: { learned: number; mastered: number };
};
type Book = { id: string; name: string; wordCount: number; learned: number; isCurrent: boolean; ownProgress: boolean };

export default function HomeClient({ initial, initialBook }: { initial: Today; initialBook: Book | null }) {
  const [data, setData] = useState<Today>(initial);
  const [book, setBook] = useState<Book | null>(initialBook);
  const [err, setErr] = useState("");
  useEffect(() => {
    // 配合 0ms 路由缓存：进入首页立刻展示缓存数字，同时后台静默拉最新 Learn/Review 计数
    const refresh = () => { void api<Today>(`/api/study/today?date=${localToday()}&statsOnly=1`)
      .then((t) => {
        setData((prev) => ({ ...prev, today: t.today ?? localToday(), hasBook: t.hasBook, stats: t.stats }));
        if (t.hasBook && !book) setBook({ id: "active", name: "", wordCount: 0, learned: 0, isCurrent: true, ownProgress: false });
      })
      .catch(() => {}); };
    refresh();
    window.addEventListener("voca-offline-synced", refresh);
    return () => window.removeEventListener("voca-offline-synced", refresh);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [dateLine, setDateLine] = useState("");
  useEffect(() => {
    const d = new Date();
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    setDateLine(`${months[d.getMonth()]} ${d.getDate()} · 星期${"日一二三四五六"[d.getDay()]}`);
  }, []);

  const learnHref = data.stats.newCount > 0 ? "/study?mode=learn" : "/study?extra=1";

  return (
    <AppShell nav="study" hideHeader>
      <main className="bubei-home">
        <div className="bubei-top-note">
          <SyncBadge home />
          {err && <div className="err-msg">{err}</div>}
        </div>

        {!data.hasBook || !book ? (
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
                  onMouseEnter={() => prefetchStudyQueue(data.stats.newCount > 0 ? "learn" : "all", data.stats.newCount <= 0)}
                  onPointerDown={() => prefetchStudyQueue(data.stats.newCount > 0 ? "learn" : "all", data.stats.newCount <= 0)}
                >
                  <span className="bubei-card-label">Learn</span>
                  <span className="bubei-card-num">{data.stats.newCount}</span>
                </Link>
                <Link
                  href={data.stats.reviewCount > 0 ? "/study?mode=review" : "/study?mode=review&free=1"}
                  prefetch={true}
                  className="bubei-action-card"
                  onMouseEnter={() => prefetchStudyQueue("review", false)}
                  onPointerDown={() => prefetchStudyQueue("review", false)}
                >
                  <span className="bubei-card-label">{data.stats.reviewCount > 0 ? "Review" : "继续复习"}</span>
                  <span className="bubei-card-num" style={data.stats.reviewCount > 0 ? undefined : { fontSize: 15, fontWeight: 500, opacity: 0.62 }}>
                    {data.stats.reviewCount > 0 ? data.stats.reviewCount : "自由巩固"}
                  </span>
                </Link>
              </div>
              {data.stats.reviewCount >= 200 && (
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
