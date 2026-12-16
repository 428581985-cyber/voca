"use client";
import { useEffect, useState } from "react";
import { offlineStatus, pauseOffline, persistOfflineStorage, prepareOffline, syncOfflineRates, tidyOfflineResources, type OfflineStatus } from "@/lib/client/offline";

export default function OfflineResources() {
  const [s, setS] = useState<OfflineStatus | null>(null);
  const [size, setSize] = useState(0);
  const [message, setMessage] = useState("");
  useEffect(() => {
    const update = () => { void offlineStatus().then(setS).catch(() => {}); void navigator.storage?.estimate().then((e) => setSize(e.usage || 0)); };
    update(); window.addEventListener("voca-offline-status", update);
    const timer = setInterval(update, 5000);
    return () => { clearInterval(timer); window.removeEventListener("voca-offline-status", update); };
  }, []);
  const action = async (fn: () => Promise<unknown>) => { setMessage(""); try { await fn(); } catch (e) { setMessage((e as Error).message); } };
  return <section className="offline-resources" style={{ padding: "20px 0", lineHeight: 1.8 }}>
    <h2 style={{ fontSize: 18 }}>离线资料</h2>
    <p className="muted">全站基础查词与发音；所有在学词、复习词和100个候选新词的完整学习资料。新加生词优先补齐。</p>
    <p role="status">{s?.phase || "正在读取本机资料…"}</p>
    {s && <><div>离线入口：{s.shell ? "已就绪，可断网重新打开" : "正在准备"}</div><div>基础释义：{s.basic} / {s.basicTotal || "待获取"} 词</div><div>完整学习包及发音：{s.full} / {s.fullTotal || "待获取"} 词</div><div>基础发音：{s.audio} / {s.audioTotal || "待获取"} 词</div><div>待同步答题：{s.pending} 条 · 网站已用空间：{(size / 1048576).toFixed(1)} MB</div><div className="muted">{s.lastSync ? `上次更新：${new Date(s.lastSync).toLocaleString()}` : "联网后自动准备"}</div></>}
    {(s?.error || message) && <p role="status">{message || s?.error}</p>}
    <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 12 }}>
      <button className="btn btn-ghost btn-sm" onClick={() => void action(() => pauseOffline(!s?.paused))}>{s?.paused ? "继续下载" : "暂停下载"}</button>
      <button className="btn btn-ghost btn-sm" onClick={() => void action(async () => { await syncOfflineRates(); void prepareOffline(); })}>立即同步并补齐</button>
      <button className="btn btn-ghost btn-sm" onClick={() => void action(async () => { const kept = await persistOfflineStorage(); setMessage(kept ? "浏览器已允许持久保存" : "浏览器暂未允许持久保存，资料仍会正常缓存"); })}>保护本机资料</button>
      <button className="btn btn-ghost btn-sm" onClick={() => void action(async () => { const n = await tidyOfflineResources(); setMessage(`已整理 ${n} 段旧发音，答题记录会保留`); })}>整理旧资源</button>
    </div>
    <p className="muted" style={{ fontSize: 13 }}>首次发音下载较大，请保持联网。仅已准备完成的资料可离线使用。联网自动同步；关闭后台后的同步由手机系统决定，下次打开也会补交。</p>
  </section>;
}
