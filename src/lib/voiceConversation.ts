/**
 * The voice conversation of the bot side panel. Only one runs at a time (it holds the microphone) and it lives as long
 * as its bot's Voice tab: it goes on when another tab, chat or view is shown, and ends when the tab closes.
 *
 * - "live": OpenAI live voice through the user's Codex sign-in. The window talks WebRTC with OpenAI; Codex only
 *   relays the bot's requests (see src-tauri/src/live_voice.rs).
 * - "transcribed": the turns are transcribed on this computer and the bot's answers are read by the system voices.
 */
import { create } from "zustand";
import { liveVoice, type LiveVoiceEvent, type LiveVoiceStatus } from "./liveVoiceBridge";
import { chooseKind, initialLivePhase, liveTurn, micError, type ConversationKind, type ConversationPhase, type LivePhaseState } from "./liveVoicePhase";
import { Loudness, TurnDetector, liveLevel, noWords, rmsOf, toPcm16Base64 } from "./voiceLevel";
import { voicePrepareModel, voiceTranscribeClip, voiceGetSettings } from "./voiceBridge";
import { holdSpeaking, isSpeaking, releaseSpeaking, speak, stopSpeaking, useSpeechStore } from "./speechReader";
import { waitForReply } from "./botReply";
import { useTeamStore } from "../store/useTeamStore";
import { useBotSidePanelStore } from "../store/useBotSidePanelStore";
import { useVoiceStore } from "../store/useVoiceStore";

export type { ConversationKind, ConversationPhase };
export { chooseKind };

const LEVELS = 40;
const quietLevels = () => Array.from({ length: LEVELS }, () => 0);

export interface ConversationView {
  agentId: string | null;
  kind: ConversationKind | null;
  phase: ConversationPhase;
  muted: boolean;
  error: string | null;
  /** what the user said in this turn */
  heard: string;
  /** what the bot is saying */
  said: string;
  levels: number[];
}

export const useVoiceConversation = create<ConversationView>(() => ({
  agentId: null, kind: null, phase: "starting", muted: false, error: null, heard: "", said: "", levels: quietLevels(),
}));
const view = (patch: Partial<ConversationView>) => useVoiceConversation.setState(patch);
const pushLevel = (level: number) => useVoiceConversation.setState((s) => ({ levels: [...s.levels.slice(1), level] }));

interface Session {
  agentId: string;
  kind: ConversationKind;
  start(): Promise<void>;
  dispose(): void;
  setMuted(muted: boolean): void;
  interrupt(): void;
  failed(): boolean;
}

let session: Session | null = null;
let liveStatus: { at: number; value: LiveVoiceStatus } | null = null;
let liveStatusCheck: Promise<LiveVoiceStatus | null> | null = null;

/** The Codex sign-in check (it starts a Codex process), cached for a few minutes and never run twice at once. */
export function refreshLiveStatus(force = false): Promise<LiveVoiceStatus | null> {
  if (!force && liveStatus && Date.now() - liveStatus.at < 5 * 60_000) return Promise.resolve(liveStatus.value);
  liveStatusCheck ??= liveVoice
    .status()
    .then((value) => {
      liveStatus = { at: Date.now(), value };
      return value;
    })
    .catch(() => null)
    .finally(() => (liveStatusCheck = null));
  return liveStatusCheck;
}

const errText = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error:\s*/, "");

const openMic = () => navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });

/** The chat a request goes to: the thread the user has open with the bot (a new-thread draft counts as its own chat). */
const currentThread = (agentId: string) => {
  const t = useTeamStore.getState().activeThread[agentId] ?? "";
  return t === "new" ? "" : t;
};

/** Sends what the user said to the bot as a normal chat message and waits for its answer. */
async function askBot(agentId: string, text: string, signal: AbortSignal) {
  const thread = currentThread(agentId);
  const sent = await useTeamStore.getState().send(agentId, text, thread);
  return waitForReply(agentId, sent.id, { signal, thread });
}

// ------------------------------------------------------------------ live

