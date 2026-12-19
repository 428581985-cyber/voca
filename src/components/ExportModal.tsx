"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import Modal from "./Modal";
import { useToast } from "./Toast";
import {
  type ExportWordItem, type ExportMode, type ExportColumns, type ImageTheme, type ExportOptions,
  buildWordsPdfHtml, renderWordsPngPreview, buildWordsCsvRows,
  exportWordsCsv, exportWordsPdf, exportWordsPng,
} from "@/lib/client/word-export";

const FORMATS = [
  ["pdf", "PDF 方格表", "A4 打印填空"],
  ["png", "图片方格表", "高清 PNG"],
  ["csv", "CSV 表格", "Excel 可填"],
] as const;
const MODES: [ExportMode, string, string][] = [
  ["en2zh", "英译中", "左英文 + 右空方格"],
  ["zh2en", "中译英", "左中文 + 右空方格"],
  ["both", "完整对照", "双列完整词表"],
];
const COLUMNS: [ExportColumns, string][] = [[2, "双栏默写纸"], [1, "单栏宽格"]];
const THEMES: [ImageTheme, string][] = [["print", "纯白打印"], ["paper", "护眼纸质"]];

export default function ExportModal({ open, onClose, title, words }: {
  open: boolean;
  onClose: () => void;
  title: string;
  words: ExportWordItem[];
}) {
  const { toast } = useToast();
  const [format, setFormat] = useState<typeof FORMATS[number][0]>("pdf");
  const [mode, setMode] = useState<ExportMode>("en2zh");
  const [columns, setColumns] = useState<ExportColumns>(2);
  const [wordsPerPage, setWordsPerPage] = useState(40);
  const [theme, setTheme] = useState<ImageTheme>("print");
  const [shuffled, setShuffled] = useState(false);
  const [shuffleSeed, setShuffleSeed] = useState(0);
  const [includeAnswerKey, setIncludeAnswerKey] = useState(true);
  const [showPhonetic, setShowPhonetic] = useState(true);
  const [pngPreview, setPngPreview] = useState<{ url: string; error: string; words: ExportWordItem[]; options: ExportOptions } | null>(null);
  const [loading, setLoading] = useState(false);
  const busy = useRef(false);
  const close = () => { if (!busy.current) onClose(); };

  // Seed changes only on an explicit shuffle action; option changes keep numbering stable.
  const orderedWords = useMemo(() => {
    if (!shuffled) return words;
    const result = [...words];
    let seed = shuffleSeed;
    const random = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let n = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      n ^= n + Math.imul(n ^ (n >>> 7), 61 | n);
      return ((n ^ (n >>> 14)) >>> 0) / 4294967296;
    };
    for (let i = result.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [result[i], result[j]] = [result[j], result[i]];
    }
    return result;
  }, [words, shuffled, shuffleSeed]);
  const reshuffle = () => setShuffleSeed(seed => (seed + 1 + Math.floor(Math.random() * 0xfffffffe)) >>> 0);
  const options: ExportOptions = useMemo(() => ({
    title, mode, columns, wordsPerPage, imageTheme: theme, showPhonetic,
    includeAnswerKey: mode !== "both" && includeAnswerKey,
  }), [title, mode, columns, wordsPerPage, theme, showPhonetic, includeAnswerKey]);
  const preview = useMemo(() => {
    if (!open) return { html: "", csv: { headers: [], rows: [] }, error: "" };
    try {
      return {
        html: format === "pdf" ? buildWordsPdfHtml(orderedWords, options, true) : "",
        csv: format === "csv" ? buildWordsCsvRows(orderedWords, options) : { headers: [], rows: [] },
        error: "",
      };
    } catch (error) {
      return { html: "", csv: { headers: [], rows: [] }, error: error instanceof Error ? error.message : "预览失败，请重试" };
    }
  }, [open, format, orderedWords, options]);
  useEffect(() => {
    if (!open || format !== "png") return;
    let cancelled = false;
    const render = () => {
      if (cancelled) return;
      try {
        setPngPreview({ url: renderWordsPngPreview(orderedWords, options), error: "", words: orderedWords, options });
      } catch (error) {
        setPngPreview({ url: "", error: error instanceof Error ? error.message : "预览失败，请重试", words: orderedWords, options });
      }
    };
    void document.fonts.ready.then(render);
    return () => { cancelled = true; };
  }, [open, format, orderedWords, options]);
  const currentPng = pngPreview?.words === orderedWords && pngPreview.options === options ? pngPreview : null;

  async function handleExport() {
    if (busy.current || !orderedWords.length) return;
    busy.current = true;
    setLoading(true);
    try {
      if (format === "csv") exportWordsCsv(orderedWords, options);
      else if (format === "pdf") exportWordsPdf(orderedWords, options);
      else await exportWordsPng(orderedWords, options);
      toast(format === "pdf" ? "已打开打印窗口，可保存为 PDF" : "词表已导出");
      onClose();
    } catch (error) {
      toast(error instanceof Error ? error.message : "导出失败，请重试");
    } finally {
      busy.current = false;
      setLoading(false);
    }
  }

  const pageCount = Math.ceil(words.length / wordsPerPage) * (options.includeAnswerKey ? 2 : 1);
  const status = [
    MODES.find(([key]) => key === mode)?.[1],
    format !== "csv" ? (columns === 2 ? "双栏" : "单栏") : "CSV 表格",
    format === "png" ? THEMES.find(([key]) => key === theme)?.[1] : null,
    options.includeAnswerKey ? "含答案表" : null,
    shuffled ? "乱序" : "原顺序",
  ].filter(Boolean).join(" · ");

  return (
    <Modal open={open} onClose={close} className="exp-dialog">
      <div className="exp-shell" aria-busy={loading}>
        <div className="exp-head"><h3>方格默写词表工作台</h3><span className="exp-count">共 {words.length} 词</span></div>
        <div className="exp-body">
          <div className="exp-controls">
            <section className="exp-section" aria-label="出题模式">
              <p className="exp-lbl">出题模式</p>
              <div className="exp-pills">{MODES.map(([key, label, desc]) => (
                <button key={key} type="button" title={desc} className={"exp-pill" + (mode === key ? " on" : "")}
                  aria-pressed={mode === key} disabled={loading} onClick={() => {
                    if (mode !== key) { setMode(key); setShowPhonetic(key !== "zh2en"); }
                  }}>{label}</button>
              ))}</div>
              <p className="exp-lbl" style={{ marginTop: 8 }}>{MODES.find(([key]) => key === mode)?.[2]}</p>
            </section>
            <section className="exp-section" aria-label="导出格式">
              <p className="exp-lbl">导出格式</p>
              <div className="exp-formats cols-3">{FORMATS.map(([key, name, desc]) => (
                <button key={key} type="button" className={"exp-fmt" + (format === key ? " on" : "")}
                  aria-pressed={format === key} disabled={loading} onClick={() => setFormat(key)}>
                  <span className="exp-fmt-name">{name}</span><span className="exp-fmt-desc">{desc}</span>
                </button>
              ))}</div>
            </section>
            {format !== "csv" && <section className="exp-section" aria-label="表格排版">
              <p className="exp-lbl">表格排版 · 栏数</p>
              <div className="exp-pills">{COLUMNS.map(([key, label]) => (
                <button key={key} type="button" className={"exp-pill" + (columns === key ? " on" : "")}
                  aria-pressed={columns === key} disabled={loading} onClick={() => {
                    if (columns !== key) {
                      setColumns(key);
                      setWordsPerPage(key === 2 ? 40 : 20);
                    }
                  }}>{label}</button>
              ))}</div>
              <label className="exp-lbl" style={{ display: "flex", alignItems: "center", gap: 12, marginTop: 12 }}>
                <span style={{ whiteSpace: "nowrap" }}>每页 {wordsPerPage} 词</span>
                <input type="range" className="exp-range" min={10} max={60} step={2}
                  aria-label="每页词数" value={wordsPerPage} disabled={loading}
                  style={{ flex: 1, minWidth: 0 }} onChange={e => setWordsPerPage(Number(e.target.value))} />
              </label>
              {format === "png" && <>
                <p className="exp-lbl" style={{ marginTop: 12 }}>图片配色</p>
                <div className="exp-pills">{THEMES.map(([key, label]) => (
                  <button key={key} type="button" className={"exp-pill" + (theme === key ? " on" : "")}
                    aria-pressed={theme === key} disabled={loading} onClick={() => setTheme(key)}>{label}</button>
                ))}</div>
              </>}
            </section>}
            <section className="exp-section" aria-label="自由选项">
              <p className="exp-lbl">自由选项</p>
              <div className="exp-checks">
                <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                  <label className="exp-check"><input type="checkbox" checked={shuffled} disabled={loading} onChange={e => {
                    setShuffled(e.target.checked);
                    if (e.target.checked) reshuffle();
                  }} /><span className="exp-check-txt">打乱题目顺序</span></label>
                  {shuffled && <button type="button" className="exp-pill exp-shuffle-btn" disabled={loading} onClick={reshuffle}>换一组顺序</button>}
                </div>
                {mode !== "both" && <label className="exp-check"><input type="checkbox" checked={includeAnswerKey} disabled={loading} onChange={e => setIncludeAnswerKey(e.target.checked)} /><span className="exp-check-txt">附带同序参考答案表</span></label>}
                <label className="exp-check"><input type="checkbox" checked={showPhonetic} disabled={loading} onChange={e => setShowPhonetic(e.target.checked)} /><span className="exp-check-txt">显示音标</span></label>
              </div>
            </section>
          </div>
          <section className="exp-preview" aria-label="导出预览">
            <div className="exp-preview-bar"><strong>实时预览</strong><span>{status}</span></div>
            <p className="exp-lbl">{title} · 共 {words.length} 词{format !== "csv" && <>
              {" · 共 "}{pageCount} 页{options.includeAnswerKey && "（含答案）"}{pageCount > 2 && " · 预览前两页"}
            </>}</p>
            {!words.length ? <p role="status">暂无可导出的词条</p> : preview.error ? <p role="alert">{preview.error}</p> : <>
              {format === "pdf" && <iframe className="exp-pdf-frame" title="PDF 方格表预览" sandbox="" srcDoc={preview.html} />}
              {format === "png" && (currentPng?.error ? <p role="alert">{currentPng.error}</p> : currentPng?.url
                ? <div style={{ overflowY: "auto", minHeight: 0, maxHeight: "65vh" }}>
                  <img className="exp-png-img" style={{ height: "auto", maxHeight: "none" }} src={currentPng.url} alt="图片方格表预览" />
                </div> : <p role="status">正在生成预览…</p>)}
              {format === "csv" && <div className="exp-csv-wrap"><table className="exp-csv-table">
                <thead><tr>{preview.csv.headers.map((header, i) => <th key={i} scope="col">{header}</th>)}</tr></thead>
                <tbody>{preview.csv.rows.map((row, i) => <tr key={i}>{row.map((cell, j) => <td key={j}>{cell}</td>)}</tr>)}</tbody>
              </table></div>}
            </>}
          </section>
        </div>
        <div className="exp-foot">
          <button type="button" className="btn btn-secondary" disabled={loading} onClick={close}>取消</button>
          <button type="button" className="btn btn-primary" disabled={loading || !words.length} onClick={handleExport}>{loading ? "导出中…" : "立即导出"}</button>
        </div>
      </div>
    </Modal>
  );
}
