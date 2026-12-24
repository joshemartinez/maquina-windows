import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { isTauriEnvironment } from "./tauriBridge";

/** Voices of OpenAI live voice for a ChatGPT sign-in (realtime v3). */
export const LIVE_VOICES = [
  "juniper", "maple", "spruce", "ember", "vale", "breeze", "arbor", "sol", "cove", "aube", "bubbie", "haetsal", "hanul",
  "himari", "leher", "miko", "neer", "porto", "rindo", "rio", "rivage", "selva", "sonna", "tinta", "viola",
] as const;

export interface LiveVoiceStatus {
  installed: boolean;
  /** "chatgpt", "apiKey" or null when nobody is signed in */
  account: string | null;
  plan: string | null;
  /** the Codex sign-in reaches live voice */
  ready: boolean;
  voices: string[];
  error: string | null;
}

export type LiveVoiceEvent =
  | { kind: "transcript"; sessionId: string; role: "user" | "assistant"; text: string; done: boolean }
  | { kind: "ask"; sessionId: string; callId: string; request: string }
  | { kind: "askCancelled"; sessionId: string; callId: string }
  | { kind: "ended"; sessionId: string; error: string | null };

export const liveVoice = {
  status: (): Promise<LiveVoiceStatus> =>
    isTauriEnvironment() ? invoke("live_voice_status") : Promise.resolve({ installed: false, account: null, plan: null, ready: false, voices: [...LIVE_VOICES], error: null }),
  start: (botName: string, sdp: string) => invoke<{ sessionId: string; sdp: string }>("live_voice_start", { botName, sdp }),
  answer: (sessionId: string, callId: string, text: string, success: boolean) => invoke<void>("live_voice_answer", { sessionId, callId, text, success }),
  stop: (sessionId?: string) => (isTauriEnvironment() ? invoke<void>("live_voice_stop", { sessionId: sessionId ?? null }) : Promise.resolve()),
  listen: (cb: (e: LiveVoiceEvent) => void): Promise<UnlistenFn> =>
    isTauriEnvironment() ? listen<LiveVoiceEvent>("live-voice", (e) => cb(e.payload)) : Promise.resolve(() => {}),
};

/** A voice name as shown: "cove" → "Cove". */
export const voiceLabel = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);