class LiveSession implements Session {
  kind: ConversationKind = "live";
  private stream: MediaStream | null = null;
  private pc: RTCPeerConnection | null = null;
  private audio: HTMLAudioElement | null = null;
  private ctx: AudioContext | null = null;
  private mic: AnalyserNode | null = null;
  private out: AnalyserNode | null = null;
  private meter: ReturnType<typeof setInterval> | null = null;
  private off: (() => void) | null = null;
  private sessionId: string | null = null;
  private early: LiveVoiceEvent[] = [];
  private phase: LivePhaseState = initialLivePhase();
  private asks = new Map<string, AbortController>();
  private lineDone = { heard: true, said: true };
  private disposed = false;
  private failure = false;
  private muted = false;

  constructor(public agentId: string, private botName: string) {}

  failed() {
    return this.failure;
  }

  async start() {
    this.failure = false;
    this.phase = initialLivePhase();
    view({ phase: "starting", error: null, heard: "", said: "" });
    // a retry after a failure listens once, not twice
    this.off?.();
    this.off = null;
    try {
      const off = await liveVoice.listen((e) => this.onEvent(e));
      if (this.disposed) return off();
      this.off = off;
      try {
        this.stream = await openMic();
      } catch (e) {
        return this.fail(micError(e));
      }
      if (this.disposed) return this.release();
      const pc = new RTCPeerConnection();
      this.pc = pc;
      this.stream.getAudioTracks().forEach((t) => {
        t.enabled = !this.muted;
        pc.addTrack(t, this.stream!);
      });
      const audio = new Audio();
      audio.autoplay = true;
      this.audio = audio;
      pc.ontrack = (e) => {
        const remote = e.streams[0] ?? new MediaStream([e.track]);
        audio.srcObject = remote;
        void audio.play().catch(() => {});
        this.connectMeter(remote, "out");
      };
      const dc = pc.createDataChannel("oai-events");
      dc.onmessage = (m) => {
        try {
          const event = JSON.parse(String(m.data));
          if ((event.type === "turn.created" || event.type === "turn.done") && event.turn?.id) this.turn({ type: event.type, turn: { id: event.turn.id, role: event.turn.role === "user" ? "user" : "assistant" } });
        } catch {
          /* not an event */
        }
      };
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === "failed" && !this.disposed) this.fail("Se perdió la conexión de la voz en directo.");
      };
      await pc.setLocalDescription(await pc.createOffer());
      const started = await liveVoice.start(this.botName, pc.localDescription?.sdp ?? "");
      if (this.disposed) {
        void liveVoice.stop(started.sessionId);
        return;
      }
      this.sessionId = started.sessionId;
      // the end can arrive before the start returned its id
      const early = this.early.filter((e) => e.sessionId === started.sessionId);
      this.early = [];
      if (early.some((e) => e.kind === "ended")) {
        const ended = early.find((e) => e.kind === "ended") as Extract<LiveVoiceEvent, { kind: "ended" }>;
        return this.fail(ended.error ?? "La voz en directo se desconectó.");
      }
      await pc.setRemoteDescription({ type: "answer", sdp: started.sdp });
      this.connectMeter(this.stream, "mic");
      this.startMeter();
      this.turn({ type: "connected" });
      early.forEach((e) => this.onEvent(e));
    } catch (e) {
      if (!this.disposed) this.fail(errText(e) || "La conversación de voz no pudo empezar.");
    }
  }

  private turn(e: Parameters<typeof liveTurn>[1]) {
    this.phase = liveTurn(this.phase, e);
    if (this.audio) this.audio.muted = this.phase.outputMuted;
    view({ phase: this.phase.phase });
  }

  private onEvent(e: LiveVoiceEvent) {
    if (this.disposed) return;
    if (!this.sessionId) {
      this.early.push(e);
      return;
    }
    if (e.sessionId !== this.sessionId) return;
    switch (e.kind) {
      case "transcript": {
        // the transcript events and the data channel race: a line starts over once the previous one was done,
        // not when the turn event arrives (that could erase the first words)
        const key = e.role === "user" ? "heard" : "said";
        const text = e.done ? e.text.trim() : ((this.lineDone[key] ? "" : useVoiceConversation.getState()[key]) + e.text).trimStart();
        this.lineDone[key] = e.done;
        view({ [key]: text } as Partial<ConversationView>);
        break;
      }
      case "ask":
        void this.ask(e.callId, e.request);
        break;
      case "askCancelled":
        this.asks.get(e.callId)?.abort();
        this.asks.delete(e.callId);
        break;
      case "ended":
        this.sessionId = null;
        this.fail(e.error ?? "La voz en directo se desconectó.");
        break;
    }
  }

  private async ask(callId: string, request: string) {
    const sessionId = this.sessionId!;
    const abort = new AbortController();
    this.asks.set(callId, abort);
    try {
      const answer = await askBot(this.agentId, request, abort.signal);
      if (!abort.signal.aborted) await liveVoice.answer(sessionId, callId, answer.text, answer.ok);
    } catch (e) {
      if (!abort.signal.aborted) await liveVoice.answer(sessionId, callId, `No se pudo enviar al bot: ${errText(e)}`, false).catch(() => {});
    } finally {
      this.asks.delete(callId);
    }
  }

  private connectMeter(stream: MediaStream, which: "mic" | "out") {
    try {
      this.ctx ??= new AudioContext();
      const analyser = this.ctx.createAnalyser();
      analyser.fftSize = 512;
      this.ctx.createMediaStreamSource(stream).connect(analyser);
      if (which === "mic") this.mic = analyser;
      else this.out = analyser;
    } catch {
      /* the meter is decoration */
    }
  }

  private startMeter() {
    const buf = new Float32Array(512);
    const read = (a: AnalyserNode | null) => {
      if (!a) return 0;
      a.getFloatTimeDomainData(buf);
      return liveLevel(rmsOf(buf));
    };
    this.meter = setInterval(() => {
      const speaking = this.phase.phase === "speaking" && !this.phase.outputMuted;
      pushLevel(speaking ? read(this.out) : this.muted ? 0 : read(this.mic));
    }, 80);
  }

  setMuted(muted: boolean) {
    this.muted = muted;
    this.stream?.getAudioTracks().forEach((t) => (t.enabled = !muted));
    view({ muted });
    if (!muted && this.failure) void this.start();
  }

  interrupt() {
    this.turn({ type: "interrupt" });
  }

  private fail(message: string) {
    this.failure = true;
    this.release();
    this.muted = true;
    view({ error: message, phase: "listening", muted: true, levels: quietLevels() });
  }

  private release() {
    if (this.meter) clearInterval(this.meter);
    this.meter = null;
    this.asks.forEach((a) => a.abort());
    this.asks.clear();
    if (this.sessionId) void liveVoice.stop(this.sessionId).catch(() => {});
    this.sessionId = null;
    this.early = [];
    try {
      this.pc?.getSenders().forEach((s) => s.track?.stop());
      this.pc?.close();
    } catch {
      /* already closed */
    }
    this.pc = null;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    if (this.audio) {
      this.audio.srcObject = null;
      this.audio = null;
    }
    void this.ctx?.close().catch(() => {});
    this.ctx = null;
    this.mic = this.out = null;
  }

  dispose() {
    this.disposed = true;
    this.release();
    this.off?.();
    this.off = null;
  }
}

