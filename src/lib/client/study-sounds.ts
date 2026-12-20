// Short, quiet plucks on a separate audio path from word and sentence playback.
type Note = [startMs: number, hz: number, durationMs: number, volume: number];
const sounds = {
  correct: [[0, 659, 85, 0.075], [48, 988, 120, 0.065]],
  retry: [[0, 349, 85, 0.075], [42, 262, 95, 0.055]],
  master: [[0, 659, 100, 0.07], [52, 831, 120, 0.065], [104, 1109, 150, 0.055]],
  complete: [[0, 494, 180, 0.08], [78, 659, 180, 0.08], [156, 831, 180, 0.07], [240, 988, 320, 0.075]],
} satisfies Record<string, Note[]>;

export type StudySound = keyof typeof sounds;
let context: AudioContext | undefined;

export function playStudySound(sound: StudySound) {
  try {
    if (!context || context.state === "closed") context = new AudioContext({ latencyHint: "interactive" });
    const ctx = context;
    if (ctx.state === "suspended") void ctx.resume().catch(() => {});
    const now = ctx.currentTime;
    for (const [offset, hz, duration, volume] of sounds[sound]) {
      const start = now + offset / 1000;
      const end = start + duration / 1000;
      const tone = ctx.createOscillator();
      const envelope = ctx.createGain();
      tone.frequency.setValueAtTime(hz * 1.06, start);
      tone.frequency.exponentialRampToValueAtTime(hz, start + 0.014);
      envelope.gain.setValueAtTime(0, start);
      envelope.gain.linearRampToValueAtTime(volume, start + 0.004);
      envelope.gain.exponentialRampToValueAtTime(0.0001, end);
      tone.connect(envelope).connect(ctx.destination);
      tone.start(start);
      tone.stop(end);
    }
  } catch { /* Audio support and permissions must never block an answer. */ }
}
