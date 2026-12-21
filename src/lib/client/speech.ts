"use client";
/**
 * 发音（需求 7.1）：单词、例句与中文释义都优先播放服务端预生成 / 按需合成的音频文件（/api/audio/…），
 * 播放失败（没有文件、网络错误）再退到浏览器 Web Speech，并明确挑音色（英文段挑英文嗓子，释义挑中文嗓子）。
 * URL 由这里按文本规则拼出（单词按拼写，例句与释义按规范化文本的 SHA-1），音色名从 /api/config/public 的 ttsVoices / ttsDefVoice 取，接口不用下发。
 */
import { clipUrlPath, voiceKeyOf, playbackText, type VoiceKey } from "@/lib/tts/text";
export { voiceKeyOf, type VoiceKey };

type Outcome = "ended" | "failed" | "blocked" | "stopped";
type Kind = "word" | "sentence" | "definition";

/** 四种英文音色 + 中文音色（释义用） */
type VoiceMap = { keys: Record<string, string>; def: string };
let voicesCache: VoiceMap | null = null;
let voicesPromise: Promise<VoiceMap> | null = null;
async function voices(): Promise<VoiceMap> {
  if (voicesCache) return voicesCache;
  voicesPromise ??= fetch("/api/config/public", { credentials: "same-origin" })
    .then((r) => r.json())
    .then((d) => (voicesCache = { keys: (d?.ttsVoices as Record<string, string>) ?? {}, def: (d?.ttsDefVoice as string) ?? "" }))
    .catch(() => { voicesPromise = null; return { keys: {}, def: "" }; });
  return voicesPromise;
}

/**
 * 已知取不到音频的 URL。记时间戳而不是永久拉黑：限速 429、瞬时 5xx 之后音频往往就有了，
 * 永久标记会让整个页面生命周期都退到质量差很多的 Web Speech（审计 F045）。
 */
const MISS_TTL = 5 * 60_000;
const missing = new Map<string, number>();
const isMissing = (u: string) => { const t = missing.get(u); if (t === undefined) return false; if (Date.now() - t < MISS_TTL) return true; missing.delete(u); return false; };
const markMissing = (u: string) => missing.set(u, Date.now());
const blobCache = new Map<string, string>();
const blobInflight = new Map<string, Promise<string | null>>();
let lastAccent: "us" | "uk" = "us";
let current: HTMLAudioElement | null = null;
let speechRate = 1.15;
export function setSpeechRate(rate: number) {
  speechRate = Number.isFinite(rate) ? Math.min(1.6, Math.max(0.8, rate)) : 1.15;
}
/** 每次发起朗读递增；异步链路里发现序号变了就放弃，避免旧的朗读盖住新的 */
let seq = 0;
/** 独占的长播放（跑步模式）：这里任何一次朗读开始前先让它暂停，两路声音不叠在一起；只停朗读（stopSpeaking）不碰它 */
let exclusive: (() => void) | null = null;
export function setExclusivePlayer(pause: (() => void) | null) { exclusive = pause; }

function ttsApiUrl(kind: "word" | "sentence", text: string, key: VoiceKey): string {
  const accent: "us" | "uk" = key.startsWith("uk") ? "uk" : "us";
  const voice: "female" | "male" = key.endsWith("male") && !key.endsWith("female") ? "male" : "female";
  return `/api/tts?t=${encodeURIComponent(kind === "sentence" ? playbackText(text) : text.trim())}&accent=${accent}&voice=${voice}&kind=${kind}`;
}

function loadBlobUrl(url: string): Promise<string | null> {
  const hit = blobCache.get(url);
  if (hit) return Promise.resolve(hit);
  if (isMissing(url)) return Promise.resolve(null);
  const existing = blobInflight.get(url);
  if (existing) return existing;
  const p = fetch(url)
    .then(async (r) => {
      if (!r.ok) { markMissing(url); return null; }
      const b = await r.blob();
      if (b.size < 200) { markMissing(url); return null; }
      const obj = URL.createObjectURL(b);
      blobCache.set(url, obj);
      if (blobCache.size > 300) {
        const first = blobCache.entries().next().value;
        if (first) { blobCache.delete(first[0]); URL.revokeObjectURL(first[1]); }
      }
      return obj;
    })
    .catch(() => { markMissing(url); return null; })
    .finally(() => { blobInflight.delete(url); });
  blobInflight.set(url, p);
  return p;
}

export function prefetchWord(word: string, accent?: "us" | "uk") {
  const t = word.trim();
  if (!t) return;
  const key: VoiceKey = (accent ?? lastAccent) === "uk" ? "uk_female" : "us_female";
  loadBlobUrl(ttsApiUrl("word", t, key)).catch(() => {});
}