// ------------------------------------------------------------------ transcribed

class TranscribedSession implements Session {
  kind: ConversationKind = "transcribed";
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private processor: ScriptProcessorNode | null = null;
  private loud = new Loudness();
  private detector = new TurnDetector(Date.now());
  private chunks: Float32Array[] = [];
  private recorded = 0;
  private window: Float32Array[] = [];
  private windowLength = 0;
  private recording = true;
  private transcribing = false;
  private holding = false;
  private waiting: AbortController | null = null;
  private disposed = false;
  private failure = false;
  private muted = false;
  private offSpeech: (() => void) | null = null;
  private lastSaid = "";

  constructor(public agentId: string) {}

  failed() {
    return this.failure;
  }

  async start() {
    this.failure = false;
    view({ phase: "starting", error: null, heard: "", said: "" });
    try {
      await voicePrepareModel();
    } catch (e) {
      const text = errText(e);
      return this.fail(/no está descargado/.test(text) ? `${text}. Descárgalo en Ajustes → Voz → Modelos.` : text || "No se pudo preparar el modelo de voz.");
    }
    if (this.disposed) return;
    try {
      this.stream = await openMic();
    } catch (e) {
      return this.fail(micError(e));
    }
    if (this.disposed) return this.release();
    try {
      const ctx = new AudioContext();
      this.ctx = ctx;
      const source = ctx.createMediaStreamSource(this.stream);
      // a ScriptProcessor needs no module file, which the app's script policy would have to allow
      const processor = ctx.createScriptProcessor(2048, 1, 1);
      processor.onaudioprocess = (e) => this.onSamples(e.inputBuffer.getChannelData(0));
      source.connect(processor);
      processor.connect(ctx.destination);
      this.processor = processor;
      if (ctx.state === "suspended") await ctx.resume();
    } catch (e) {
      return this.fail(errText(e) || "No se pudo abrir el micrófono.");
    }
    this.offSpeech = useSpeechStore.subscribe(() => this.showPhase());
    this.newTurn();
    this.showPhase();
  }

