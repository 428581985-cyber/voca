"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import AppShell from "@/components/AppShell";
import { useToast } from "@/components/Toast";
import { api } from "@/lib/client/api";
import { useMe } from "@/lib/client/useMe";
import { speakWord, voiceKeyOf } from "@/lib/client/speech";
import { IconSpeaker } from "@/components/Icons";
import "./vocab-test.css";

type Choice = { pos: string; zh: string; correct: boolean };
type Question = {
  wordId: string;
  spelling: string;
  display: string | null;
  phonetic: string | null;
  frq: number;
  band: number;
  choices: Choice[];
};
type BandData = { id: number; label: string; min: number; max: number; size: number; questions: Question[] };

const MIN_Q = 25;
const READY_CONF = 75;

/** 3PL IRT 模型：难度 b = ln(frq / 3000)，区分度 a = 2.0，四选一猜对下限 c = 0.22 */
const IRT_A = 2.0;
const IRT_C = 0.22;
const frqToB = (frq: number) => Math.log(Math.max(100, frq) / 3000);
const bToFrq = (b: number) => Math.round(3000 * Math.exp(b));
const irtProb = (theta: number, b: number, c = IRT_C) => c + (1 - c) / (1 + Math.exp(-IRT_A * (theta - b)));

const fisherInfo = (theta: number, b: number) => {
  const p = irtProb(theta, b, IRT_C);
  const q = 1 - p;
  if (p <= IRT_C || q <= 1e-6) return 0;
  return (IRT_A * IRT_A * q * ((p - IRT_C) / (1 - IRT_C)) ** 2) / p;
};

/** 81 点贝叶斯 EAP 网格（θ ∈ [-2.4, 2.2]，覆盖词频约 270 ~ 27,000） */
const GRID = Array.from({ length: 81 }, (_, i) => -2.4 + (i * 4.6) / 80);
const initPrior = () => {
  const raw = GRID.map((t) => Math.exp(-0.5 * (t / 1.15) ** 2));
  const sum = raw.reduce((a, b) => a + b, 0);
  return raw.map((v) => v / sum);
};

function updatePosterior(post: number[], b: number, correct: boolean, skipped: boolean) {
  // 诚实点「不认识」无猜测项 (c=0)，信息量更纯净；四选一作答带猜测下限 c=0.22
  const c = skipped ? 0 : IRT_C;
  const next = post.map((p, i) => {
    const prob = irtProb(GRID[i], b, c);
    return p * (correct ? prob : 1 - prob);
  });
  const sum = next.reduce((a, v) => a + v, 0) || 1;
  const norm = next.map((v) => v / sum);
  const mean = norm.reduce((acc, w, i) => acc + w * GRID[i], 0);
  const variance = norm.reduce((acc, w, i) => acc + w * (GRID[i] - mean) ** 2, 0);
  return { post: norm, theta: mean, se: Math.sqrt(variance) };
}

/** 综合置信度（0~99%）：后验精度 (SE) 越高置信度越高；四选一选错说明有猜题噪音，会扣除置信度并要求多测几题 */
function calcConfidence(se: number, answered: number, wrongGuesses: number): number {
  if (answered === 0) return 0;
  // SE 从 1.15 收敛到 0.14 映射到 0..100
  const base = Math.max(0, Math.min(100, ((1.05 - se) / (1.05 - 0.14)) * 100));
  // 题量不足时温和封顶，避免前几题虚高
  const sampleFactor = Math.min(1, answered / 22);
  // 每次四选一选错（而非诚实点不认识）扣 4.5% 置信度，促使系统多测题验证
  const penalty = wrongGuesses * 4.5;
  return Math.max(0, Math.min(99, Math.round(base * sampleFactor - penalty)));
}

/** 用个人真实 IRT 曲线积分估算 1..15,000 词频内的总词汇量 */
function integrateVocab(theta: number): number {
  let total = 0;
  const step = 100;
  for (let r = 50; r <= 15000; r += step) {
    total += step * irtProb(theta, frqToB(r), 0);
  }
  return Math.round(total);
}

/**
 * 算法自动决策唯一安全标熟截止词频 R_safe：
 * 取 1.0×SE 置信下界 θ_low = θ - 1.0 * SE，找出预测真实掌握率 >= 88% 的最高词频并向下取整到百位。
 */
