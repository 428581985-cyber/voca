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

export type PdfTemplate = "standard" | "dictation-en" | "dictation-zh" | "study";
export type ImageTheme = "dark" | "paper";

export type ExportOptions = {
  title: string;
  showPhonetic?: boolean;
  showExample?: boolean;
  showDifficulty?: boolean;
  pdfTemplate?: PdfTemplate;
  imageTheme?: ImageTheme;
};

function metadata(opts: ExportOptions) {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const title = opts.title.trim() || "词表";
  const safe = title.replace(/[<>:"/\\|?*\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, "_");
  const name = Array.from(safe).slice(0, 72).join("").replace(/^[. ]+|[. ]+$/g, "") || "词表";
  return { title, date, base: `${name}-${date.replace(/-/g, "")}` };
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

function difficulty(w: ExportWordItem) {
  return [w.difficulty == null ? "" : `难度 ${w.difficulty.toFixed(1)}`, w.isLeech && "顽固词"]
    .filter(Boolean).join(" · ");
}

function csvCell(value?: string | number | null) {
  const s = String(value ?? "").replace(/\r\n?|\n/g, "\r\n");
  // Quoting alone doesn't prevent Excel from evaluating imported formulas.
  const prefix = typeof value === "string" && /^\s*[=+@-]/.test(s) ? "'" : "";
  return `"${prefix}${s.replace(/"/g, '""')}"`;
}

function csvData(words: ExportWordItem[]) {
  return {
    headers: ["单词", "音标", "词性", "释义", "状态", "记忆稳定性(天)", "个人难度", "遗忘次数", "例句"],
    rows: words.map(w => [
      headword(w), w.phonetic ?? "", w.pos ?? "", w.def ?? "",
      w.status === "mastered" ? "已掌握" : w.status === "learning" ? "学习中" : "新词",
      w.stability == null ? "" : String(w.stability),
      w.difficulty == null ? "" : String(w.difficulty),
      w.lapses == null ? "" : String(w.lapses),
      [w.exampleEn, w.exampleZh].filter(Boolean).join("\r\n"),
    ]),
  };
}

export function buildWordsCsvRows(words: ExportWordItem[], _opts: ExportOptions, maxRows = 6): { headers: string[]; rows: string[][] } {
  return csvData(words.slice(0, Math.max(0, maxRows)));
}

export function exportWordsCsv(words: ExportWordItem[], opts: ExportOptions): void {
  const { headers, rows } = csvData(words);
  const lines = [headers.join(","), ...rows.map(row => row.map(csvCell).join(","))];
  download(new Blob(["\uFEFF", lines.join("\r\n"), "\r\n"], { type: "text/csv;charset=utf-8" }), metadata(opts).base + ".csv");
}

function tsvText(words: ExportWordItem[]) {
  return words.map(w => singleLine(headword(w)) + "\t" +
    [w.phonetic, w.pos, w.def].map(singleLine).filter(Boolean).join(" ")).join("\r\n");
}

export function buildWordsTsvPreview(words: ExportWordItem[], _opts: ExportOptions, maxRows = 8): string {
  return tsvText(words.slice(0, Math.max(0, maxRows)));
}

export function exportWordsTsv(words: ExportWordItem[], opts: ExportOptions): void {
  download(new Blob([tsvText(words)], { type: "text/plain;charset=utf-8" }), metadata(opts).base + ".txt");
}

function html(value?: string | null) {
  return (value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

const printStyles = `
  @media screen {
    html { background:#eef0f2; }
    body { box-sizing:border-box; width:210mm; min-height:297mm; padding:14mm; background:#fff; transform-origin:top left; }
    @media (max-width:793px) { body { zoom:calc(100vw / 794px); } }
  }
  @page { size: A4; margin: 14mm; }
  body { margin:0; color:#20272b; font:10pt/1.4 Arial,"PingFang SC","Microsoft YaHei",sans-serif; overflow-wrap:anywhere }
  header { display:flex; align-items:baseline; gap:5mm; border-bottom:1.5pt solid #254e44; padding-bottom:3mm; margin-bottom:3mm }
  h1 { flex:1; font-size:16pt; line-height:1.2; margin:0 }
  strong { font-size:14pt; color:#205b4b }
  .standard { columns:2; column-gap:8mm; column-rule:0.4pt solid #ccd3d0 }
  article { display:flex; gap:2mm; padding:2mm 0; border-bottom:0.4pt solid #ccd3d0; break-inside:avoid; page-break-inside:avoid }
  aside { flex:none; width:8mm; color:#64706e; font-size:9pt; text-align:right; padding-top:0.6mm }
  section { flex:1; min-width:0 }
  b { font-size:12pt }
  small, span { color:#495957; font-size:9pt }
  small { margin-left:2mm }
  .answer { flex:1; height:9mm; border-bottom:0.8pt solid #495957 }
  .dictation article { align-items:center; gap:5mm; padding:3mm 0; border:0 }
  .dictation section { font-size:11pt }
  .study article { padding:5mm 0; font-size:12pt; line-height:1.6 }
  .study b { font-size:16pt }
  .study span { font-size:11pt }
  p { margin:2mm 0 0; color:#364947; font-size:11pt; border-left:2pt solid #adc4bc; padding-left:3mm }
`;

export function buildWordsPdfHtml(words: ExportWordItem[], opts: ExportOptions): string {
  const { title, date } = metadata(opts);
  const template = opts.pdfTemplate ?? "standard";
  const layout = template === "standard" || template === "study" ? template : "dictation";
  const line = '<div class="answer"></div>';
  const rows = words.map((w, i) => {
    const ipa = opts.showPhonetic !== false && w.phonetic ? ` <span>${html(w.phonetic)}</span>` : "";
    const front = `<b>${html(headword(w))}</b>${ipa}`;
    const back = html(meaning(w));
    const num = `<aside>${i + 1}.</aside>`;
    if (template === "dictation-en") return `<article>${num}${line}<section>${back}</section></article>`;
    if (template === "dictation-zh") return `<article>${num}<section>${front}</section>${line}</article>`;

    const tag = opts.showDifficulty && difficulty(w);
    const example = (opts.showExample ?? template === "study")
      ? [w.exampleEn, w.exampleZh].filter(Boolean).map(html).join("<br>") : "";
    return `<article>${num}<section>${front}${tag ? `<small>${html(tag)}</small>` : ""}
      <div>${back}</div>${example ? `<p>${example}</p>` : ""}</section></article>`;
  }).join("");

  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <title>${html(title)}</title><style>${printStyles}</style></head><body>
    <header><strong>Voca</strong><h1>${html(title)}</h1><span>${words.length} 词 · ${date}</span></header>
    <main class="${layout}">${rows}</main></body></html>`;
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
  dark: { background: "#0e131d", card: "#171e2b", accent: "#5ed4b5", text: "#eceef2", muted: "#adb9ca" },
  paper: { background: "#f8f6f1", card: "#ffffff", accent: "#1d7a64", text: "#1f2328", muted: "#586762" },
};
const family = 'Arial, "PingFang SC", "Microsoft YaHei", sans-serif';
const width = 760;
const scale = 2;
const headerHeight = 116;
const footerHeight = 64;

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

type TextRun = { text: string; font: string; color: string; x: number; y: number; maxWidth: number };
type Card = { height: number; runs: TextRun[] };

function layoutCard(ctx: CanvasRenderingContext2D, w: ExportWordItem, opts: ExportOptions): Card {
  const theme = themes[opts.imageTheme ?? "dark"];
  const runs: TextRun[] = [];
  function block(value: string | null | undefined, x: number, y: number, maxWidth: number,
    font: string, color: string, leading: number, limit: number) {
    if (!value) return y;
    ctx.font = font + " " + family;
    for (const text of wrap(ctx, singleLine(value), maxWidth, limit)) {
      runs.push({ text, font: ctx.font, color, x, y: y + leading / 2, maxWidth });
      y += leading;
    }
    return y;
  }

  let left = block(headword(w), 90, 14, 228, "bold 21px", theme.text, 28, 3);
  if (opts.showPhonetic !== false) left = block(w.phonetic, 90, left, 228, "16px", theme.muted, 23, 2);
  let right = block(meaning(w), 338, 14, 372, "18px", theme.text, 27, 5);
  if (opts.showDifficulty) right = block(difficulty(w), 338, right, 372, "bold 14px", theme.accent, 23, 1);
  let y = Math.max(left, right, 42);
  if (opts.showExample && (w.exampleEn || w.exampleZh)) {
    y = block(w.exampleEn, 90, y + 8, 620, "16px", theme.muted, 23, 3);
    y = block(w.exampleZh, 90, y, 620, "15px", theme.muted, 23, 3);
  }
  return { height: y + 14, runs };
}

function pngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("无法生成词表图片")), "image/png");
  });
}

function drawPngPage(canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D,
  words: ExportWordItem[], opts: ExportOptions, start: number, page: number) {
  const { title, date } = metadata(opts);
  const theme = themes[opts.imageTheme ?? "dark"];
  const cards: Card[] = [];
  let height = headerHeight + footerHeight;
  while (cards.length < 60 && start + cards.length < words.length) {
    const card = layoutCard(ctx, words[start + cards.length], opts);
    // Stay below 16 megapixels even when examples occupy multiple lines.
    if (height + card.height + 8 > 5400) break;
    cards.push(card);
    height += card.height + 8;
  }
  const end = start + cards.length;
  const multiple = page > 1 || end < words.length;
  canvas.height = height * scale;
  ctx.scale(scale, scale);
  ctx.textBaseline = "middle";
  ctx.fillStyle = theme.background;
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = theme.accent;
  ctx.fillRect(30, 31, 5, 32);
  ctx.fillStyle = theme.text;
  ctx.font = "bold 30px " + family;
  ctx.fillText(wrap(ctx, singleLine(title), 675, 1)[0] ?? "", 50, 48, 675);
  ctx.font = "16px " + family;
  ctx.fillStyle = theme.muted;
  const range = multiple ? `   /   第 ${start + 1}–${end} 词` : "";
  ctx.fillText(`${words.length} 词${range}    ·    ${date}`, 50, 86, 675);

  let y = headerHeight;
  for (const [index, card] of cards.entries()) {
    ctx.fillStyle = theme.card;
    ctx.beginPath();
    ctx.roundRect(28, y, 704, card.height, 14);
    ctx.fill();
    ctx.fillStyle = theme.accent;
    ctx.font = "bold 15px " + family;
    ctx.fillText(String(start + index + 1).padStart(2, "0"), 46, y + 28, 36);
    for (const run of card.runs) {
      ctx.font = run.font;
      ctx.fillStyle = run.color;
      ctx.fillText(run.text, run.x, y + run.y, run.maxWidth);
    }
    y += card.height + 8;
  }
  ctx.fillStyle = theme.accent;
  ctx.font = "bold 19px " + family;
  ctx.textAlign = "center";
  ctx.fillText("Voca", width / 2, height - 34);
  return { end, multiple };
}

export function renderWordsPngPreview(words: ExportWordItem[], opts: ExportOptions): string {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("浏览器不支持 Canvas 2D");
  canvas.width = width * scale;
  try {
    drawPngPage(canvas, ctx, words.slice(0, 10), opts, 0, 1);
    return canvas.toDataURL("image/png");
  } finally {
    canvas.width = canvas.height = 0;
  }
}

export async function exportWordsPng(words: ExportWordItem[], opts: ExportOptions): Promise<void> {
  const { base } = metadata(opts);
  await document.fonts.ready;
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("浏览器不支持 Canvas 2D");
  canvas.width = width * scale;
  let start = 0;
  let page = 1;
  try {
    do {
      const { end, multiple } = drawPngPage(canvas, ctx, words, opts, start, page);
      download(await pngBlob(canvas), base + (multiple ? `-p${page}` : "") + ".png");
      start = end;
      page++;
      if (start < words.length) await new Promise(resolve => window.setTimeout(resolve, 350));
    } while (start < words.length);
  } finally {
    canvas.width = canvas.height = 0;
  }
}
