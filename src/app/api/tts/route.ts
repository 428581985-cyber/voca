import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { NextResponse } from "next/server";
import { synthesizeEdge } from "@/lib/tts/edge";

const CACHE_DIR = path.join(process.cwd(), "storage", "audio", "tts-cache");
const memCache = new Map<string, Uint8Array>();
const MAX_MEM = 500;
let dirReady = false;

const EDGE_VOICE: Record<string, string> = {
  us_female: "en-US-JennyNeural",
  us_male: "en-US-GuyNeural",
  uk_female: "en-GB-SoniaNeural",
  uk_male: "en-GB-RyanNeural",
};

function mp3Response(buf: Uint8Array) {
  return new NextResponse(new Uint8Array(buf), {
    status: 200,
    headers: {
      "Content-Type": "audio/mpeg",
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });
}

function putMem(key: string, buf: Uint8Array) {
  memCache.set(key, buf);
  if (memCache.size > MAX_MEM) {
    const first = memCache.keys().next().value;
    if (first) memCache.delete(first);
  }
}

async function saveDisk(filePath: string, arr: Uint8Array) {
  if (!dirReady) {
    await mkdir(CACHE_DIR, { recursive: true }).catch(() => {});
    dirReady = true;
  }
  writeFile(filePath, arr).catch(() => {});
}

async function fetchYoudao(raw: string, accent: "us" | "uk"): Promise<Uint8Array | null> {
  const type = accent === "uk" ? 1 : 2;
  const target = `https://dict.youdao.com/dictvoice?audio=${encodeURIComponent(raw)}&type=${type}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4500);
  try {
    const res = await fetch(target, {
      signal: ctrl.signal,
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
    });
    if (!res.ok) return null;
    const arr = new Uint8Array(await res.arrayBuffer());
    return arr.byteLength >= 200 ? arr : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 极速英语发音代理（内存 + 本地磁盘二级缓存）：
 * - kind=word：优先拉取有道词典真人 MP3（自然且极小）
 * - kind=sentence：优先用微软 Edge 神经网络语音（JennyNeural/SoniaNeural 等，接近真人语调，彻底消除人机味），失败时回退有道
 */
export async function GET(req: Request) {
  const u = new URL(req.url);
  const raw = (u.searchParams.get("t") ?? "").trim().replace(/\s+/g, " ");
  if (!raw || raw.length > 320) return NextResponse.json({ error: "invalid text" }, { status: 400 });
  const accent: "us" | "uk" = u.searchParams.get("accent") === "uk" ? "uk" : "us";
  const voice: "female" | "male" = u.searchParams.get("voice") === "male" ? "male" : "female";
  const kind: "word" | "sentence" = u.searchParams.get("kind") === "sentence" || raw.includes(" ") ? "sentence" : "word";
  const key = kind === "sentence" ? `edge:${accent}_${voice}:${raw.toLowerCase()}` : `yd:${accent}:${raw.toLowerCase()}`;

  const hit = memCache.get(key);
  if (hit) return mp3Response(hit);

  const hash = createHash("sha1").update(key).digest("hex");
  const filePath = path.join(CACHE_DIR, `${hash}.mp3`);
  try {
    const disk = await readFile(filePath);
    if (disk.byteLength > 200) {
      putMem(key, disk);
      return mp3Response(disk);
    }
  } catch {
    // 磁盘未命中
  }

  let arr: Uint8Array | null = null;
  const edgeVoice = EDGE_VOICE[`${accent}_${voice}`] ?? EDGE_VOICE.us_female;
  if (kind === "sentence") {
    try {
      const buf = await synthesizeEdge(raw, edgeVoice, "-4%", 3, true);
      if (buf.byteLength >= 200) arr = new Uint8Array(buf);
    } catch {
      // Edge 临时不可用时静默回退有道
    }
  } else {
    // 单词统一小写请求有道，避免 Boston 等首字母大写词命中异常旧版音频；
    // 若命中异常 ID3v2.3 旧剪辑或超大异常文件（>28KB），自动回退 Edge 神经网络标准发音
    const yd = await fetchYoudao(raw.toLowerCase(), accent);
    const isLegacyWeird = yd != null && (
      (yd[0] === 0x49 && yd[1] === 0x44 && yd[2] === 0x33 && yd[3] === 0x03) ||
      yd.byteLength > 28000
    );
    if (yd && !isLegacyWeird) {
      arr = yd;
    } else {
      try {
        const buf = await synthesizeEdge(raw, edgeVoice, "-4%", 2, true);
        if (buf.byteLength >= 200) arr = new Uint8Array(buf);
      } catch {
        // Edge 失败时再退回有道原结果
      }
      if (!arr) arr = yd;
    }
  }
  if (!arr) arr = await fetchYoudao(kind === "word" ? raw.toLowerCase() : raw, accent);
  if (!arr) return NextResponse.json({ error: "tts fetch failed" }, { status: 502 });

  putMem(key, arr);
  saveDisk(filePath, arr).catch(() => {});
  return mp3Response(arr);
}
