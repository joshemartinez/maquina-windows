import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { cleanForSpeech, detectLanguage, splitForSpeech } from "./speech";
import { isTauriEnvironment } from "./tauriBridge";
import { useVoiceStore } from "../store/useVoiceStore";
import { replyVoiceFor, type ReplyVoice } from "./localVoices";
import { toast } from "./toast";

/**
 * Reads bots' answers aloud. The text is synthesized by a local model or Windows and played by
 * the window itself: the echo canceller of a voice conversation then hears the reply and removes it from the
 * microphone, a reading can pause and resume, and its speed changes without changing its pitch.
 */

export interface Reading {
  id: number;
  agentId: string;
  /** the message being read, for its "Leer en voz alta" toggle */
  messageId: string | null;
  /** the part being read now */
  caption: string;
  /** held by the voice pane while the user speaks over it */
  held: boolean;
}

export interface SystemVoice {
  id: string;
  name: string;
  lang: string;
  gender: string;
}

interface QueueItem {
  id: number;
  agentId: string;
  messageId: string | null;
  parts: string[];
  index: number;
  lang: string;
  voice: ReplyVoice;
  systemVoice: string;
  preview: boolean;
  notified: boolean;
  audio: Map<number, Promise<{ url: string; fallback: string | null }>>;
  done: (finished: boolean) => void;
}

export const useSpeechStore = create<{ reading: Reading | null; level: number; error: string | null }>(() => ({ reading: null, level: 0, error: null }));

let serial = 0;
let queue: QueueItem[] = [];
let current: QueueItem | null = null;
let held = false;
let player: HTMLAudioElement | null = null;
let playing: string | null = null;
let analyser: AnalyserNode | null = null;
let meter: ReturnType<typeof setInterval> | null = null;

/** The voices of the system. */
export async function systemVoices(): Promise<{ voices: SystemVoice[]; default: string }> {
  if (!isTauriEnvironment()) return { voices: [], default: "" };
  return invoke("tts_voices");
}

async function synthesize(item: QueueItem, index: number) {
  const text = item.parts[index];
  const lang = item.lang;
  const response = item.voice.model === "system"
    ? { audio: await invoke<string>("tts_synthesize", { text, voice: item.systemVoice || null, lang }), fallback: null }
    : await invoke<{ audio: string; fallback: string | null }>("tts_local_synthesize", {
        text, lang, ...item.voice, systemVoice: item.systemVoice, preview: item.preview,
      });
  const bytes = Uint8Array.from(atob(response.audio), c => c.charCodeAt(0));
  return { url: URL.createObjectURL(new Blob([bytes], { type: "audio/wav" })), fallback: response.fallback };
}

function audio(): HTMLAudioElement {
  if (player) return player;
  const a = new Audio();
  a.preservesPitch = true;
  player = a;
  try {
    const ctx = new AudioContext();
    const source = ctx.createMediaElementSource(a);
    analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser);
    analyser.connect(ctx.destination);
    const resume = () => void ctx.resume().catch(() => {});
    a.addEventListener("play", resume);
  } catch {
    analyser = null; // without the meter the audio still plays
  }
  return a;
}

function startMeter() {
  if (meter) return;
  const buf = new Float32Array(512);
  meter = setInterval(() => {
    if (!analyser || !current || held || player?.paused) return useSpeechStore.setState({ level: 0 });
    analyser.getFloatTimeDomainData(buf);
    let sum = 0;
    for (const v of buf) sum += v * v;
    useSpeechStore.setState({ level: Math.min(1, Math.sqrt(sum / buf.length) * 5) });
  }, 80);
}
function stopMeter() {
  if (meter) clearInterval(meter);
  meter = null;
  useSpeechStore.setState({ level: 0 });
}

function publish() {
  useSpeechStore.setState({
    reading: current ? { id: current.id, agentId: current.agentId, messageId: current.messageId, caption: current.parts[Math.min(current.index, current.parts.length - 1)] ?? "", held } : null,
  });
}

const partAudio = (item: QueueItem, index: number) => {
  if (index >= item.parts.length) return null;
  let p = item.audio.get(index);
  if (!p) {
    p = synthesize(item, index);
    item.audio.set(index, p);
  }
  return p;
};

function release(item: QueueItem) {
  item.audio.forEach(p => void p.then(({ url }) => URL.revokeObjectURL(url), () => {}));
  item.audio.clear();
}

