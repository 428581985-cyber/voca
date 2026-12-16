"use client";
import { useEffect, useState } from "react";
import { offlineStatus, changeOfflineControls, offlineResourceBytes, type OfflineStatus } from "@/lib/client/offline";

export default function OfflineResources() {
  const [s, setS] = useState<OfflineStatus | null>(null);
  const [size, setSize] = useState(0);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    const update = () => { void offlineStatus().then((next) => { if (live) setS(next); }).catch(() => {}); void offlineResourceBytes().then((bytes) => { if (live) setSize(bytes); }).catch(() => {}); };
    update(); window.addEventListener("voca-offline-status", update);
    const timer = setInterval(update, 5000);
    return () => { live = false; clearInterval(timer); window.removeEventListener("voca-offline-status", update); };
  }, []);
  const change = async (patch: { enabled?: boolean; paused?: boolean }) => {
    setBusy(true); setMessage(""); setS((prev) => prev ? { ...prev, ...patch } : prev);
    try { await changeOfflineControls(patch); setS(await offlineStatus()); setSize(await offlineResourceBytes(true)); }
    catch (e) { setMessage((e as Error).message); setS(await offlineStatus()); }
    finally { setBusy(false); }
  };
  const enabled = s?.enabled ?? true;
  return <section className="offline-resources">
    <div className="section-title">离线资料</div>
    <div className="list edge">
      <div className="row setting"><div className="main"><div className="title" id="offline-enabled-label">启用离线功能</div></div><label className="switch"><input type="checkbox" role="switch" aria-labelledby="offline-enabled-label" checked={enabled} disabled={busy || !s} onChange={(e) => void change({ enabled: e.target.checked })} /><span /></label></div>
      {enabled && (
        <div className="row setting"><div className="main"><div className="title" id="offline-downloading-label">继续下载</div></div><label className="switch"><input type="checkbox" role="switch" aria-labelledby="offline-downloading-label" checked={!s?.paused} disabled={busy || !s?.enabled} onChange={(e) => void change({ paused: !e.target.checked })} /><span /></label></div>
      )}
    </div>
    {enabled && (
      <div style={{ padding: "10px 4px 0", lineHeight: 1.8, fontSize: 13, color: "var(--muted)" }}>
        <p role="status" style={{ margin: 0 }}>{s?.phase || "正在读取本机资料…"}</p>
        {s && <><div>离线入口：{s.shell ? "已就绪" : "尚未准备"}</div><div>基础释义：{s.basic} / {s.basicTotal || "待获取"} 词</div><div>完整学习包及发音：{s.full} / {s.fullTotal || "待获取"} 词</div><div>基础发音：{s.audio} / {s.audioTotal || "待获取"} 词</div><div>待同步答题：{s.pending} 条 · 离线资料约 {(size / 1048576).toFixed(1)} MB</div></>}
      </div>
    )}
    {(s?.error || message) && <p role="status">{message || s?.error}</p>}
  </section>;
}
