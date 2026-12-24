import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { isTauriEnvironment } from "./tauriBridge";
import type { VoiceHardware, VoiceSettings } from "./voiceBridge";

export interface ReplyVoice {
  model: string;
  speaker: string;
}

export interface VoiceBenchmark {
  firstAudioMs: number;
  realtimeFactor: number;
  memoryBytes: number;
}

export interface LocalVoiceModel {
  id: string;
  name: string;
  bytes: number;
  languages: string[];
  speakers: string[];
  installed: boolean;
  compatible: boolean;
  estimatedRamBytes: number;
  speed: number;
  accuracy: number;
  sampleLanguage: string;
  benchmark: VoiceBenchmark | null;
}

export interface LocalVoiceCatalog {
  hardware: VoiceHardware;
  recommended: string | null;
  reason: string;
  models: LocalVoiceModel[];
}

export interface VoiceDownload {
  id: string;
  received: number;
  total: number;
}

export function ownReplyVoice(settings: VoiceSettings, agentId: string): ReplyVoice | undefined {
  const voices = settings.reply_bot_voices;
  return voices && Object.prototype.hasOwnProperty.call(voices, agentId) ? voices[agentId] : undefined;
}

export function replyVoiceFor(settings: VoiceSettings, agentId: string): ReplyVoice {
  return ownReplyVoice(settings, agentId) ?? {
    model: settings.reply_model || "system",
    speaker: settings.reply_speaker || "",
  };
}

export const localVoices = {
  status: (lang: string) => isTauriEnvironment() ? invoke<LocalVoiceCatalog>("tts_local_status", { lang }) : Promise.resolve(null),
  install: (id: string) => invoke<void>("tts_local_install", { id }),
  remove: (id: string) => invoke<void>("tts_local_delete", { id }),
  benchmark: (id: string) => invoke<VoiceBenchmark>("tts_local_benchmark", { id }),
  onDownload: (callback: (p: VoiceDownload) => void) => listen<VoiceDownload>("tts-local-download", event => callback(event.payload)),
  onChange: (callback: () => void) => listen("tts-local-catalog-changed", callback),
};
