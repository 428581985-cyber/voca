"use client";
import { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { UserProvider, type ShellUser } from "@/components/UserContext";
import OfflineManager from "@/components/OfflineManager";
import AppShell from "@/components/AppShell";
import HomeClient, { type Today } from "@/app/(app)/home/home-client";
import SettingsPage from "@/app/(app)/settings/page";
import StudyPage from "@/app/(app)/study/page";
import DonePage from "@/app/(app)/study/done/page";
import { api, localToday } from "@/lib/client/api";
import { activateOffline, offlineResponse, markOfflineNetwork, savedOfflineUser } from "@/lib/client/offline";
import { speakWord, voiceKeyOf } from "@/lib/client/speech";
import type { WordDetail } from "@/lib/study";

function Lookup({ user, word }: { user: ShellUser; word?: string }) {
  const [q, setQ] = useState(word || "");
  const [hits, setHits] = useState<Array<{ spelling: string; def: string }>>([]);
  const [detail, setDetail] = useState<WordDetail | null>(null);
  const [error, setError] = useState("");
  const open = (w: string) => { void api<WordDetail>(`/api/words/${encodeURIComponent(w)}`).then((d) => { setDetail(d); setError(""); void speakWord(w, voiceKeyOf(user.settings.accent, user.settings.voice)); }).catch(() => setError("这个词还没有准备到本机，请联网后查看")); };
  useEffect(() => { if (word) open(word); }, [word]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { let live = true; const timer = setTimeout(() => { void api<{ hits: typeof hits }>(`/api/search?q=${encodeURIComponent(q)}`).then((r) => { if (live) setHits(r.hits); }).catch(() => {}); }, 150); return () => { live = false; clearTimeout(timer); }; }, [q]);
  return <section><h2>离线查词</h2><input className="input" placeholder="输入单词或中文释义" value={q} onChange={(e) => setQ(e.target.value)} autoCapitalize="none" autoCorrect="off" spellCheck={false} />
    <div>{hits.map((h) => <button key={h.spelling} className="btn btn-ghost" style={{ display: "block", margin: "8px 0" }} onClick={() => open(h.spelling)}>{h.spelling}　{h.def}</button>)}</div>
    {error && <p>{error}</p>}
    {detail && <article><h2><button className="btn btn-ghost" onClick={() => void speakWord(detail.spelling, voiceKeyOf(user.settings.accent, user.settings.voice))}>{detail.display || detail.spelling} ♫</button></h2><p>{detail.view.phonetic?.[user.settings.accent]}</p><p>{detail.view.core}</p>{detail.view.meanings.map((m, i) => <p key={i}>{m.pos} {m.senses.map((s) => s.zh).join("；")}</p>)}{detail.view.examples.map((e, i) => <p key={i}>{e.en}<br />{e.zh}</p>)}</article>}
  </section>;
}
function Offline() {
  const p = useSearchParams();
  const route = p.get("route") || "/home";
  const [user, setUser] = useState<ShellUser | null>(null);
  const [home, setHome] = useState<Today | null>(null);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    void savedOfflineUser().then(async (u) => {
      if (!u) return;
      await activateOffline(u); markOfflineNetwork(true);
      const data = await offlineResponse(`/api/study/today?date=${localToday()}&statsOnly=1`) as Partial<Today> | undefined;
      setHome({ today: localToday(), hasBook: data?.hasBook ?? !!u.currentWordbookId, stats: { newCount: 0, reviewCount: 0, doneToday: 0, reviewDeferred: 0, newRemaining: 0, ...data?.stats }, totals: { learned: 0, mastered: 0 } });
      setUser(u);
    }).finally(() => setLoaded(true));
  }, []);
  if (!loaded) return <main className="page narrow"><p>读取本机资料…</p></main>;
  if (!user) return <main className="page narrow"><h1>离线资料尚未准备</h1><p>请先联网登录，网站会自动准备离线资料。</p><a href="/login">联网登录</a></main>;
  return <UserProvider user={user}><OfflineManager />
    {route === "/study" ? <StudyPage /> : route === "/study/done" ? <DonePage /> : route === "/settings" ? <SettingsPage /> : route.startsWith("/word/") || route.startsWith("/wordbooks") ? <AppShell nav="books"><main className="page narrow"><Lookup user={user} word={route.startsWith("/word/") ? decodeURIComponent(route.slice(6)) : undefined} /></main></AppShell> : home ? <HomeClient initial={home} initialBook={home.hasBook ? { id: user.currentWordbookId || "active", name: "", wordCount: 0, learned: 0, isCurrent: true, ownProgress: false } : null} /> : null}
  </UserProvider>;
}
export default function OfflinePage() { return <Suspense fallback={<p>读取本机资料…</p>}><Offline /></Suspense>; }