function stopAll() {
  if (current) { const a = current; current = null; a.pause(); }
  if (typeof speechSynthesis !== "undefined") speechSynthesis.cancel();
}
/** 开始一次新的朗读：停掉上一次与跑步模式，拿到本次序号 */
function begin(): number { stopAll(); exclusive?.(); return ++seq; }

function playBlob(blobUrl: string): Promise<Outcome> {
  return new Promise((resolve) => {
    const a = new Audio(blobUrl);
    a.playbackRate = speechRate;
    if ("preservesPitch" in a) a.preservesPitch = true;
    current = a;
    let done = false;
    const finish = (o: Outcome) => {
      if (done) return;
      done = true;
      if (current === a) current = null;
      resolve(o);
    };
    a.onended = () => finish("ended");
    a.onerror = () => finish(current === a ? "failed" : "stopped");
    a.onpause = () => { if (!a.ended && current !== a) finish("stopped"); };
    a.play().catch((e: unknown) => finish((e as { name?: string })?.name === "NotAllowedError" ? "blocked" : "failed"));
  });
}

// ---- Web Speech 兜底：等音色列表加载后按口音、性别挑英文音色，避免中文系统用中文音色念英文；释义反过来挑中文音色 ----
let voiceList: SpeechSynthesisVoice[] = [];
function loadVoices() {
  if (typeof speechSynthesis === "undefined") return;
  voiceList = speechSynthesis.getVoices();
  if (!voiceList.length) speechSynthesis.addEventListener("voiceschanged", () => { voiceList = speechSynthesis.getVoices(); }, { once: true });
}
if (typeof window !== "undefined") loadVoices();
const PREFER_LOCAL: Record<VoiceKey, string[]> = {
  us_female: ["Microsoft Zira", "Samantha", "Ava", "Allison", "Microsoft Aria", "Microsoft Jenny"],
  us_male: ["Microsoft David", "Microsoft Mark", "Alex", "Fred", "Tom"],
  uk_female: ["Microsoft Hazel", "Kate", "Serena", "Martha", "Microsoft Sonia"],
  uk_male: ["Microsoft George", "Daniel", "Arthur", "Oliver", "Microsoft Ryan"],
};
function pickVoice(key: VoiceKey): SpeechSynthesisVoice | null {
  if (!voiceList.length) loadVoices();
  const lang = key.startsWith("uk") ? "en-gb" : "en-us";
  const norm = (l: string) => l.replace("_", "-").toLowerCase();
  // 优先选纯本地语音（localService=true），彻底杜绝云端 Google US English 1~3 秒网络卡顿
  const locals = voiceList.filter((v) => v.localService);
  const pools = [locals, voiceList];
  for (const pool of pools) {
    for (const name of PREFER_LOCAL[key]) { const v = pool.find((x) => x.name.includes(name)); if (v) return v; }
    const exact = pool.find((v) => norm(v.lang) === lang);
    if (exact) return exact;
    const anyEn = pool.find((v) => norm(v.lang).startsWith("en"));
    if (anyEn) return anyEn;
  }
  return null;
}
/** 中文释义的兜底音色：优先常见的普通话嗓子，其次任意 zh 音色；一个都没有就返回 null 并只设 lang */
const PREFER_ZH = ["Microsoft Xiaoxiao", "Microsoft Yunxi", "Microsoft Huihui", "Ting-Ting", "Tingting", "Google 普通话", "Google 中文"];
function pickZhVoice(): SpeechSynthesisVoice | null {
  if (!voiceList.length) loadVoices();
  for (const name of PREFER_ZH) { const v = voiceList.find((x) => x.name.includes(name)); if (v) return v; }
  const norm = (l: string) => l.replace("_", "-").toLowerCase();
  return voiceList.find((v) => norm(v.lang) === "zh-cn") ?? voiceList.find((v) => norm(v.lang).startsWith("zh")) ?? null;
}
function tts(text: string, key: VoiceKey, rate: number, zh = false): Promise<Outcome> {
  if (typeof speechSynthesis === "undefined") return Promise.resolve("failed");
  return new Promise((resolve) => {
    // 30ms 微延迟绕过 Chromium cancel() 后紧接 speak() 吞首词的 Bug
    setTimeout(() => {
      const u = new SpeechSynthesisUtterance(text);
      const v = zh ? pickZhVoice() : pickVoice(key);
      if (v) { u.voice = v; u.lang = v.lang; } else u.lang = zh ? "zh-CN" : key.startsWith("uk") ? "en-GB" : "en-US";
      u.rate = rate * speechRate;
      let settled = false;
      const done = (o: Outcome) => { if (settled) return; settled = true; resolve(o); };
      u.onend = () => done("ended");
      u.onerror = (e) => done(e.error === "interrupted" || e.error === "canceled" ? "stopped" : "failed");
      speechSynthesis.speak(u);
    }, 30);
  });
}

