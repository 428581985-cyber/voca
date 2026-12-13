"use client";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import AppShell from "@/components/AppShell";
import { useToast } from "@/components/Toast";
import QuotaFull, { useBookQuota } from "@/components/QuotaFull";
import { api } from "@/lib/client/api";
import { parseImportText, type ImportRow } from "@/lib/words";
import { quotaFull } from "@/lib/wordbook-quota";
import "./import.css";

const LABEL: Record<ImportRow["status"], React.ReactNode> = {
  ok: <span className="tag tag-learning">可导入</span>,
  dup: <span className="tag tag-danger">重复</span>,
  empty: <span className="tag tag-new">空行</span>,
  bad: <span className="tag tag-danger">非英文</span>,
};

type ImportMode = "book" | "mastered";

/** 导入生词本（新建自定义词库）或导入熟词库（批量标为已掌握），支持 .txt / .csv 上传及直接粘贴 */
export default function ImportPage() {
  const router = useRouter();
  const { toast } = useToast();
  const [mode, setMode] = useState<ImportMode>("book");
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [fileName, setFileName] = useState("");
  const [pasteText, setPasteText] = useState("");
  const [parsed, setParsed] = useState<ReturnType<typeof parseImportText> | null>(null);
  const [name, setName] = useState("");
  const [maxBook, setMaxBook] = useState(5000);
  const [result, setResult] = useState<{ bookId?: string; total: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const quota = useBookQuota();

  const blocked = mode === "book" && !!quota && quotaFull(quota) && step !== 3;
  const maxWords = mode === "mastered" ? 20_000 : maxBook;

  useEffect(() => {
    api<{ importMaxWords: number }>("/api/config/public").then((c) => setMaxBook(c.importMaxWords)).catch(() => {});
  }, []);

  function switchMode(next: ImportMode) {
    if (next === mode) return;
    setMode(next);
    setStep(1);
    setParsed(null);
    setResult(null);
  }

  function handleFile(f: File) {
    if (f.size > 5 * 1024 * 1024) { toast("文件超过 5 MB"); return; }
    if (!/\.(txt|csv)$/i.test(f.name)) { toast("支持 .txt 或 .csv 文本文件"); return; }
    const rd = new FileReader();
    rd.onload = () => {
      setParsed(parseImportText(String(rd.result)));
      setFileName(f.name);
      setName(f.name.replace(/\.[^.]+$/, "").slice(0, 30));
      setStep(2);
    };
    rd.readAsText(f, "utf-8");
  }

  function handlePaste() {
    if (!pasteText.trim()) { toast("请先粘贴单词列表"); return; }
    setParsed(parseImportText(pasteText));
    setFileName("直接粘贴的词表");
    setName(mode === "book" ? "不背单词生词本" : "熟词库");
    setStep(2);
  }

  async function start() {
    if (!parsed) return;
    setBusy(true);
    try {
      if (mode === "mastered") {
        const r = await api<{ imported: number }>("/api/import/mastered", {
          method: "POST",
          json: { words: parsed.words },
        });
        setResult({ total: r.imported });
      } else {
        const r = await api<{ wordbookId: string; imported: number }>("/api/import", {
          method: "POST",
          json: { name: name.trim() || "导入的生词本", words: parsed.words },
        });
        setResult({ bookId: r.wordbookId, total: r.imported });
      }
      setStep(3);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const over = !!parsed && parsed.ok > maxWords;

  return (
    <AppShell nav="books">
      <main className="page narrow">
        <Link className="back" href="/wordbooks">‹ 词库</Link>
        <div className="page-head mt-8">
          <div>
            <h1 className="page-title">导入词表</h1>
            <p className="page-sub">兼容不背单词 / 欧路 / 墨墨导出的 .txt / .csv，支持上传文件或直接粘贴</p>
          </div>
        </div>

        <div className="import-mode-tabs">
          <button type="button" className={mode === "book" ? "active" : ""} onClick={() => switchMode("book")}>
            导入生词本（新建词库）
          </button>
          <button type="button" className={mode === "mastered" ? "active" : ""} onClick={() => switchMode("mastered")}>
            导入熟词库（批量标熟）
          </button>
        </div>

        {blocked && quota ? <QuotaFull max={quota.max} /> : (
          <>
            <div className="steps">
              <span className={step === 1 ? "on" : "done"}>1 选择或粘贴</span>
              <span className={step === 2 ? "on" : step > 2 ? "done" : ""}>2 预览确认</span>
              <span className={step === 3 ? "on" : ""}>3 完成</span>
            </div>

            {step === 1 && (
              <>
                <div
                  className="drop"
                  onClick={() => fileRef.current?.click()}
                  onDragOver={(e) => { e.preventDefault(); e.currentTarget.classList.add("over"); }}
                  onDragLeave={(e) => e.currentTarget.classList.remove("over")}
                  onDrop={(e) => { e.preventDefault(); e.currentTarget.classList.remove("over"); const f = e.dataTransfer.files[0]; if (f) handleFile(f); }}
                >
                  <div className="icon">{mode === "mastered" ? "✅" : "📄"}</div>
                  <b>点击选择 .txt / .csv 文件，或拖拽到此处</b>
                  <p>
                    {mode === "mastered"
                      ? `批量标为已掌握，不再作为新词出现 · 最多 ${maxWords} 词`
                      : `导入为我的自定义词库 · 最多 ${maxWords} 词`}
                  </p>
                  <input
                    ref={fileRef}
                    type="file"
                    accept=".txt,.csv,text/plain,text/csv"
                    hidden
                    onChange={(e) => { const f = e.target.files?.[0]; if (f) handleFile(f); e.target.value = ""; }}
                  />
                </div>

                <div className="import-paste-box">
                  <label className="import-paste-label">或者直接粘贴单词列表（每行一个，带序号、音标、中文释义都会自动提取）</label>
                  <textarea
                    className="import-textarea"
                    rows={6}
                    placeholder={"abandon\n1. resilient /rɪˈzɪliənt/ adj. 有韧性的\npragmatic, adj. 务实的"}
                    value={pasteText}
                    onChange={(e) => setPasteText(e.target.value)}
                  />
                  <div className="btn-row mt-12">
                    <button type="button" className="btn btn-primary" onClick={handlePaste}>解析并预览</button>
                  </div>
                </div>
              </>
            )}

            {step === 2 && parsed && (
              <>
                <div className="flex between wrap">
                  <span className="file-chip">{mode === "mastered" ? "✅" : "📄"} {fileName}</span>
                  <a href="#" className="small" onClick={(e) => { e.preventDefault(); setStep(1); }}>重新选择</a>
                </div>
                <div className="stats mt-16" style={{ borderTop: "1px solid var(--border)", borderBottom: "1px solid var(--border)", padding: "4px 0" }}>
                  <div className="stat ok"><b>{parsed.ok}</b><span>{mode === "mastered" ? "将标为熟词" : "可导入词条"}</span></div>
                  <div className="stat"><b>{parsed.skipped}</b><span>跳过（重复 / 空行 / 非英文）</span></div>
                </div>
                {over && <div className="err-msg mt-12">超过单次 {maxWords} 词上限，请拆分后再导入。</div>}
                {mode === "book" && (
                  <div className="field mt-16">
                    <label>词库名称</label>
                    <input className="input" value={name} onChange={(e) => setName(e.target.value)} maxLength={30} />
                  </div>
                )}
                <div className="field mt-16" style={{ marginBottom: 0 }}>
                  <label className="flex between">
                    预览
                    <span className="faint" style={{ fontWeight: 400 }}>
                      {parsed.rows.length > 10 ? `仅显示前 10 行，共 ${parsed.rows.length} 行` : `共 ${parsed.rows.length} 行`}
                    </span>
                  </label>
                  <div style={{ overflowX: "auto" }}>
                    <table className="preview-table">
                      <thead><tr><th>#</th><th>提取单词</th><th>处理</th></tr></thead>
                      <tbody>
                        {parsed.rows.slice(0, 10).map((r) => (
                          <tr key={r.n}>
                            <td className="n">{r.n}</td>
                            <td className={r.status === "ok" ? "" : "skip"}>{r.word || r.raw || "（空行）"}</td>
                            <td>{LABEL[r.status]}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
                <div className="btn-row mt-16">
                  <button className="btn btn-secondary" onClick={() => setStep(1)}>上一步</button>
                  <button className="btn btn-primary" disabled={busy || over || !parsed.ok} onClick={start}>
                    {busy ? "处理中…" : mode === "mastered" ? `确认标熟 ${parsed.ok} 词` : `确认导入 ${parsed.ok} 词`}
                  </button>
                </div>
              </>
            )}

            {step === 3 && result && (
              <div className="center" style={{ padding: "24px 0" }}>
                <div style={{ fontSize: 40 }}>{mode === "mastered" ? "✅" : "🎉"}</div>
                <h3 style={{ margin: "8px 0 4px" }}>{mode === "mastered" ? "熟词库导入完成" : "生词本导入完成"}</h3>
                <p className="muted">
                  {mode === "mastered" ? (
                    <>已将 <b style={{ color: "var(--ok)" }}>{result.total}</b> 个词标为已掌握（跳过 <b>{parsed?.skipped ?? 0}</b> 条），背词时将不再作为新词出现</>
                  ) : (
                    <>成功导入 <b style={{ color: "var(--ok)" }}>{result.total}</b> 条 / 跳过 <b>{parsed?.skipped ?? 0}</b> 条 · 已自动匹配词典音标与释义</>
                  )}
                </p>
                <div className="btn-row mt-16">
                  {mode === "book" && result.bookId ? (
                    <>
                      <Link className="btn btn-secondary" href={`/wordbooks/${result.bookId}`}>查看词库</Link>
                      <button
                        className="btn btn-primary"
                        onClick={async () => {
                          await api("/api/wordbooks/current", { method: "PUT", json: { wordbookId: result.bookId } });
                          toast("已设为当前学习词库");
                          router.push("/home");
                        }}
                      >设为当前学习并开始</button>
                    </>
                  ) : (
                    <>
                      <button className="btn btn-secondary" onClick={() => { setStep(1); setParsed(null); setPasteText(""); }}>继续导入</button>
                      <Link className="btn btn-primary" href="/home">返回首页开始背词</Link>
                    </>
                  )}
                </div>
              </div>
            )}
          </>
        )}
      </main>
    </AppShell>
  );
}
