"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import CollectModal, { type CollectTarget } from "@/components/CollectModal";
import { IconPlay, IconPause, IconPrev, IconNext, IconSettings } from "@/components/Icons";
import Modal from "@/components/Modal";
import RunStopConfirm from "@/components/RunStopConfirm";
import { useToast } from "@/components/Toast";
import { useWordOverlay } from "@/components/WordOverlay";
import WordPeek from "@/components/WordPeek";
import WordTokens, { PickCtx } from "@/components/WordTokens";
import { api, localToday } from "@/lib/client/api";
import { flushPendingRates, isRetriableRateError, removePendingRate, stashPendingRate } from "@/lib/client/pending-rates";
import { ackRate, queueRate } from "@/lib/client/offline";
import { useMe } from "@/lib/client/useMe";
import { voiceKeyOf } from "@/lib/client/speech";
import { applyOptions, dropWord, next, pause, play, prepare, prev, replayCurrent, stop, setSleepTimer, useRunPlayer, type SleepTimerMode, type RunOptions, type RunWord } from "@/lib/client/run-player";
import { useScreenWakeLock, useWakeLockSupported } from "@/lib/client/wake-lock";
import type { UserSettings } from "@/lib/settings";
import "./run.css";

type Source = "done" | "leech" | "mywords" | "today";
type RunResp = { words: RunWord[]; total: number; hasBook: boolean; bookId: string | null };
const SOURCES: [Source, string][] = [["done", "今日已学"], ["leech", "顽固词"], ["mywords", "我的生词"], ["today", "今日全部"]];
const SPEEDS = [0.8, 0.9, 1, 1.1, 1.2];
const TIMERS: SleepTimerMode[] = ["off", "10m", "20m", "30m", "round"];
const TIMER_LABEL = { off: "不定时", "10m": "10分", "20m": "20分", "30m": "30分", round: "本轮完" };
const optionsOf = (s: UserSettings): RunOptions => ({ repeat: s.runRepeat, def: s.runDef, sentence: s.runSentence, examples: s.runExamples, gap: s.runGap, speed: s.runSpeed });
const fetchRun = (limit: number, source: Source) => api<RunResp>(`/api/study/run?date=${localToday()}&limit=${limit}&source=${source}`);
function Seg<T extends string | number>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return <div className="seg">{options.map(([v, label]) => <button type="button" key={v} className={value === v ? "active" : ""} aria-pressed={value === v} onClick={() => onChange(v)}>{label}</button>)}</div>;
}
export default function RunPage() {
  const { me, settings, update } = useMe();
  const st = useRunPlayer();
  const overlay = useWordOverlay();
  const { toast } = useToast();
  const [source, setSource] = useState<Source>("done");
  const [data, setData] = useState<RunResp | null>(null);
  const [loadErr, setLoadErr] = useState("");
  const [retry, setRetry] = useState(0);
  const [starting, setStarting] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [speedOpen, setSpeedOpen] = useState(false);
  const [stopAsk, setStopAsk] = useState(false);
  const [hideDef, setHideDef] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const [peek, setPeek] = useState<string | null>(null);
  const [collectFor, setCollectFor] = useState<CollectTarget | null>(null);
  const [rating, setRating] = useState(false);
  const preparingRef = useRef(false);
  const speedWrapRef = useRef<HTMLDivElement>(null);
  const generation = useRef(0);
  const mounted = useRef(true);
  const onPick = useCallback((word: string) => setPeek(word), []);
  const closePeek = useCallback(() => setPeek(null), []);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    let cancelled = false;
    setData(null); setLoadErr("");
    fetchRun(settings.runWords, source).then(r => { if (!cancelled) setData(r); }).catch(e => { if (!cancelled) setLoadErr((e as Error).message); });
    return () => { cancelled = true; };
  }, [source, settings.runWords, retry]);
  useEffect(() => { if (me?.id) void flushPendingRates(me.id); }, [me?.id]);
  const sameWords = !!data && st.words.length > 0 && st.words.length === data.words.length && data.words.every(w => st.words.some(p => p.wordId === w.wordId));
  const playing = st.status === "playing";
  const active = playing || st.status === "paused";
  const showingPlayer = sameWords && st.status !== "idle" && st.status !== "error";
  const cur = showingPlayer ? st.words[Math.max(0, st.index)] : data?.words[0];
  const canControl = showingPlayer && (active || st.status === "ready");
  const busy = starting || st.status === "preparing";
  const wakeLockOk = useWakeLockSupported();
  useScreenWakeLock(playing && wakeLockOk && settings.runKeepAwake);
  useEffect(() => { setRevealed(false); setPeek(null); }, [cur?.wordId]);
  useEffect(() => { if (!revealed) return; const id = setTimeout(() => setRevealed(false), 5000); return () => clearTimeout(id); }, [revealed]);
  useEffect(() => {
    if (!speedOpen) return;
    const onDown = (e: PointerEvent) => { if (!speedWrapRef.current?.contains(e.target as Node)) setSpeedOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setSpeedOpen(false); };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("pointerdown", onDown); document.removeEventListener("keydown", onKey); };
  }, [speedOpen]);
  async function save(patch: Partial<UserSettings>) {
    applyOptions(optionsOf({ ...settings, ...patch }));
    try { await update(patch); } catch (e) { toast(`设置保存失败：${(e as Error).message}`); }
  }
  async function startPrepare() {
    if (preparingRef.current) return;
    preparingRef.current = true; setStarting(true); setLoadErr("");
    const token = ++generation.current;
    try {
      const r = await fetchRun(settings.runWords, source);
      if (token !== generation.current || !mounted.current) return;
      setData(r);
      if (!r.words.length) return;
      await prepare(r.words, optionsOf(settings), voiceKeyOf(settings.accent, settings.voice), r.bookId);
      if (token === generation.current && mounted.current) play();
    } catch (e) { if (mounted.current) setLoadErr((e as Error).message); }
    finally { preparingRef.current = false; if (mounted.current) setStarting(false); }
  }
  async function masterCurrent() {
    if (!cur || !playing || !showingPlayer || !me?.id || rating) return;
    setRating(true);
    const userId = me.id;
    const index = st.index;
    const body = { wordId: cur.wordId, result: "master" as const, date: localToday(), clientTs: crypto.randomUUID(), source: "list" as const, wordbookId: st.bookId ?? undefined };
    try {
      const row = await queueRate(userId, body);
      if (!dropWord(index)) stop();
      try {
        const res = await api<{ skipped?: string | null }>("/api/study/rate", { method: "POST", json: body });
        await ackRate(row); removePendingRate(userId, body);
        toast(res.skipped ? "本词已移出本轮，云端进度已核对" : "已标熟并移出本轮");
      } catch (e) {
        if (isRetriableRateError(e)) { stashPendingRate(userId, body); toast("已保存标熟，联网后自动同步"); }
        else { await ackRate(row); toast(`标熟未成功：${(e as Error).message}`); }
      }
    } catch (e) { toast(`无法保存标熟：${(e as Error).message}`); }
    finally { setRating(false); }
  }
  return <main className="listen-page">
    <header className="listen-topbar">
      <Link href="/wordbooks" className="listen-back">‹ 词库</Link>
      <div className="listen-title">随身听 <span className="listen-count">{showingPlayer && st.index >= 0 ? `${st.pos} / ${st.playable}` : data ? `${data.words.length} 词` : ""}</span></div>
      <button className="listen-icon-btn" aria-label="播放设置" onClick={() => setSettingsOpen(true)}><IconSettings /></button>
    </header>
    <nav className="listen-sources" aria-label="选择音源">{SOURCES.map(([key, label]) => <button key={key} className={`listen-src-pill${source === key ? " on" : ""}`} aria-pressed={source === key} disabled={busy} onClick={() => setSource(key)}>{label}</button>)}</nav>
    <section className="listen-stage" aria-label="当前单词">
      {loadErr && <p role="alert">{loadErr} <button className="btn btn-secondary" onClick={() => setRetry(n => n + 1)}>重新加载</button></p>}
      {!data && !loadErr && <p className="muted" role="status">正在读取音源…</p>}
      {data && <p className="listen-meta">{SOURCES.find(([key]) => key === source)?.[1]} · {data.total} 词{data.total > data.words.length ? `，本轮 ${data.words.length} 词` : ""}</p>}
      {data && !data.words.length && <div className="listen-empty"><p>这个音源暂时还没有词</p><p className="muted">换一个音源，让单词陪你走一段。</p><div className="listen-sources">{SOURCES.filter(([key]) => key !== source).map(([key, label]) => <button key={key} className="listen-src-pill" disabled={busy} onClick={() => setSource(key)}>{label}</button>)}</div></div>}
      {st.status === "preparing" && <div role="status" className="listen-stream-hint"><p>正在准备首词音频 {st.progress.done} / {st.progress.total}</p><div className="listen-prog-bar" role="progressbar" aria-label="准备音频" aria-valuemin={0} aria-valuemax={st.progress.total || 1} aria-valuenow={st.progress.done}><i style={{ width: `${st.progress.total ? st.progress.done / st.progress.total * 100 : 0}%`, transition: "width .3s ease" }} /></div></div>}
      {st.status !== "preparing" && st.progress.total > 0 && st.progress.done < st.progress.total && <div role="status" className="listen-stream-hint compact"><p>后台缓冲 {st.progress.done} / {st.progress.total}</p><div className="listen-prog-bar" role="progressbar" aria-label="后台缓冲" aria-valuemin={0} aria-valuemax={st.progress.total || 1} aria-valuenow={st.progress.done}><i style={{ width: `${st.progress.total ? st.progress.done / st.progress.total * 100 : 0}%`, transition: "width .3s ease" }} /></div></div>}
      {cur && <div className="listen-now">
        <h1 className="listen-word">{cur.display ?? cur.spelling}</h1>
        <div className="listen-ipa">{cur.phonetic?.[settings.accent === "uk" ? "uk" : "us"]}</div>
        {cur.def && <button type="button" className={`listen-def${hideDef && !revealed ? " masked" : ""}`} onClick={() => setRevealed(v => !v)} aria-label={hideDef && !revealed ? "轻点揭开释义" : "中文释义"}>{cur.pos && <i className="pos">{cur.pos} </i>}{cur.def}</button>}
        <PickCtx.Provider value={onPick}>{cur.examples.slice(0, 2).map((e, i) => <div className="listen-ex" key={`${cur.wordId}-${i}`}><div className="en"><WordTokens text={e.en} headword={cur.spelling} /></div><div className={`zh${hideDef && !revealed ? " masked" : ""}`} style={hideDef && !revealed ? { filter: "blur(6px)" } : undefined} onClick={() => setRevealed(true)}>{e.zh}</div></div>)}</PickCtx.Provider>
      </div>}
      {st.error && <p role="alert">{st.error}</p>}
      {active && data && !sameWords && <p className="muted">其他音源仍在播放，点击播放切换到此音源</p>}
    </section>
    <section className="listen-deck" aria-label="播放控制">
      <div className="listen-utils">
        <div className="listen-speed-wrap" ref={speedWrapRef}>
          <button type="button" className={`listen-util-btn${settings.runSpeed !== 1 ? " on" : ""}`} aria-label="切换倍速" aria-haspopup="listbox" aria-expanded={speedOpen} onClick={() => setSpeedOpen(v => !v)}>{settings.runSpeed.toFixed(1)}x</button>
          {speedOpen && (
            <div className="listen-speed-menu" role="listbox" aria-label="选择倍速">
              {SPEEDS.map((sp) => (
                <button
                  type="button"
                  key={sp}
                  role="option"
                  aria-selected={settings.runSpeed === sp}
                  className={settings.runSpeed === sp ? "active" : undefined}
                  onClick={() => { setSpeedOpen(false); if (settings.runSpeed !== sp) void save({ runSpeed: sp }); }}
                >
                  <span>{sp.toFixed(1)}x</span>
                  {settings.runSpeed === sp && <span className="check" aria-hidden="true">✓</span>}
                </button>
              ))}
            </div>
          )}
        </div>
        <button className={`listen-util-btn${st.sleepMode !== "off" ? " on" : ""}`} aria-label="切换定时关闭" onClick={() => setSleepTimer(TIMERS[(TIMERS.indexOf(st.sleepMode) + 1) % TIMERS.length])}>{st.sleepRemainingSec != null ? `${Math.ceil(st.sleepRemainingSec / 60)}m` : TIMER_LABEL[st.sleepMode]}</button>
        <button className={`listen-util-btn${hideDef ? " on" : ""}`} aria-pressed={hideDef} onClick={() => { setHideDef(v => !v); setRevealed(false); }}>{hideDef ? "显示释义" : "盲听"}</button>
        <button className="listen-util-btn" disabled={!playing || !showingPlayer || !me?.id || rating} onClick={() => void masterCurrent()}>标熟</button>
        <button className="listen-util-btn" disabled={!cur} onClick={() => cur && overlay?.openWord(cur.spelling)}>词详情</button>
      </div>
      <div className="listen-transport">
        <button className="listen-skip-btn" aria-label="上一词" disabled={!canControl || busy} onClick={prev}><IconPrev /></button>
        <button className="listen-play-btn" aria-label={busy ? "正在准备" : playing && showingPlayer ? "暂停" : "播放"} disabled={busy || !data?.words.length} onClick={() => { if (!canControl) void startPrepare(); else if (playing) pause(); else play(); }}>{playing && showingPlayer ? <IconPause /> : <IconPlay />}</button>
        <button className="listen-skip-btn" aria-label="下一词" disabled={!canControl || busy} onClick={next}><IconNext /></button>
      </div>
      {active && <div className="listen-footer"><button className="btn btn-ghost" onClick={() => { const r = replayCurrent(); if (r) toast(r === "already" ? "已安排重听" : "本遍结束后重听两遍"); }}>重听本词</button><button className="btn btn-ghost" onClick={() => setStopAsk(true)}>停止</button></div>}
    </section>
    <Modal open={settingsOpen} onClose={() => setSettingsOpen(false)}>
      <h3>播放设置</h3>
      <div className="listen-setting"><p>单词朗读次数</p><Seg value={settings.runRepeat} options={[[1,"1"],[2,"2"],[3,"3"]]} onChange={runRepeat => void save({ runRepeat })} /></div>
      <label className="listen-setting"><input type="checkbox" checked={settings.runDef} onChange={e => void save({ runDef: e.target.checked })} /> 朗读中文释义</label>
      <div className="listen-setting"><p>例句朗读</p><Seg value={settings.runSentence} options={[["off","关"],["en","英文"],["both","中英"]]} onChange={runSentence => void save({ runSentence })} /></div>
      <div className="listen-setting"><p>例句条数</p><Seg value={settings.runExamples} options={[[1,"1"],[2,"2"],[3,"3"]]} onChange={runExamples => void save({ runExamples })} /></div>
      <div className="listen-setting"><p>词间停顿</p><Seg value={settings.runGap} options={[[1,"1s"],[2,"2s"],[3,"3s"]]} onChange={runGap => void save({ runGap })} /></div>
      <div className="listen-setting"><p>词数上限</p><Seg value={settings.runWords} options={[[30,"30"],[50,"50"],[100,"100"],[150,"150"]]} onChange={runWords => void save({ runWords })} /></div>
      <label className="listen-setting"><input type="checkbox" checked={settings.runKeepAwake} disabled={!wakeLockOk} onChange={e => void save({ runKeepAwake: e.target.checked })} /> 播放时保持亮屏{!wakeLockOk && "（当前浏览器不支持）"}</label>
      <div className="actions"><button className="btn btn-primary" onClick={() => setSettingsOpen(false)}>完成</button></div>
    </Modal>
    <WordPeek word={peek} book={showingPlayer ? st.bookId : data?.bookId} accent={settings.accent} voice={settings.voice} onClose={closePeek} onCollect={spelling => { setPeek(null); setCollectFor({ spelling }); }} autoSpeak={false} bottom="calc(180px + env(safe-area-inset-bottom))" />
    <CollectModal target={collectFor} onClose={() => setCollectFor(null)} />
    <RunStopConfirm open={stopAsk} onClose={() => { generation.current++; setStopAsk(false); }} />
  </main>;
}
