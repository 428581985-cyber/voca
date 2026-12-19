"use client";
import "./export-modal.css";
import { useEffect, useMemo, useRef, useState } from "react";
import Modal from "./Modal";
import { useToast } from "./Toast";
import {
  type ExportWordItem, type PdfTemplate, type ImageTheme, type ExportOptions,
  buildWordsPdfHtml, renderWordsPngPreview, buildWordsCsvRows, buildWordsTsvPreview,
  exportWordsCsv, exportWordsTsv, exportWordsPdf, exportWordsPng,
} from "@/lib/client/word-export";

const FORMATS = [
  ["pdf", "PDF 打印词表", "A4 矢量排版"],
  ["png", "高清图片词表", "PNG 长图"],
  ["csv", "Excel / CSV 表格", "含状态与难度"],
  ["tsv", "Anki 文本", "制表符导入"],
] as const;
const TEMPLATES: [PdfTemplate, string][] = [
  ["standard", "标准双栏"], ["dictation-en", "默写英文"],
  ["dictation-zh", "默写中文"], ["study", "精学单栏"],
];
const THEMES: [ImageTheme, string][] = [["dark", "暗夜翡翠"], ["paper", "纸质护眼"]];

export default function ExportModal({ open, onClose, title, words }: {
  open: boolean;
  onClose: () => void;
  title: string;
  words: ExportWordItem[];
}) {
  const { toast } = useToast();
  const [format, setFormat] = useState<typeof FORMATS[number][0]>("pdf");
  const [template, setTemplate] = useState<PdfTemplate>("standard");
  const [theme, setTheme] = useState<ImageTheme>("dark");
  const [showDifficulty, setShowDifficulty] = useState(true);
  const [showPhonetic, setShowPhonetic] = useState(true);
  const [showExample, setShowExample] = useState(false);
  const [pngUrl, setPngUrl] = useState("");
  const [previewError, setPreviewError] = useState("");
  const [loading, setLoading] = useState(false);
  const busy = useRef(false);
  const close = () => { if (!busy.current) onClose(); };

  const options: ExportOptions = useMemo(() => ({
    title, pdfTemplate: template, imageTheme: theme, showDifficulty, showPhonetic, showExample,
  }), [title, template, theme, showDifficulty, showPhonetic, showExample]);
  const pdfHtml = useMemo(() => open && format === "pdf"
    ? buildWordsPdfHtml(words.slice(0, 12), options) : "", [open, format, words, options]);
  const csv = useMemo(() => open && format === "csv"
    ? buildWordsCsvRows(words, options) : { headers: [], rows: [] }, [open, format, words, options]);
  const tsv = useMemo(() => open && format === "tsv"
    ? buildWordsTsvPreview(words, options) : "", [open, format, words, options]);
  useEffect(() => {
    if (!open || format !== "png") return;
    let cancelled = false;
    const render = () => {
      if (cancelled) return;
      try {
        setPngUrl(renderWordsPngPreview(words, options));
        setPreviewError("");
      } catch (error) {
        setPngUrl("");
        setPreviewError(error instanceof Error ? error.message : "预览失败");
      }
    };
    render();
    void document.fonts.ready.then(render);
    return () => { cancelled = true; };
  }, [open, format, words, options]);

  async function handleExport() {
    if (busy.current || !words.length) return;
    busy.current = true;
    setLoading(true);
    try {
      if (format === "csv") exportWordsCsv(words, options);
      else if (format === "tsv") exportWordsTsv(words, options);
      else if (format === "pdf") exportWordsPdf(words, options);
      else await exportWordsPng(words, options);
      toast(format === "pdf" ? "已打开打印词表，可保存为 PDF" : "词表已导出");
      onClose();
    } catch (error) {
      toast(error instanceof Error ? error.message : "导出失败，请重试");
    } finally {
      busy.current = false;
      setLoading(false);
    }
  }

  return (
    <Modal open={open} onClose={close}>
      <div className="exp-shell exp-modal" aria-busy={loading}>
        <div className="exp-head"><h3>{title}</h3><span className="exp-count">共 {words.length} 词</span></div>
        <div className="exp-body">
          <div className="exp-controls">
        <section className="exp-section" aria-label="导出格式">
          <p className="exp-lbl">导出格式</p>
          <div className="exp-formats">
            {FORMATS.map(([key, name, desc]) => (
              <button key={key} type="button" className={"exp-fmt" + (format === key ? " on" : "")}
                aria-pressed={format === key} disabled={loading} onClick={() => setFormat(key)}>
                <span className="exp-fmt-name">{name}</span><span className="exp-fmt-desc">{desc}</span>
              </button>
            ))}
          </div>
        </section>
        {format === "pdf" && (
          <section className="exp-section" aria-label="打印模板">
            <p className="exp-lbl">打印模板</p>
            <div className="exp-pills">{TEMPLATES.map(([key, label]) => (
              <button key={key} type="button" className={"exp-pill" + (template === key ? " on" : "")}
                aria-pressed={template === key} disabled={loading} onClick={() => setTemplate(key)}>{label}</button>
            ))}</div>
          </section>
        )}
        {format === "png" && (
          <section className="exp-section" aria-label="配色主题">
            <p className="exp-lbl">配色主题</p>
            <div className="exp-pills">{THEMES.map(([key, label]) => (
              <button key={key} type="button" className={"exp-pill" + (theme === key ? " on" : "")}
                aria-pressed={theme === key} disabled={loading} onClick={() => setTheme(key)}>{label}</button>
            ))}</div>
          </section>
        )}
        {(format === "pdf" || format === "png") && (
          <section className="exp-section" aria-label="附加项">
            <p className="exp-lbl">附加项</p>
            <div className="exp-checks">
              <label className="exp-check"><input type="checkbox" checked={showDifficulty} disabled={loading} onChange={(e) => setShowDifficulty(e.target.checked)} /><span className="exp-check-txt">显示难度标</span></label>
              <label className="exp-check"><input type="checkbox" checked={showPhonetic} disabled={loading} onChange={(e) => setShowPhonetic(e.target.checked)} /><span className="exp-check-txt">显示音标</span></label>
              <label className="exp-check"><input type="checkbox" checked={showExample} disabled={loading} onChange={(e) => setShowExample(e.target.checked)} /><span className="exp-check-txt">显示例句</span></label>
            </div>
          </section>
        )}
          </div>
          <section className="exp-preview" aria-label="导出预览">
            <div className="exp-preview-bar"><strong>实时预览</strong><span>
              展示前 {Math.min(words.length, format === "pdf" ? 12 : format === "png" ? 10 : format === "csv" ? 6 : 8)} 词效果
            </span></div>
            {format === "pdf" && <iframe className="exp-pdf-frame" title="PDF 预览" sandbox="" srcDoc={pdfHtml} />}
            {format === "png" && (previewError ? <p role="alert">{previewError}</p> :
              pngUrl ? <img className="exp-png-img" src={pngUrl} alt="图片预览" /> : <p>正在生成预览…</p>)}
            {format === "csv" && <table className="exp-csv-table">
              <thead><tr>{csv.headers.map((header, i) => <th key={i} scope="col">{header}</th>)}</tr></thead>
              <tbody>{csv.rows.map((row, i) => <tr key={i}>{row.map((cell, j) => <td key={j}>{cell}</td>)}</tr>)}</tbody>
            </table>}
            {format === "tsv" && <pre className="exp-tsv-pre">{tsv}</pre>}
          </section>
        </div>
        <div className="exp-foot">
          <button type="button" className="btn btn-secondary" disabled={loading} onClick={close}>取消</button>
          <button type="button" className="btn btn-primary" disabled={loading || !words.length} onClick={handleExport}>
            {loading ? "导出中…" : "立即导出"}
          </button>
        </div>
      </div>
    </Modal>
  );
}