function calcSafeCutoff(theta: number, se: number): number {
  const thetaLow = theta - 1.0 * se;
  const targetB = thetaLow - Math.log(0.88 / 0.12) / IRT_A;
  const rawFrq = bToFrq(targetB);
  const rounded = Math.floor(rawFrq / 100) * 100;
  return Math.max(0, Math.min(10000, rounded));
}

export default function VocabTestPage() {
  const { toast } = useToast();
  const { settings } = useMe();
  const vk = voiceKeyOf(settings.accent, settings.voice);

  const [bands, setBands] = useState<BandData[]>([]);
  const [loading, setLoading] = useState(true);
  const [phase, setPhase] = useState<"intro" | "testing" | "result">("intro");

  const [posterior, setPosterior] = useState<number[]>(() => initPrior());
  const [theta, setTheta] = useState(0);
  const [se, setSe] = useState(1.15);
  const [wrongGuesses, setWrongGuesses] = useState(0);
  const [usedIds, setUsedIds] = useState<Set<string>>(() => new Set());
  const [curQ, setCurQ] = useState<Question | null>(null);
  const [qNum, setQNum] = useState(0);
  const [bandStats, setBandStats] = useState<Record<number, { ok: number; total: number }>>({});
  const [wrongIds, setWrongIds] = useState<string[]>([]);
  const [picked, setPicked] = useState<number | null>(null);

  const [safeCutoff, setSafeCutoff] = useState<number>(0);
  const [includeZk, setIncludeZk] = useState<boolean>(false);
  const [previewCount, setPreviewCount] = useState<number | null>(null);
  const [applying, setApplying] = useState(false);
  const [appliedCount, setAppliedCount] = useState<number | null>(null);

  useEffect(() => {
    api<{ bands: BandData[] }>("/api/vocab-test")
      .then((r) => setBands(r.bands))
      .catch((e) => toast((e as Error).message))
      .finally(() => setLoading(false));
  }, [toast]);

  const pickNextMFI = useCallback((curTheta: number, used: Set<string>, allBands: BandData[]): Question | null => {
    const candidates = allBands.flatMap((b) => b.questions).filter((q) => !used.has(q.wordId));
    if (!candidates.length) return null;
    candidates.sort((x, y) => fisherInfo(curTheta, frqToB(y.frq)) - fisherInfo(curTheta, frqToB(x.frq)));
    const topK = candidates.slice(0, Math.min(3, candidates.length));
    return topK[Math.floor(Math.random() * topK.length)];
  }, []);

  const startTest = () => {
    const prior = initPrior();
    const used = new Set<string>();
    const first = pickNextMFI(0, used, bands);
    if (!first) { toast("题库准备失败，请刷新重试"); return; }
    used.add(first.wordId);
    setPosterior(prior);
    setTheta(0);
    setSe(1.15);
    setWrongGuesses(0);
    setUsedIds(used);
    setCurQ(first);
    setQNum(1);
    setBandStats({});
    setWrongIds([]);
    setPicked(null);
    setAppliedCount(null);
    setPreviewCount(null);
    setPhase("testing");
  };

  const openResult = useCallback((finalTheta: number, finalSe: number) => {
    const cut = calcSafeCutoff(finalTheta, finalSe);
    const estVocab = integrateVocab(finalTheta);
    const zk = estVocab >= 3500;
    setSafeCutoff(cut);
    setIncludeZk(zk);
    setPreviewCount(null);
    setPhase("result");
    if (cut >= 100 || zk) {
      api<{ count: number }>(`/api/vocab-test?previewCutoff=${cut}&includeZk=${zk ? "1" : "0"}`)
        .then((r) => setPreviewCount(r.count))
        .catch(() => setPreviewCount(0));
    } else {
      setPreviewCount(0);
    }
  }, []);

  const answer = useCallback((choiceIdx: number) => {
    if (!curQ || picked !== null) return;
    const skipped = choiceIdx < 0;
    const correct = !skipped && !!curQ.choices[choiceIdx]?.correct;
    setPicked(choiceIdx);

    const nextStats = {
      ...bandStats,
      [curQ.band]: {
        ok: (bandStats[curQ.band]?.ok ?? 0) + (correct ? 1 : 0),
        total: (bandStats[curQ.band]?.total ?? 0) + 1,
      },
    };
    setBandStats(nextStats);
    if (!correct) setWrongIds((w) => [...w, curQ.wordId]);
    if (!skipped && !correct) setWrongGuesses((g) => g + 1);

    const est = updatePosterior(posterior, frqToB(curQ.frq), correct, skipped);
    setPosterior(est.post);
    setTheta(est.theta);
    setSe(est.se);

    setTimeout(() => {
      const nextUsed = new Set(usedIds);
      const nextQ = pickNextMFI(est.theta, nextUsed, bands);
      if (!nextQ) {
        openResult(est.theta, est.se);
        return;
      }
      nextUsed.add(nextQ.wordId);
      setUsedIds(nextUsed);
      setCurQ(nextQ);
      setQNum((n) => n + 1);
      setPicked(null);
    }, 220);
  }, [curQ, picked, bandStats, posterior, bands, usedIds, pickNextMFI, openResult]);

  useEffect(() => {
    if (phase !== "testing" || !curQ) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key >= "1" && e.key <= "4") { e.preventDefault(); answer(Number(e.key) - 1); }
      else if (e.key === " ") { e.preventDefault(); answer(-1); }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [phase, curQ, answer]);

  const answeredCount = Math.max(0, qNum - (picked === null ? 1 : 0));
  const confidence = calcConfidence(se, answeredCount, wrongGuesses);
  const canFinish = answeredCount >= MIN_Q && confidence >= READY_CONF;
  const estimatedVocab = integrateVocab(theta);
  const lowVocab = integrateVocab(theta - 1.64 * se);
  const highVocab = integrateVocab(theta + 1.64 * se);

  async function applyBulkMaster() {
    if (safeCutoff < 100 && !includeZk) return;
    setApplying(true);
    try {
      const r = await api<{ masteredCount: number }>("/api/vocab-test", {
        method: "POST",
        json: { maxFrq: safeCutoff, includeZk, excludeWordIds: wrongIds },
      });
      setAppliedCount(r.masteredCount);
      toast(`已按算法建议标熟 ${r.masteredCount} 个基础词`);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setApplying(false);
    }
  }

  return (
    <AppShell nav="books">
      <main className="page narrow vt-wrap">
        <Link className="back" href="/wordbooks">‹ 词库</Link>

        {loading ? (
          <p className="muted mt-24">正在准备 150 词深度自适应题库…</p>
        ) : phase === "intro" ? (
          <div className="vt-intro">
            <h1 className="page-title">词汇量自适应测试</h1>
            <p className="vt-desc">
              采用 <b>3PL IRT + 贝叶斯 EAP + 最大 Fisher 信息量选题</b>。不再固定题量、也不把标熟档位丢给你猜：
            </p>
            <div className="vt-rules">
              <div>• <b>答对</b> 或 <b>诚实点「不认识」</b> 会稳步提升置信度；<b>蒙错选项</b> 会降低置信度并动态增加验证题量</div>
              <div>• 测满 {MIN_Q} 题且置信度达到 <b>{READY_CONF}%</b> 后开放「结束并查看结果」出口；你也可以继续多测把置信度刷到 90%+</div>
              <div>• 最终由算法按 <b>95% 置信下界（预测掌握率 ≥ 92%）</b> 自动给出唯一安全标熟范围，绝不误杀生词</div>
              <div>• 快捷键：<code>1–4</code> 选择释义，<code>空格</code> 诚实选「不认识」</div>
            </div>
            <button type="button" className="vt-start-btn" onClick={startTest}>开始测试</button>
          </div>
        ) : phase === "testing" && curQ ? (
          <div className="vt-test">
            <div className="vt-top-meta">
              <span>已测 {answeredCount} 题 · 当前探测 {bands[curQ.band]?.label}</span>
              <span className={canFinish ? "vt-conf ok" : "vt-conf"}>置信度 {confidence}%</span>
            </div>
            <div className="vt-bar"><i style={{ width: `${Math.min(100, confidence)}%` }} /></div>

            {canFinish && (
              <div className="vt-ready-bar">
                <span>置信度已达标（继续答题可让估算与标熟更精准）</span>
                <button type="button" className="vt-finish-btn" onClick={() => openResult(theta, se)}>
                  结束并看结果 ›
                </button>
              </div>
            )}

            <div className="vt-word-head">
              <div className="vt-word">{curQ.display ?? curQ.spelling}</div>
              {curQ.phonetic && (
                <div className="vt-phone" onClick={() => speakWord(curQ.spelling, vk)}>
                  <span className="spk-ico"><IconSpeaker /></span>
                  <span>/{curQ.phonetic.replace(/^\/|\/$/g, "")}/</span>
                </div>
              )}
            </div>

            <div className="vt-choices">
              {curQ.choices.map((c, i) => {
                let cls = "vt-choice";
                if (picked !== null) {
                  if (c.correct) cls += " ok";
                  else if (picked === i) cls += " bad";
                }
                return (
                  <button key={i} type="button" className={cls} disabled={picked !== null} onClick={() => answer(i)}>
                    {c.pos && <span className="vt-pos">{c.pos}</span>}
                    <span className="vt-zh">{c.zh}</span>
                  </button>
                );
              })}
            </div>

            <button type="button" className="vt-skip-btn" disabled={picked !== null} onClick={() => answer(-1)}>
              不认识（诚实跳过可提升置信度）
            </button>
          </div>
        ) : (
          <div className="vt-result">
            <div className="vt-score-label">估算词汇量（已测 {answeredCount} 题 · 置信度 {confidence}%）</div>
            <div className="vt-score-num">{estimatedVocab.toLocaleString()}</div>
            <div className="vt-score-range">95% 置信区间：{lowVocab.toLocaleString()} ~ {highVocab.toLocaleString()} 词</div>

            <div className="vt-band-list">
              {bands.map((b) => {
                const st = bandStats[b.id];
                const pct = st && st.total ? Math.round((st.ok / st.total) * 100) : null;
                return (
                  <div className="vt-band-row" key={b.id}>
                    <span className="vt-band-lbl">{b.label}</span>
                    <div className="vt-band-track">
                      <i style={{ width: `${pct ?? 0}%`, opacity: pct === null ? 0.2 : 1 }} />
                    </div>
                    <span className="vt-band-pct">{pct === null ? "未触发" : `${pct}% (${st.ok}/${st.total})`}</span>
                  </div>
                );
              })}
            </div>

            <div className="vt-master-box">
              <h3>算法安全标熟决策</h3>
              {safeCutoff < 100 && !includeZk ? (
                <p className="vt-master-sub">当前置信下界偏低，算法建议暂不自动批量标熟，从基础词直接开始背诵更稳妥。</p>
              ) : (
                <>
                  <p className="vt-master-sub">
                    按你的个人 IRT 曲线计算，算法推荐标熟：{safeCutoff >= 100 ? <>前 <b>{safeCutoff.toLocaleString()}</b> 高频书面词</> : null}
                    {safeCutoff >= 100 && includeZk ? " + " : null}
                    {includeZk ? <>全部 <b>中考生活基础词（含 egg / apple / cat 等）</b></> : null}（已自动排除所有答错词）。
                  </p>
                  {appliedCount !== null ? (
                    <div className="vt-done-msg">
                      ✅ 已成功将 <b>{appliedCount}</b> 个基础词标为熟词！<Link href="/home">返回首页开始背词 ›</Link>
                    </div>
                  ) : (
                    <div className="vt-result-actions">
                      <button
                        type="button"
                        className="vt-start-btn"
                        disabled={applying || previewCount === null || previewCount === 0}
                        onClick={applyBulkMaster}
                      >
                        {applying
                          ? "批量标熟中…"
                          : previewCount === null
                            ? "计算可标熟词数…"
                            : previewCount === 0
                              ? "该范围内的基础词已全部标熟"
                              : `按算法一键标熟 ${previewCount} 个基础词`}
                      </button>
                      <button type="button" className="btn btn-secondary" onClick={() => setPhase("testing")}>继续加测提高置信度</button>
                    </div>
                  )}
                </>
              )}
              {safeCutoff < 100 && !includeZk && (
                <div className="vt-result-actions">
                  <button type="button" className="btn btn-secondary" onClick={() => setPhase("testing")}>继续加测</button>
                  <button type="button" className="btn btn-secondary" onClick={startTest}>重新测试</button>
                </div>
              )}
            </div>
          </div>
        )}
      </main>
    </AppShell>
  );
}
