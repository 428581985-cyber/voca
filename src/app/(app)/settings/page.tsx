"use client";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import AppShell from "@/components/AppShell";
import OfflineResources from "@/components/OfflineResources";
import Modal from "@/components/Modal";
import { useToast } from "@/components/Toast";
import { api } from "@/lib/client/api";
import { playStudySound } from "@/lib/client/study-sounds";
import { resetMeCache, useMe } from "@/lib/client/useMe";
import type { UserSettings } from "@/lib/settings";
import { APP_VERSION, checkVersion } from "@/lib/version";
import "./settings.css";

function Seg<T extends string>({ value, options, onChange }: { value: T; options: Array<[T, string]>; onChange: (v: T) => void }) {
  return <div className="seg">{options.map(([v, label]) => <button key={v} className={value === v ? "active" : ""} onClick={() => onChange(v)}>{label}</button>)}</div>;
}
function Switch({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label?: string }) {
  return <label className="switch"><input type="checkbox" aria-label={label} checked={checked} onChange={(e) => onChange(e.target.checked)} /><span /></label>;
}

/** 精简设置页：只保留学习计划、发音与账号 */
export default function SettingsPage() {
  const router = useRouter();
  const { toast } = useToast();
  const { me, settings, update, loading, failed } = useMe();
  const [s, setS] = useState<UserSettings>(settings);
  const [logoutOpen, setLogoutOpen] = useState(false);
  const [tokenBusy, setTokenBusy] = useState(false);
  const [verStatus, setVerStatus] = useState<string>("");
  const [hasNewVer, setHasNewVer] = useState(false);
  useEffect(() => { setS(settings); }, [settings]);

  async function handleCheckVersion() {
    setVerStatus("检查中…");
    const r = await checkVersion(APP_VERSION);
    if (r.kind === "latest") { setVerStatus("已是最新版本"); setHasNewVer(false); }
    else if (r.kind === "newer") { setVerStatus(`发现新版：${r.version}`); setHasNewVer(true); }
    else if (r.kind === "offline") setVerStatus("当前离线");
    else setVerStatus("检查失败");
  }

  async function copyExtToken(regenerate = false) {
    if (tokenBusy) return;
    setTokenBusy(true);
    try {
      const r = await api<{ token: string }>("/api/ext/token", { method: regenerate ? "POST" : "GET" });
      await navigator.clipboard.writeText(r.token).catch(() => {});
      toast(regenerate ? "已重置并复制新 Token" : "已复制插件同步 Token");
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setTokenBusy(false);
    }
  }

  async function save(patch: Partial<UserSettings>) {
    const before = s;
    setS({ ...s, ...patch });
    try { await update(patch); }
    catch (e) { setS(before); toast(`没有保存成功：${(e as Error).message}`); }
  }
  async function logout() { await api("/api/auth/logout", { method: "POST" }); resetMeCache(); router.replace("/login"); }

  return (
    <AppShell nav="settings">
      <main className="page narrow">
        <div className="page-head"><div><h1 className="page-title">设置</h1></div></div>
        {loading ? <p className="muted">加载中…</p> : failed ? (
          <p className="muted">设置加载失败，请检查网络后<button className="btn btn-ghost btn-sm" onClick={() => location.reload()}>重新加载</button></p>
        ) : (
          <>
            <div className="section-title">学习计划</div>
            <div className="list edge">
              <div className="row setting">
                <div className="main"><div className="title">每组新词量</div></div>
                <div className="ctl">
                  <input className="input num" type="number" min={5} max={50} value={s.learnGroupSize} onChange={(e) => setS({ ...s, learnGroupSize: Number(e.target.value) })} onBlur={() => save({ learnGroupSize: Math.min(50, Math.max(5, s.learnGroupSize || 10)) })} />
                </div>
              </div>
              <div className="row setting">
                <div className="main"><div className="title">每组复习量</div></div>
                <div className="ctl">
                  <input className="input num" type="number" min={5} max={60} value={s.reviewGroupSize} onChange={(e) => setS({ ...s, reviewGroupSize: Number(e.target.value) })} onBlur={() => save({ reviewGroupSize: Math.min(60, Math.max(5, s.reviewGroupSize || 20)) })} />
                </div>
              </div>
              <div className="row setting">
                <div className="main"><div className="title">新词顺序</div></div>
                <div className="ctl"><Seg value={s.newOrder} options={[["random", "随机"], ["book", "词库顺序"]]} onChange={(v) => save({ newOrder: v })} /></div>
              </div>
              <div className="row setting">
                <div className="main"><div className="title">新词学完追加默写</div><div className="desc">每学完一个新词额外拼写一遍巩固</div></div>
                <div className="ctl"><Switch checked={s.spellAfterLearn} onChange={(v) => save({ spellAfterLearn: v })} /></div>
              </div>
              <div className="row setting">
                <div className="main"><div className="title">目标记忆保持率</div><div className="desc">越高复习越密集、记忆越牢固（默认 93%）</div></div>
                <div className="ctl"><Seg value={String(s.retentionTarget ?? 0.93)} options={[["0.9", "90%"], ["0.93", "93%"], ["0.95", "95%"]]} onChange={(v) => save({ retentionTarget: Number(v) })} /></div>
              </div>
              <div className="row setting">
                <div className="main"><div className="title">秒认自动降难（&lt; 1.5s）</div><div className="desc">无提示 1.5 秒内快速认识时按轻量 Easy 显著降低难度</div></div>
                <div className="ctl"><Switch checked={s.fastEasy !== false} onChange={(v) => save({ fastEasy: v })} /></div>
              </div>
            </div>

            <div className="section-title">发音与音效</div>
            <div className="list edge">
              <div className="row setting"><div className="main"><div className="title">学习朗读语速</div></div><div className="ctl"><Seg value={String(s.studySpeed ?? 1.15)} options={[["1", "1.0x"], ["1.15", "1.15x"], ["1.25", "1.25x"], ["1.4", "1.4x"]]} onChange={(v) => save({ studySpeed: Number(v) })} /></div></div>
              <div className="row setting"><div className="main"><div className="title">出现单词时自动发音</div></div><div className="ctl"><Switch checked={s.autoPlay} onChange={(v) => save({ autoPlay: v })} /></div></div>
              <div className="row setting"><div className="main"><div className="title">查词时自动发音</div></div><div className="ctl"><Switch checked={s.autoReadDetail} onChange={(v) => save({ autoReadDetail: v })} /></div></div>
              <div className="row setting">
                <div className="main"><div className="title">答题音效</div><div className="desc">学习、复习和完成一组时播放提示音</div></div>
                <div className="ctl"><Switch label="答题音效" checked={s.studySounds !== false} onChange={(v) => {
                  if (v) playStudySound("correct");
                  void save({ studySounds: v });
                }} /></div>
              </div>
            </div>

            <OfflineResources />

            <div className="section-title">账号</div>
            <div className="list edge">
              <div className="row setting"><div className="main"><div className="title">当前邮箱</div><div className="desc">{me?.email}</div></div></div>
              <div className="row setting">
                <div className="main"><div className="title">浏览器插件 Token</div><div className="desc">用于划词插件一键同步生词并重背</div></div>
                <div className="ctl" style={{ display: "flex", gap: 8 }}>
                  <button className="btn btn-secondary btn-sm" disabled={tokenBusy} onClick={() => copyExtToken(false)}>复制</button>
                  <button className="btn btn-ghost btn-sm" disabled={tokenBusy} onClick={() => copyExtToken(true)}>重置</button>
                </div>
              </div>
              <div className="row setting"><div className="main"><div className="title">导出学习数据</div><div className="desc">JSON 格式备份</div></div><div className="ctl"><a className="btn btn-secondary btn-sm" href="/api/account/export" download>导出</a></div></div>
              <div className="row setting">
                <div className="main">
                  <div className="title">当前版本</div>
                  <div className="desc">{APP_VERSION || "开发模式"}{verStatus ? ` · ${verStatus}` : ""}</div>
                </div>
                <div className="ctl">
                  {hasNewVer ? (
                    <button className="btn btn-primary btn-sm" onClick={() => location.reload()}>刷新升级</button>
                  ) : (
                    <button className="btn btn-secondary btn-sm" onClick={handleCheckVersion}>检查更新</button>
                  )}
                </div>
              </div>
              <div className="row setting"><div className="main"><div className="title">退出登录</div></div><div className="ctl"><button className="btn btn-secondary btn-sm" onClick={() => setLogoutOpen(true)}>退出</button></div></div>
            </div>
          </>
        )}
      </main>
      <Modal open={logoutOpen} onClose={() => setLogoutOpen(false)}>
        <h3>退出登录？</h3>
        <p>学习记录已同步到账号，下次用邮箱验证码即可重新登录。</p>
        <div className="actions"><button className="btn btn-secondary" onClick={() => setLogoutOpen(false)}>取消</button><button className="btn btn-danger" onClick={logout}>退出登录</button></div>
      </Modal>
    </AppShell>
  );
}
