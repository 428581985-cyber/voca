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
  wordsPerPage?: number;
  showPhonetic?: boolean;
  includeAnswerKey?: boolean;
  imageTheme?: ImageTheme;
};

const answerLabel = "参考答案（按题目顺序）";

function metadata(opts: ExportOptions) {
  const title = opts.title.trim() || "词表";
  const safe = title.replace(/[<>:"/\\|?*\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, "_");
  const name = Array.from(safe).slice(0, 72).join("").replace(/^[. ]+|[. ]+$/g, "") || "词表";
  return { title, name };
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
    capacity: Number.isFinite(opts.wordsPerPage)
      ? Math.max(10, Math.min(60, Math.round(opts.wordsPerPage!)))
      : opts.columns === 1 ? 20 : 40,
    phonetic: opts.showPhonetic ?? (opts.mode !== "zh2en"),
    answers: opts.mode !== "both" && !!opts.includeAnswerKey,
    theme: opts.imageTheme ?? "print",
  };
}

type Sheet = ReturnType<typeof settings>;

function* pages(words: ExportWordItem[], sheet: Sheet, preview = false) {
  const { capacity } = sheet;
  if (preview && sheet.answers && words.length > 0) {
    yield { items: words.slice(0, capacity), start: 0, sheet, key: false };
    yield { items: words.slice(0, capacity), start: 0, sheet: { ...sheet, mode: "both" as const, answers: false }, key: true };
    return;
  }
  let count = 0;
  for (const key of sheet.answers ? [false, true] : [false]) {
    const current: Sheet = key ? { ...sheet, mode: "both", answers: false } : sheet;
    for (let start = 0; start < words.length; start += capacity) {
      if (preview && count >= 2) return;
      yield { items: words.slice(start, start + capacity), start, sheet: current, key };
      count++;
    }
  }
}

function cleanIpa(value?: string | null) {
  const raw = singleLine(value);
  if (!raw) return "";
  const body = raw.replace(/^[/[]+|[/\]]+$/g, "").trim();
  if (!body) return "";
  const parts = body.split(/\s*(?:[,，;；ˌ]|\/\s*\/|\]\s*\[)\s*/).filter(Boolean);
  const deduped = parts.length >= 2 && parts.every(part => part === parts[0]) ? parts[0] : body;
  return `/${deduped}/`;
}

function cells(w: ExportWordItem, sheet: Sheet) {
  return {
    prompt: sheet.mode === "zh2en" ? meaning(w) : headword(w),
    ipa: sheet.phonetic ? cleanIpa(w.phonetic) : "",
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
      rows.push([String(i + 1), headword(w), ...(sheet.phonetic ? [cleanIpa(w.phonetic)] : []), meaning(w)]);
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
  @page { size:A4; margin:0 }
  body { margin:0; background:#ddd; color:#17202b; font-family:Arial,"PingFang SC","Microsoft YaHei",sans-serif }
  section { width:100%; aspect-ratio:210/297; background:white; container-type:inline-size; position:relative }
  section + section { margin-top:10px }
  @media print {
    body { background:white }
    section { width:210mm; height:296.8mm; break-inside:avoid }
    section + section { margin-top:0; break-before:page }
  }
  table { position:absolute; inset:5cqw; width:90cqw; height:131.3cqw; border-collapse:collapse; table-layout:fixed }
  td { padding:0; border:solid max(1px,.12cqw) #374151; position:relative }
  td:nth-child(4) { border-left-width:.23cqw }
  div { position:absolute; inset:0 .6cqw; display:flex; flex-direction:column; justify-content:center;
    overflow:hidden; font-size:var(--size); line-height:1.1; overflow-wrap:anywhere }
  td:nth-child(3n+1) div { inset:0; text-align:center; font-size:1.55cqw }
  span,b { display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:var(--lines); overflow:hidden }
  small { flex:none; font-size:.91em; color:#354151; white-space:nowrap; overflow:hidden; text-overflow:ellipsis }
  .inline { flex-direction:row; align-items:center; justify-content:flex-start; gap:.6cqw }
  .inline small { max-width:55% }
`;

function pdfTable(items: ExportWordItem[], sheet: Sheet, start: number) {
  const { columns, mode, capacity } = sheet;
  const rows = Math.ceil(capacity / columns);
  const cols = `<col style="width:${9 / columns}%"><col style="width:${39 / columns}%"><col style="width:${52 / columns}%">`;
  const size = rows > 48 ? 1.55 : rows > 30 ? 1.65 : 1.85;
  const lines = Math.max(1, Math.floor((131.3 / rows - .3) / (size * 1.1)));
  const tag = mode === "zh2en" ? "span" : "b";
  let body = "";
  for (let i = 0; i < rows * columns; i += columns) {
    body += "<tr>";
    for (let j = i; j < i + columns; j++) {
      if (!items[j]) {
        body += "<td></td><td></td><td></td>";
        continue;
      }
      const { prompt, ipa, answer } = cells(items[j], sheet);
      const phonetic = cleanIpa(ipa);
      const inline = phonetic && lines === 1;
      const limit = phonetic && !inline ? lines - 1 : lines;
      body += `<td><div>${start + j + 1}</div></td>
        <td><div class="${inline ? "inline" : ""}" style="--lines:${limit}"><${tag}>${html(prompt)}</${tag}>${phonetic ? `<small>${html(phonetic)}</small>` : ""}</div></td>
        <td><div><span>${html(answer)}</span></div></td>`;
    }
    body += "</tr>";
  }
  return `<section><table style="--size:${size}cqw;--lines:${lines}"><colgroup>${cols.repeat(columns)}</colgroup><tbody>${body}</tbody></table></section>`;
}

export function buildWordsPdfHtml(words: ExportWordItem[], opts: ExportOptions, preview = false): string {
  const sheet = settings(opts);
  const tables = Array.from(pages(words, sheet, preview), page => pdfTable(page.items, page.sheet, page.start));
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <title>${html(sheet.title)}</title><style>${printStyles}</style></head><body>${tables.join("")}</body></html>`;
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
  print: { background: "#ffffff", ink: "#1f2937", grid: "#374151", muted: "#526174" },
  paper: { background: "#faf7f0", ink: "#2c323b", grid: "#504c45", muted: "#635f57" },
};
const family = 'Arial, "PingFang SC", "Microsoft YaHei", sans-serif';
const scale = 2;
const width = 794;
const height = 1123;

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
  start: number) {
  const { columns, mode, capacity } = sheet;
  const theme = themes[sheet.theme];
  const margin = 40;
  const bottom = height - margin;
  const rows = Math.ceil(capacity / columns);
  const rowHeight = (bottom - margin) / rows;
  const group = (width - margin * 2) / columns;
  const number = Math.round(group * .09);
  const split = Math.round(group * 0.48);
  canvas.width = width * scale;
  canvas.height = height * scale;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("浏览器不支持 Canvas 2D");
  ctx.scale(scale, scale);
  ctx.textBaseline = "middle";
  ctx.fillStyle = theme.background;
  ctx.fillRect(0, 0, width, height);
  ctx.beginPath();
  for (let col = 0; col < columns; col++) {
    const x = margin + col * group;
    for (const offset of [number, split]) {
      ctx.moveTo(x + offset, margin);
      ctx.lineTo(x + offset, bottom);
    }
  }
  for (let row = 1; row < rows; row++) {
    const y = margin + row * rowHeight;
    ctx.moveTo(margin, y);
    ctx.lineTo(width - margin, y);
  }
  ctx.strokeStyle = theme.grid;
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.strokeStyle = theme.ink;
  ctx.lineWidth = 1.5;
  ctx.strokeRect(margin, margin, width - margin * 2, bottom - margin);
  if (columns === 2) {
    ctx.beginPath();
    ctx.moveTo(width / 2, margin);
    ctx.lineTo(width / 2, bottom);
    ctx.stroke();
  }

  items.forEach((word, i) => {
    const x = margin + (i % columns) * group;
    const y = margin + (Math.floor(i / columns) + 0.5) * rowHeight;
    const { prompt, ipa, answer } = cells(word, sheet);
    const left = x + number + 6;
    const space = split - number - 12;
    ctx.font = "13px " + family;
    ctx.fillStyle = theme.ink;
    ctx.textAlign = "center";
    ctx.fillText(String(start + i + 1), x + number / 2, y, number - 4);
    const size = rows > 48 ? 12 : rows > 30 ? 13 : 15;
    const lineHeight = size * 1.1;
    const lines = Math.max(1, Math.floor((rowHeight - 2) / lineHeight));
    const phonetic = cleanIpa(ipa);
    const stacked = phonetic && lines > 1;
    const ipaFont = Math.round(size * .91) + "px " + family;
    ctx.font = ipaFont;
    const ipaWidth = phonetic && !stacked ? Math.min(space * .55, ctx.measureText(phonetic).width) : 0;
    const drawCell = (value: string, x: number, available: number, question: boolean) => {
      const extra = question && stacked ? 1 : 0;
      ctx.textAlign = "left";
      ctx.fillStyle = theme.ink;
      ctx.font = (question && mode !== "zh2en" ? "bold " : "") + size + "px " + family;
      const parts = wrap(ctx, singleLine(value), available, lines - extra);
      const first = y - (parts.length + extra - 1) * lineHeight / 2;
      parts.forEach((part, k) => ctx.fillText(part, x, first + k * lineHeight, available));
      if (question && phonetic) {
        const offset = stacked ? 0 : Math.min(available, ctx.measureText(parts[0] ?? "").width) + 5;
        ctx.font = ipaFont;
        ctx.fillStyle = theme.muted;
        ctx.fillText(phonetic, x + offset, stacked ? first + parts.length * lineHeight : y, ipaWidth || space);
      }
    };
    drawCell(prompt, left, space - (ipaWidth ? ipaWidth + 5 : 0), true);
    if (answer) drawCell(answer, x + split + 6, group - split - 12, false);
  });
}

export function renderWordsPngPreview(words: ExportWordItem[], opts: ExportOptions): string {
  const canvas = document.createElement("canvas");
  const preview = document.createElement("canvas");
  const list = Array.from(pages(words, settings(opts), true));
  preview.width = width;
  preview.height = (height + 12) * list.length - (list.length ? 12 : 0);
  try {
    const ctx = preview.getContext("2d");
    if (!ctx) throw new Error("浏览器不支持 Canvas 2D");
    list.forEach((page, i) => {
      drawPngPage(canvas, page.items, page.sheet, page.start);
      ctx.drawImage(canvas, 0, i * (height + 12), width, height);
    });
    return preview.toDataURL("image/png");
  } finally {
    canvas.width = canvas.height = preview.width = preview.height = 0;
  }
}

export async function exportWordsPng(words: ExportWordItem[], opts: ExportOptions): Promise<void> {
  const sheet = settings(opts);
  await document.fonts.ready;
  const canvas = document.createElement("canvas");
  try {
    for (const page of pages(words, sheet)) {
      if (page.start || page.key) await new Promise(resolve => window.setTimeout(resolve, 350));
      drawPngPage(canvas, page.items, page.sheet, page.start);
      const base = sheet.name + (page.key ? "-答案" : "");
      const suffix = words.length > sheet.capacity ? `-p${page.start / sheet.capacity + 1}` : "";
      download(await pngBlob(canvas), base + suffix + ".png");
    }
  } finally {
    canvas.width = canvas.height = 0;
  }
}