  private newTurn() {
    this.chunks = [];
    this.recorded = 0;
    this.detector = new TurnDetector(Date.now());
  }

  private showPhase() {
    if (this.disposed || this.failure) return;
    const speaking = !!this.waiting && isSpeaking(this.agentId) && !this.holding;
    const phase: ConversationPhase = this.holding || (!this.transcribing && !this.waiting) ? "listening" : speaking ? "speaking" : "thinking";
    const reading = useSpeechStore.getState().reading;
    view({ phase, ...(speaking && reading ? { said: reading.caption } : {}) });
  }

  private onSamples(data: Float32Array) {
    if (this.disposed || this.failure) return;
    const rate = this.ctx?.sampleRate ?? 48000;
    if (this.muted || !this.recording) {
      this.window = [];
      this.windowLength = 0;
      return;
    }
    const copy = new Float32Array(data);
    this.chunks.push(copy);
    this.recorded += copy.length;
    this.window.push(copy);
    this.windowLength += copy.length;
    if (this.windowLength < rate * 0.08) return;
    const joined = new Float32Array(this.windowLength);
    let o = 0;
    for (const w of this.window) {
      joined.set(w, o);
      o += w.length;
    }
    this.window = [];
    this.windowLength = 0;
    const level = this.loud.push(rmsOf(joined));
    const replyPlaying = isSpeaking(this.agentId) && !this.holding;
    const speechLevel = useSpeechStore.getState().level;
    pushLevel(replyPlaying ? speechLevel : level);
    const now = Date.now();
    const result = this.detector.feed(level, now, replyPlaying);
    if (result === "speech" && this.waiting && !this.holding) {
      // the user speaks over the reply: hold it until we know whether it was words or a noise
      this.holding = true;
      this.lastSaid = useVoiceConversation.getState().said;
      holdSpeaking();
      this.showPhase();
    }
    if (result === "speech") view({ heard: "" });
    if (result === "reset") this.newTurn();
    if (result === "end") void this.endTurn();
    else if (this.recorded >= rate * 118) {
      if (this.detector.spoke) void this.endTurn();
      else this.newTurn();
    }
  }

  private async endTurn() {
    const chunks = this.chunks;
    const rate = this.ctx?.sampleRate ?? 48000;
    this.newTurn();
    this.recording = false;
    this.transcribing = true;
    this.showPhase();
    let text = "";
    let error: string | null = null;
    try {
      const result = await voiceTranscribeClip(toPcm16Base64(chunks, rate, 16000), 16000);
      text = result.no_speech || noWords(result.text, this.holding) ? "" : result.text.trim();
    } catch (e) {
      error = errText(e);
    }
    if (this.disposed) return;
    this.transcribing = false;
    this.recording = true;
    this.newTurn();
    if (!text) {
      // a cough or a key press: the held reply goes on where it paused
      if (this.holding) {
        this.holding = false;
        releaseSpeaking();
        view({ said: this.lastSaid });
      }
      if (error) view({ error });
      this.showPhase();
      return;
    }
    if (this.holding) {
      this.holding = false;
      this.waiting?.abort();
      stopSpeaking(this.agentId);
      releaseSpeaking();
    }
    view({ heard: text, error: null });
    void this.send(text);
  }

