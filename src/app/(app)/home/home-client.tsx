"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import AppShell from "@/components/AppShell";
import { api, localToday } from "@/lib/client/api";
import { prefetchStudyQueue } from "@/lib/client/prefetch";
import "./home.css";

type Today = {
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
    if (localToday() === initial.today) return;
    Promise.all([api<Today>(`/api/study/today?date=${localToday()}`), api<{ wordbooks: Book[] }>("/api/wordbooks?scope=current")])
      .then(([t, b]) => { setData(t); setBook(b.wordbooks.find((x) => x.isCurrent) ?? null); })
      .catch((e) => setErr((e as Error).message));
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
                  href="/study?mode=review"
                  prefetch={true}
                  className="bubei-action-card"
                  onMouseEnter={() => prefetchStudyQueue("review", false)}
                  onPointerDown={() => prefetchStudyQueue("review", false)}
                >
                  <span className="bubei-card-label">Review</span>
                  <span className="bubei-card-num">{data.stats.reviewCount}</span>
                </Link>
              </div>
            </div>
          </>
        )}
      </main>
    </AppShell>
  );
}
