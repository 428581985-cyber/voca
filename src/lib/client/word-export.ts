"use client";

export type ExportWordItem = {
  spelling: string;
  display?: string | null;
  phonetic?: string | null;
  pos?: string | null;
  def?: string | null;
  exampleEn?: string | null;
  exampleZh?: string | null;
  status?: string | null;
  stability?: number | null;
  difficulty?: number | null;
  lapses?: number | null;
  isLeech?: boolean;
};

export type ExportMode = "en2zh" | "zh2en" | "both";
export type ExportColumns = 1 | 2;
export type ImageTheme = "print" | "paper";

export type ExportOptions = {
  title: string;
  mode: ExportMode;
  columns?: ExportColumns;
  showPhonetic?: boolean;
  includeAnswerKey?: boolean;
  imageTheme?: ImageTheme;
};

const labels = {
  en2zh: "英译中默写表",
  zh2en: "中译英默写表",
  both: "完整对照词表",
};
const answerLabel = "参考答案（按题目顺序）";

function metadata(opts: ExportOptions) {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const title = opts.title.trim() || "词表";
  const safe = title.replace(/[<>:"/\\|?*\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, "_");
  const name = Array.from(safe).slice(0, 72).join("").replace(/^[. ]+|[. ]+$/g, "") || "词表";
  return { title, date, name };
}

function download(blob: Blob, filename: string) {
  const link = document.createElement("a");
  const url = URL.createObjectURL(blob);
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
}

const headword = (w: ExportWordItem) => w.display?.trim() || w.spelling;
const singleLine = (s?: string | null) => (s ?? "").replace(/\s+/g, " ").trim();
const meaning = (w: ExportWordItem) => [w.pos, w.def].filter(Boolean).join(" ");

function settings(opts: ExportOptions) {
  return {
    ...metadata(opts),
    mode: opts.mode,
    columns: opts.columns ?? 2,
    phonetic: opts.showPhonetic ?? (opts.mode !== "zh2en"),
    answers: opts.mode !== "both" && !!opts.includeAnswerKey,
    theme: opts.imageTheme ?? "print",
  };
}

type Sheet = ReturnType<typeof settings>;

function answerSheet(sheet: Sheet): Sheet {
  return { ...sheet, mode: "both", title: `「${sheet.title}」${answerLabel}`, answers: false };
}

function cells(w: ExportWordItem, sheet: Sheet) {
  return {
    prompt: sheet.mode === "zh2en" ? meaning(w) : headword(w),
    ipa: sheet.phonetic ? w.phonetic?.trim() : "",
    answer: sheet.mode === "both" ? meaning(w) : "",
  };
}

function csvCell(value?: string | number | null) {
  const s = String(value ?? "").replace(/\r\n?|\n/g, "\r\n");
  // Quoting alone doesn't prevent Excel from evaluating imported formulas.
  const prefix = typeof value === "string" && /^\s*[=+@-]/.test(s) ? "'" : "";
  return `"${prefix}${s.replace(/"/g, '""')}"`;
}

export function buildWordsCsvRows(words: ExportWordItem[], opts: ExportOptions, maxRows?: number): { headers: string[]; rows: string[][] } {
  const sheet = settings(opts);
  const items = maxRows === undefined ? words : words.slice(0, Math.max(0, maxRows));
  const both = sheet.mode === "both";
  const chinese = sheet.mode === "zh2en";
  const headers = [
    "序号", chinese ? "中文释义" : "英文", ...(sheet.phonetic ? ["音标"] : []),
    ...(both ? ["词性", "中文释义", "状态", "个人难度"] : [chinese ? "英文默写" : "中文默写"]),
  ];
  const rows = items.map((w, i) => {
    const { prompt, ipa } = cells(w, sheet);
    const row = [String(i + 1), prompt, ...(sheet.phonetic ? [ipa ?? ""] : [])];
    if (both) {
      const status = w.status === "mastered" ? "已掌握" : w.status === "learning" ? "学习中" : "新词";
      row.push(w.pos ?? "", w.def ?? "", status, String(w.difficulty ?? ""));
    } else {
      row.push("");
    }
    return row;
  });

  if (sheet.answers && items.length) {
    rows.push([], [answerLabel, ...headers.slice(1).map(() => "")]);
    rows.push(["序号", "英文", ...(sheet.phonetic ? ["音标"] : []), "中文释义"]);
    items.forEach((w, i) => {
      rows.push([String(i + 1), headword(w), ...(sheet.phonetic ? [w.phonetic ?? ""] : []), meaning(w)]);
    });
  }
  return { headers, rows };
}

export function exportWordsCsv(words: ExportWordItem[], opts: ExportOptions): void {
  const { headers, rows } = buildWordsCsvRows(words, opts);
  const lines = [headers.join(","), ...rows.map(row => row.map(csvCell).join(","))];
  download(new Blob(["\uFEFF", lines.join("\r\n"), "\r\n"], { type: "text/csv;charset=utf-8" }), metadata(opts).name + ".csv");
}

function html(value?: string | null) {
  return (value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

const printStyles = `
  @page { size: A4; margin: 12mm; }
  body { margin:0; background:#fff; color:#1f2937; font:10pt/1.3 Arial,"PingFang SC","Microsoft YaHei",sans-serif;
    overflow-wrap:anywhere; print-color-adjust:exact; -webkit-print-color-adjust:exact }
  @media screen {
    body { box-sizing:border-box; width:210mm; padding:12mm; transform-origin:top left }
    @media (max-width:793px) { body { zoom:calc(100vw / 794px) } }
    .key { margin-top:10mm }
  }
  header { display:flex; align-items:center; gap:3mm; margin-bottom:3mm; break-after:avoid }
  h1 { margin:0; font-size:15pt; line-height:1.2 }
  span { white-space:nowrap; border:1px solid #9ca3af; padding:1mm 2mm; font-size:9pt }
  aside { margin-left:auto; white-space:nowrap; text-align:right; font-size:9pt }
  table { width:100%; table-layout:fixed; border-collapse: collapse; border: 1.4px solid #1f2937 }
  th, td { border: 1px solid #9ca3af; padding:1mm 1.5mm; vertical-align:middle }
  th { background: #f3f4f6; height:5mm }
  td:nth-child(3n+1) { text-align:center; padding:0; font-size:9pt }
  th:nth-child(4), td:nth-child(4) { border-left:1.4px solid #1f2937 }
  tr { break-inside: avoid; page-break-inside: avoid }
  tbody tr { height:10.5mm }
  .wide tbody tr { height:11.5mm }
  b { font-size:11pt }
  small { display:block; color:#596575; font-size:8.5pt }
  .key { page-break-before: always; break-before:page }
`;

function pdfTable(words: ExportWordItem[], sheet: Sheet, total: number, key = false) {
  const { title, mode, columns, date } = sheet;
  const both = mode === "both";
  const cols = `<col style="width:${9 / columns}%"><col style="width:${39 / columns}%"><col style="width:${52 / columns}%">`;
  const headings = `<th>序号</th><th>${both ? "英文" : "题目"}</th><th>${both ? "中文释义" : "默写填空"}</th>`;
  const rows: string[] = [];
  // One physical row across both halves keeps wrapped definitions aligned.
  for (let i = 0; i < words.length; i += columns) {
    let row = "";
    for (let j = i; j < i + columns; j++) {
      if (!words[j]) {
        row += "<td></td><td></td><td></td>";
        continue;
      }
      const { prompt, ipa, answer } = cells(words[j], sheet);
      const question = mode === "zh2en" ? html(prompt) : `<b>${html(prompt)}</b>`;
      row += `<td>${j + 1}</td><td>${question}${ipa ? `<small>${html(ipa)}</small>` : ""}</td><td>${html(answer)}</td>`;
    }
    rows.push(`<tr>${row}</tr>`);
  }
  return `<section class="${key ? "key" : "questions"}">
    <header><h1>${html(title)}</h1><span>${labels[mode]}</span>
    <aside>${date} · 共 ${total} 词${both ? "" : `<br>得分：______ / ${total}`}</aside></header>
    <table class="${columns === 1 ? "wide" : "double"}"><colgroup>${cols.repeat(columns)}</colgroup>
    <thead><tr>${headings.repeat(columns)}</tr></thead><tbody>${rows.join("")}</tbody></table></section>`;
}

export function buildWordsPdfHtml(words: ExportWordItem[], opts: ExportOptions, preview?: boolean): string {
  const sheet = settings(opts);
  const items = preview ? words.slice(0, sheet.columns === 2 ? 16 : 10) : words;
  const key = sheet.answers && items.length ? pdfTable(items, answerSheet(sheet), words.length, true) : "";
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <title>${html(sheet.title)}</title><style>${printStyles}</style></head><body>
    ${pdfTable(items, sheet, words.length)}${key}</body></html>`;
}

export function exportWordsPdf(words: ExportWordItem[], opts: ExportOptions): void {
  const frame = document.createElement("iframe");
  frame.style.cssText = "position:fixed;left:-10000px;top:0;width:210mm;height:297mm;border:0;pointer-events:none";
  frame.setAttribute("aria-hidden", "true");
  frame.tabIndex = -1;
  frame.onload = async () => {
    const win = frame.contentWindow;
    if (!win) return frame.remove();
    frame.onload = null;
    await win.document.fonts.ready;
    win.requestAnimationFrame(() => win.requestAnimationFrame(() => {
      // Some mobile browsers return from print() while the print sheet is still open.
      const fallback = window.setTimeout(() => frame.remove(), 300_000);
      win.addEventListener("afterprint", () => {
        window.clearTimeout(fallback);
        window.setTimeout(() => frame.remove(), 1000);
      }, { once: true });
      win.print();
    }));
  };
  frame.srcdoc = buildWordsPdfHtml(words, opts);
  document.body.appendChild(frame);
}

const themes = {
  print: { background: "#ffffff", ink: "#1f2937", grid: "#cbd5e1", header: "#f3f4f6", muted: "#526174" },
  paper: { background: "#faf7f0", ink: "#2c323b", grid: "#d6cfc2", header: "#eee8dc", muted: "#635f57" },
};
const family = 'Arial, "PingFang SC", "Microsoft YaHei", sans-serif';
const scale = 2;
const rowHeight = 46;

function wrap(ctx: CanvasRenderingContext2D, text: string, maxWidth: number, limit: number) {
  const lines: string[] = [];
  let line = "";
  // Keep English words together, splitting oversized tokens and CJK by code point.
  for (const token of text.match(/[a-zA-Z0-9'’-]+|./gu) ?? []) {
    if (ctx.measureText(line + token).width <= maxWidth) {
      line += token;
      continue;
    }
    if (line) lines.push(line.trimEnd());
    line = "";
    if (lines.length === limit) break;
    for (const ch of token.trimStart()) {
      if (ctx.measureText(line + ch).width > maxWidth) {
        lines.push(line);
        line = "";
        if (lines.length === limit) break;
      }
      line += ch;
    }
    if (lines.length === limit) break;
  }
  if (lines.length === limit) {
    const last = Array.from(lines.pop()!);
    while (last.length && ctx.measureText(last.join("") + "…").width > maxWidth) last.pop();
    lines.push(last.join("") + "…");
  } else if (line) {
    lines.push(line.trimEnd());
  }
  return lines;
}

function pngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("无法生成词表图片")), "image/png");
  });
}

function drawPngPage(canvas: HTMLCanvasElement, items: ExportWordItem[], sheet: Sheet,
  total: number, start: number, preview = false) {
  const { columns, mode, title, date } = sheet;
  const theme = themes[sheet.theme];
  const width = columns === 2 ? 760 : 890;
  const margin = 28;
  const top = 92;
  const body = top + 32;
  const bottom = body + Math.ceil(items.length / columns) * rowHeight;
  const height = preview ? bottom + margin : Math.round(width * 297 / 210);
  const group = (width - margin * 2) / columns;
  const number = columns === 2 ? 34 : 54;
  const split = Math.round(group * 0.48);
  canvas.width = width * scale;
  canvas.height = height * scale;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("浏览器不支持 Canvas 2D");
  ctx.scale(scale, scale);
  ctx.textBaseline = "middle";
  ctx.fillStyle = theme.background;
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = theme.header;
  ctx.fillRect(margin, top, width - margin * 2, body - top);

  const text = (value: string, x: number, y: number, space: number, font: string,
    lines = 1, centered = false, color = theme.ink) => {
    if (!value) return;
    ctx.font = font + " " + family;
    ctx.fillStyle = color;
    ctx.textAlign = centered ? "center" : "left";
    const parts = wrap(ctx, singleLine(value), space, lines);
    parts.forEach((part, i) => ctx.fillText(part, x, y + (i - (parts.length - 1) / 2) * 18, space));
  };

  const metaX = width - margin - 215;
  text(title, margin, 35, metaX - margin - 12, "bold 23px");
  text(labels[mode], margin, 68, 200, "bold 15px");
  text(`${date}   ·   共 ${total} 词`, metaX, 35, 215, "15px");
  if (mode !== "both") text(`得分：____ / ${total}`, metaX, 68, 215, "15px");

  ctx.beginPath();
  for (let col = 0; col < columns; col++) {
    const x = margin + col * group;
    for (const offset of [number, split]) {
      ctx.moveTo(x + offset, top);
      ctx.lineTo(x + offset, bottom);
    }
    text("#", x + number / 2, top + 16, number, "bold 14px", 1, true);
    text(mode === "zh2en" ? "中文" : "英文", x + (number + split) / 2, top + 16, split - number, "bold 14px", 1, true);
    text(mode === "both" ? "中文释义" : "默写区", x + (group + split) / 2, top + 16, group - split, "bold 14px", 1, true);
  }
  for (let y = body; y < bottom; y += rowHeight) {
    ctx.moveTo(margin, y);
    ctx.lineTo(width - margin, y);
  }
  ctx.strokeStyle = theme.grid;
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.strokeStyle = theme.ink;
  ctx.lineWidth = 1.5;
  ctx.strokeRect(margin, top, width - margin * 2, bottom - top);
  if (columns === 2) {
    ctx.beginPath();
    ctx.moveTo(width / 2, top);
    ctx.lineTo(width / 2, bottom);
    ctx.stroke();
  }

  items.forEach((word, i) => {
    const x = margin + (i % columns) * group;
    const y = body + (Math.floor(i / columns) + 0.5) * rowHeight;
    const { prompt, ipa, answer } = cells(word, sheet);
    const left = x + number + 6;
    const space = split - number - 12;
    ctx.font = "13px " + family;
    ctx.fillStyle = theme.ink;
    ctx.textAlign = "center";
    ctx.fillText(String(start + i + 1), x + number / 2, y, number - 4);
    text(prompt, left, ipa ? y - 9 : y, space, mode === "zh2en" ? "14px" : "bold 16px", ipa ? 1 : 2);
    if (ipa) text(ipa, left, y + 10, space, "12px", 1, false, theme.muted);
    text(answer, x + split + 6, y, group - split - 12, "14px", 2);
  });
}

export function renderWordsPngPreview(words: ExportWordItem[], opts: ExportOptions): string {
  const canvas = document.createElement("canvas");
  const sheet = settings(opts);
  const items = words.slice(0, sheet.columns === 2 ? 16 : 10);
  try {
    drawPngPage(canvas, items, sheet, words.length, 0, true);
    if (!sheet.answers || !items.length) return canvas.toDataURL("image/png");

    const preview = document.createElement("canvas");
    preview.width = canvas.width;
    preview.height = canvas.height * 2;
    const ctx = preview.getContext("2d");
    if (!ctx) throw new Error("浏览器不支持 Canvas 2D");
    try {
      ctx.drawImage(canvas, 0, 0);
      drawPngPage(canvas, items, answerSheet(sheet), words.length, 0, true);
      ctx.drawImage(canvas, 0, canvas.height);
      return preview.toDataURL("image/png");
    } finally {
      preview.width = preview.height = 0;
    }
  } finally {
    canvas.width = canvas.height = 0;
  }
}

export async function exportWordsPng(words: ExportWordItem[], opts: ExportOptions): Promise<void> {
  const sheet = settings(opts);
  const capacity = sheet.columns === 2 ? 40 : 24;
  const pages = Math.max(1, Math.ceil(words.length / capacity));
  await document.fonts.ready;
  const canvas = document.createElement("canvas");
  try {
    for (const current of sheet.answers ? [sheet, answerSheet(sheet)] : [sheet]) {
      const base = sheet.name + (current === sheet ? "" : "-答案");
      for (let page = 0; page < pages; page++) {
        if (page || current !== sheet) await new Promise(resolve => window.setTimeout(resolve, 350));
        const start = page * capacity;
        drawPngPage(canvas, words.slice(start, start + capacity), current, words.length, start);
        download(await pngBlob(canvas), base + (pages > 1 ? `-p${page + 1}` : "") + ".png");
      }
    }
  } finally {
    canvas.width = canvas.height = 0;
  }
}