/** 一段音频的访问 URL（音色名按当前配置取，取不到返回 null）；跑步模式下载片段也用它 */
export async function audioUrl(kind: Kind, text: string, key: VoiceKey): Promise<string | null> {
  const v = await voices();
  const voice = kind === "definition" ? v.def : v.keys[key];
  return voice ? `/api/audio/${clipUrlPath(kind, voice, text)}` : null;
}
const urlFor = audioUrl;

/** 播放一段：单词走有道真人 MP3，例句走微软 Edge 神经语音 MP3（均带内存 Blob 缓存 <10ms 秒响），失败才退 Web Speech */
async function speak(kind: Kind, text: string, key: VoiceKey, my: number): Promise<Outcome> {
  if (my !== seq) return "stopped";
  const accent: "us" | "uk" = key.startsWith("uk") ? "uk" : "us";
  lastAccent = accent;
  if (kind !== "definition") {
    const url = ttsApiUrl(kind, text, key);
    const blobUrl = blobCache.get(url) ?? await loadBlobUrl(url);
    if (my !== seq) return "stopped";
    if (blobUrl) {
      const r = await playBlob(blobUrl);
      if (r !== "failed") return r;
      if (my !== seq) return "stopped";
    }
  }
  return tts(text, key, 1, kind === "definition");
}

/**
 * 同词防抖：`/study` 的「听音辨义 / 盲听」卡片出现时会自动发音一次，紧接着
 * `.phonetic-row` 点击、快捷键 R、或 audio 失败回退 Web Speech 又触发一次同样的朗读，
 * 两路声音叠在一起听起来就是「发音两次」。同一个词在 250ms 内重复触发直接忽略。
 */
const DEDUPE_MS = 250;
let lastSpeak: { key: string; at: number } | null = null;
function shouldSkipDup(kind: Kind, word: string, key: VoiceKey): boolean {
  const sig = `${kind}:${word.trim().toLowerCase()}:${key}`;
  const now = Date.now();
  if (lastSpeak && lastSpeak.key === sig && now - lastSpeak.at < DEDUPE_MS) return true;
  lastSpeak = { key: sig, at: now };
  return false;
}

/** 读单词 */
export async function speakWord(word: string, key: VoiceKey) {
  if (shouldSkipDup("word", word, key)) return;
  const my = begin();
  await speak("word", word, key, my);
}
/** 读句子 */
export async function speakSentence(text: string, key: VoiceKey) {
  if (shouldSkipDup("sentence", text, key)) return;
  const my = begin();
  await speak("sentence", text, key, my);
}
/** 进入详情自动朗读：单词 → 例句，串行；被自动播放策略拦住或被新的朗读打断就停。
 *  详情页只传第一个例句（例句顺序由接口每次随机），学习卡答案态同理 */
export async function speakSequence(
  word: string,
  sentences: string[],
  key: VoiceKey,
  gapMs = 150,
  hooks?: { onSentenceStart?: () => void; onSentenceEnd?: () => void },
) {
  // 自动朗读同样参与同词防抖：卡片出现时自动读一次，用户马上点音标不会再叠一遍
  if (shouldSkipDup("word", word, key)) return;
  const my = begin();
  let r = await speak("word", word, key, my);
  for (const s of sentences) {
    if (my !== seq || r === "stopped" || r === "blocked") return;
    if (gapMs > 0) {
      await new Promise((res) => setTimeout(res, gapMs));
      if (my !== seq) return;
    }
    hooks?.onSentenceStart?.();
    r = await speak("sentence", s, key, my);
    hooks?.onSentenceEnd?.();
  }
}
/**
 * 列表点词：读单词，接着读中文释义（需求 7.1）。释义为空就只读单词。
 * 串行且沿用 speakSequence 的中断规则——被新的朗读打断、或被浏览器自动播放策略拦住，就不再读后面那段。
 */
export async function speakWordAndDef(word: string, def: string | null | undefined, key: VoiceKey) {
  if (shouldSkipDup("word", word, key)) return;
  const my = begin();
  const r = await speak("word", word, key, my);
  if (!def || my !== seq || r === "stopped" || r === "blocked") return;
  await speak("definition", def, key, my);
}
/** 停止当前朗读（离开页面、切换卡片） */
export function stopSpeaking() { ++seq; stopAll(); }

/** 预取单词（有道）与例句（Edge Neural）音频进浏览器内存 Blob 缓存，切换/点击时 10ms 内秒响 */
export async function preloadAudio(words: string[], sentences: string[], key: VoiceKey) {
  const accent: "us" | "uk" = key.startsWith("uk") ? "uk" : "us";
  lastAccent = accent;
  for (const w of words) {
    const t = w.trim();
    if (t) loadBlobUrl(ttsApiUrl("word", t, key)).catch(() => {});
  }
  for (const s of sentences) {
    const t = s.trim();
    if (t) loadBlobUrl(ttsApiUrl("sentence", t, key)).catch(() => {});
  }
}
