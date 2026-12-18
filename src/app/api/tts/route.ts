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

/** 已知有道词典发音剪辑异常的极少数单词黑名单（仅这些词切 Edge 神经网络语音，其余单词全部保持有道真人声线） */
const YOUDAO_BAD_WORDS = new Set(["boston"]);

/**
 * 极速英语发音代理（内存 + 本地磁盘二级缓存）：
 * - kind=word：全部统一优先走有道词典真人发音（自然好听，仅黑名单或有道失败时回退 Edge）
 * - kind=sentence：优先用微软 Edge 神经网络语音（JennyNeural / SoniaNeural 等），失败时回退有道
 */
export async function GET(req: Request) {
  const u = new URL(req.url);
  const raw = (u.searchParams.get("t") ?? "").trim().replace(/\s+/g, " ");
  if (!raw || raw.length > 320) return NextResponse.json({ error: "invalid text" }, { status: 400 });
  const accent: "us" | "uk" = u.searchParams.get("accent") === "uk" ? "uk" : "us";
  const voice: "female" | "male" = u.searchParams.get("voice") === "male" ? "male" : "female";
  const kind: "word" | "sentence" = u.searchParams.get("kind") === "sentence" || raw.includes(" ") ? "sentence" : "word";
  const lower = raw.toLowerCase();
  const key = kind === "sentence" ? `edge:${accent}_${voice}:${lower}` : `yd3:${accent}:${lower}`;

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
  if (kind === "sentence" || YOUDAO_BAD_WORDS.has(lower)) {
    try {
      const buf = await synthesizeEdge(kind === "word" ? lower : raw, edgeVoice, "-4%", 3, true);
      if (buf.byteLength >= 200) arr = new Uint8Array(buf);
    } catch {
      // Edge 临时不可用时静默回退有道
    }
  } else {
    arr = await fetchYoudao(lower, accent);
    if (!arr) {
      try {
        const buf = await synthesizeEdge(lower, edgeVoice, "-4%", 2, true);
        if (buf.byteLength >= 200) arr = new Uint8Array(buf);
      } catch {
        // ignore
      }
    }
  }
  if (!arr) arr = await fetchYoudao(kind === "word" ? lower : raw, accent);
  if (!arr) return NextResponse.json({ error: "tts fetch failed" }, { status: 502 });

  putMem(key, arr);
  saveDisk(filePath, arr).catch(() => {});
  return mp3Response(arr);
}