  private async send(text: string) {
    this.waiting?.abort();
    const abort = new AbortController();
    this.waiting = abort;
    this.showPhase();
    try {
      const answer = await askBot(this.agentId, text, abort.signal);
      if (abort.signal.aborted || this.disposed) return;
      if (!answer.ok) {
        view({ error: answer.text });
      } else {
        this.lastSaid = "";
        await speak(this.agentId, answer.text, { messageId: answer.messageId });
      }
    } catch (e) {
      if (!abort.signal.aborted) view({ error: `El mensaje no se envió: ${errText(e)}. Vuelve a decirlo.` });
    } finally {
      if (this.waiting === abort) {
        this.waiting = null;
        // the next turn must not contain the reply that was just read
        if (!this.detector.spoke) this.newTurn();
        this.showPhase();
      }
    }
  }

  setMuted(muted: boolean) {
    this.muted = muted;
    view({ muted });
    if (muted) {
      this.newTurn();
      if (this.holding) {
        this.holding = false;
        releaseSpeaking();
      }
      pushLevel(0);
    } else if (this.failure) void this.start();
    else this.newTurn();
    this.showPhase();
  }

  interrupt() {
    this.waiting?.abort();
    this.waiting = null;
    this.holding = false;
    stopSpeaking(this.agentId);
    releaseSpeaking();
    this.newTurn();
    this.showPhase();
  }

  private fail(message: string) {
    this.failure = true;
    this.release();
    this.muted = true;
    view({ error: message, phase: "listening", muted: true, levels: quietLevels() });
  }

  private release() {
    this.waiting?.abort();
    this.waiting = null;
    if (this.holding) releaseSpeaking();
    this.holding = false;
    stopSpeaking(this.agentId);
    this.offSpeech?.();
    this.offSpeech = null;
    if (this.processor) this.processor.onaudioprocess = null;
    this.processor?.disconnect();
    this.processor = null;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    void this.ctx?.close().catch(() => {});
    this.ctx = null;
  }

  dispose() {
    this.disposed = true;
    this.release();
  }
}

// ------------------------------------------------------------------ public

let watching = false;
function watchVoiceTab() {
  if (watching) return;
  watching = true;
  // the conversation lives with its Voice tab
  useBotSidePanelStore.subscribe((s) => {
    if (session && !s.byBot[session.agentId]?.panes.includes("voice")) endConversation();
  });
  window.addEventListener("beforeunload", () => {
    session?.dispose();
    void liveVoice.stop();
  });
}

/** Starts (or shows) the voice conversation of a bot. Another bot's conversation ends and its Voice tab closes. */
export async function startConversation(agent: { id: string; name: string }) {
  watchVoiceTab();
  if (session?.agentId === agent.id) return;
  if (session) {
    const previous = session.agentId;
    endConversation();
    useBotSidePanelStore.getState().closePane(previous, "voice");
  }
  stopSpeaking();
  let live = useVoiceStore.getState().settings.live_voice;
  try {
    live = (await voiceGetSettings()).live_voice;
  } catch {
    /* keep the cached setting */
  }
  // the start does not wait for the sign-in check: an unknown status counts as ready, and a start without a
  // ChatGPT sign-in fails with that very message
  if (live && !liveStatus) void refreshLiveStatus();
  const kind = chooseKind(live, liveStatus?.value ?? null);
  if (session) return; // another start won meanwhile
  const s: Session = kind === "live" ? new LiveSession(agent.id, agent.name) : new TranscribedSession(agent.id);
  session = s;
  view({ agentId: agent.id, kind, phase: "starting", muted: false, error: null, heard: "", said: "", levels: quietLevels() });
  await s.start();
}

export function endConversation() {
  const s = session;
  session = null;
  s?.dispose();
  view({ agentId: null, kind: null, phase: "starting", muted: false, error: null, heard: "", said: "", levels: quietLevels() });
}

export function toggleConversationMute() {
  if (!session) return;
  session.setMuted(!useVoiceConversation.getState().muted);
}

export function interruptConversation() {
  session?.interrupt();
}

export const conversationAgent = () => session?.agentId ?? null;

/** What is known about the Codex sign-in: true/false, or null while unknown. */
export const liveVoiceReady = () => liveStatus?.value.ready ?? null;