async function playPart() {
  const item = current;
  if (!item) return;
  if (item.index >= item.parts.length) {
    current = null;
    release(item);
    item.done(true);
    return next();
  }
  publish();
  if (held) {
    playing = null; // nothing of this part has played yet: release starts it
    return;
  }
  const index = item.index;
  try {
    const part = await partAudio(item, index);
    if (!part || current !== item || item.index !== index || held || playing) return;
    const { url, fallback } = part;
    if (fallback && !item.notified) {
      item.notified = true;
      toast(`${fallback} Se usa la voz del sistema.`, "info");
    }
    const a = audio();
    a.src = url;
    playing = url;
    a.playbackRate = useVoiceStore.getState().settings.reply_speed || 1;
    a.onended = () => {
      if (current !== item || playing !== url) return;
      playing = null;
      item.index++;
      void playPart();
    };
    a.onerror = () => {
      if (current === item && playing === url) failReading(item, "No se pudo reproducir la respuesta hablada.");
    };
    // Start the next synthesis while this part plays, once the current reading is still active.
    void partAudio(item, index + 1)?.catch(() => {});
    await a.play();
  } catch (error) {
    if (current === item && item.index === index && !held) failReading(item, error);
  }
}

function failReading(item: QueueItem, error: unknown) {
  const message = String((error as Error)?.message ?? error);
  useSpeechStore.setState({ error: message });
  if (!item.preview) toast(message, "error");
  stopSpeaking(item.agentId);
}

function next() {
  if (current) return;
  playing = null;
  current = queue.shift() ?? null;
  if (!current) {
    stopMeter();
    publish();
    return;
  }
  startMeter();
  void playPart();
}

/**
 * Reads a bot's text aloud after what is already queued. Resolves true when it was read to the end, false when it
 * was stopped. The language is the text's own, so a Spanish answer is read by a Spanish voice.
 */
export function speak(agentId: string, text: string, opts: {
  messageId?: string | null; fallbackLang?: string; language?: string; voice?: ReplyVoice; preview?: boolean;
} = {}): Promise<boolean> {
  const plain = cleanForSpeech(text);
  if (!plain) return Promise.resolve(true);
  useSpeechStore.setState({ error: null });
  if (!isTauriEnvironment()) return Promise.resolve(false);
  const settings = useVoiceStore.getState().settings;
  const settingsLang = settings.language;
  const fallback = opts.fallbackLang || (settingsLang !== "auto" ? settingsLang : navigator.language.split("-")[0]);
  return new Promise((resolve) => {
    queue.push({ id: ++serial, agentId, messageId: opts.messageId ?? null,
      parts: splitForSpeech(plain), index: 0, lang: opts.language || detectLanguage(plain, fallback),
      voice: opts.voice ?? replyVoiceFor(settings, agentId), systemVoice: settings.reply_voice,
      preview: opts.preview ?? false, notified: false, audio: new Map(), done: resolve });
    next();
  });
}

/** Stops the readings of a bot (or all of them) and drops what was queued. */
export function stopSpeaking(agentId?: string) {
  const keep = (item: QueueItem) => agentId !== undefined && item.agentId !== agentId;
  const dropped = queue.filter((item) => !keep(item));
  queue = queue.filter(keep);
  dropped.forEach((item) => {
    release(item);
    item.done(false);
  });
  if (current && !keep(current)) {
    const stopped = current;
    current = null;
    held = false;
    playing = null;
    if (player) {
      player.pause();
      player.removeAttribute("src");
    }
    release(stopped);
    stopped.done(false);
  }
  next();
  publish();
}

/** Pauses the reading while the user speaks over it. What starts meanwhile starts paused. */
export function holdSpeaking() {
  if (held) return;
  held = true;
  player?.pause();
  publish();
}

/** Resumes a held reading where it paused. */
export function releaseSpeaking() {
  if (!held) return;
  held = false;
  if (current && player && playing && player.paused && player.src) void player.play().catch(() => {});
  else if (current) void playPart();
  publish();
}

// a speed change applies at once to the part being read
useVoiceStore.subscribe((s, prev) => {
  if (player && s.settings.reply_speed !== prev.settings.reply_speed) player.playbackRate = s.settings.reply_speed || 1;
});

export const isSpeaking = (agentId?: string) => !!current && (agentId === undefined || current.agentId === agentId);
export const isReadingMessage = (messageId: string) => current?.messageId === messageId || queue.some((q) => q.messageId === messageId);
