"use client";
import { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { UserProvider, type ShellUser } from "@/components/UserContext";
import OfflineManager from "@/components/OfflineManager";
import OfflineResources from "@/components/OfflineResources";
import StudyPage from "@/app/(app)/study/page";
import DonePage from "@/app/(app)/study/done/page";
import { api } from "@/lib/client/api";
import { activateOffline, offlineHref, savedOfflineUser } from "@/lib/client/offline";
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
  const [loaded, setLoaded] = useState(false);
  useEffect(() => { void savedOfflineUser().then(async (u) => { if (u) { await activateOffline(u); setUser(u); } }).finally(() => setLoaded(true)); }, []);
  if (!loaded) return <main className="page narrow"><p>读取本机资料…</p></main>;
  if (!user) return <main className="page narrow"><h1>离线资料尚未准备</h1><p>请先联网登录，网站会自动准备离线资料。</p><a href="/login">联网登录</a></main>;
  return <UserProvider user={user}><OfflineManager />
    {route === "/study" ? <StudyPage /> : route === "/study/done" ? <DonePage /> : <main className="page narrow" style={{ paddingBottom: 100 }}>
      <h1>Voca · 本机资料</h1><p className="muted">离线时看不到电脑上的最新进度；联网后会核对并合并，重复完成不会多算一次。</p>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 12 }}><a className="btn btn-primary" href={offlineHref("/study?mode=review")}>开始复习</a><a className="btn btn-ghost" href={offlineHref("/study?mode=learn")}>学习新词</a><button className="btn btn-ghost" onClick={() => { const u = new URL(location.href); const r = u.searchParams.get("route") || "/home"; u.searchParams.delete("route"); location.href = r + (u.searchParams.size ? `?${u.searchParams}` : ""); }}>返回联网页面</button></div>
      <Lookup user={user} word={route.startsWith("/word/") ? decodeURIComponent(route.slice(6)) : undefined} /><OfflineResources />
    </main>}
  </UserProvider>;
}
export default function OfflinePage() { return <Suspense fallback={<p>读取本机资料…</p>}><Offline /></Suspense>; }
