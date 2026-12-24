/** Loudness of a microphone on a scale that adapts to the room: 0 = background noise, 1 = the user's loud speech. */
export class Loudness {
  private floor = Number.NaN;
  private peak = Number.NaN;
  private shown = 0;

  /** `rms` of the last samples (0-1); returns the smoothed level (0-1). */
  push(rms: number): number {
    const db = 20 * Math.log10(Math.max(rms, 1e-9));
    if (db >= -90) {
      // the floor drops at once to anything quieter and creeps up slowly; the peak decays slowly
      this.floor = Number.isNaN(this.floor) ? db : db < this.floor ? db : this.floor + 0.1;
      this.peak = Number.isNaN(this.peak) ? db : Math.max(db, this.peak - 0.05);
    }
    let level = 0;
    if (!Number.isNaN(this.floor) && db >= -90) {
      const range = Math.max(12, this.peak - this.floor - 6);
      level = Math.min(1, Math.max(0, (db - this.floor - 6) / range)) ** 2;
    }
    this.shown = level > this.shown ? this.shown + (level - this.shown) * 0.7 : this.shown + (level - this.shown) * 0.45;
    return this.shown;
  }

  /** The level before smoothing would hide a short word; callers that detect speech use this too. */
  get value() {
    return this.shown;
  }
}

export const rmsOf = (samples: Float32Array) => {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return samples.length ? Math.sqrt(sum / samples.length) : 0;
};

/** A level for the live voice meter: −60 dB → 0 and −10 dB → 1. */
export const liveLevel = (rms: number) => Math.min(1, Math.max(0, (20 * Math.log10(Math.max(rms, 1e-9)) + 60) / 50));

/** Speech detection of one turn: when the user spoke, and when they stopped long enough to end the turn. */
export class TurnDetector {
  spoke = false;
  private loudSince = 0;
  private quietSince = 0;
  private readonly startedAt: number;

  constructor(startedAt: number) {
    this.startedAt = startedAt;
  }

  /**
   * Feeds one level at time `now` (ms). `strict` while a reply plays, so leftover echo does not count as words.
   * Returns "end" when the turn is over, "reset" when a long silence should be dropped, else null.
   */
  feed(level: number, now: number, strict: boolean): "end" | "reset" | "speech" | null {
    const threshold = strict ? 0.5 : 0.3;
    const hold = strict ? 400 : 240;
    if (level >= threshold) {
      this.quietSince = 0;
      if (!this.loudSince) this.loudSince = now;
      if (!this.spoke && now - this.loudSince >= hold) {
        this.spoke = true;
        return "speech";
      }
      return null;
    }
    this.loudSince = 0;
    if (!this.quietSince) this.quietSince = now;
    if (this.spoke && now - this.quietSince >= 1200) return "end";
    if (!this.spoke && now - this.startedAt >= 4000 && now - this.quietSince >= 600) return "reset";
    return null;
  }
}

/** Mono float samples → 16 kHz 16-bit PCM, base64 (what the local transcription takes). */
export function toPcm16Base64(chunks: Float32Array[], rate: number, target = 16000): string {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const ratio = rate / target;
  const out = new Int16Array(Math.floor(total / ratio));
  let ci = 0;
  let offset = 0;
  // average the source samples that fall into each output sample (a simple anti-alias)
  let acc = 0;
  let count = 0;
  let next = ratio;
  let pos = 0;
  let o = 0;
  while (ci < chunks.length && o < out.length) {
    const chunk = chunks[ci];
    while (offset < chunk.length && o < out.length) {
      acc += chunk[offset++];
      count++;
      pos++;
      if (pos >= next) {
        const v = Math.max(-1, Math.min(1, acc / count));
        out[o++] = v < 0 ? v * 0x8000 : v * 0x7fff;
        acc = 0;
        count = 0;
        next += ratio;
      }
    }
    ci++;
    offset = 0;
  }
  const bytes = new Uint8Array(out.buffer, 0, o * 2);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

const HALLUCINATIONS = [
  /subt[ií]tulos? (realizados|por)/i,
  /amara\.org/i,
  /suscr[ií]bete/i,
  /gracias por ver/i,
  /thanks? for watching/i,
  /^\[?(m[uú]sica|music|risas|applause|aplausos)\]?$/i,
];
const FILLERS = new Set(["mm", "mmm", "mhm", "hm", "hmm", "eh", "ah", "oh", "uh", "um", "em", "ehm", "aja", "ajá", "gracias", "vale", "ok", "okay", "sí", "si", "yes", "no", "thanks"]);

/**
 * Whether a transcribed turn says nothing to send: empty, a typical hallucination of the speech model on noise, or,
 * while the user spoke over a reply, only an interjection ("mm", "vale", "gracias"), so the reply goes on.
 */
export function noWords(text: string, overReply: boolean): boolean {
  const t = text.trim();
  if (!t.replace(/[\p{P}\p{S}\s]/gu, "")) return true;
  if (HALLUCINATIONS.some((re) => re.test(t))) return true;
  if (!overReply) return false;
  const words = t.toLowerCase().replace(/[\p{P}\p{S}]/gu, " ").split(/\s+/).filter(Boolean);
  return words.length <= 2 && words.every((w) => FILLERS.has(w));
}
