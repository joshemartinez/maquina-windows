import { invoke } from "@tauri-apps/api/core";
import { listen, UnlistenFn } from "@tauri-apps/api/event";
import { isTauriEnvironment } from "./tauriBridge";
import type { ReplyVoice } from "./localVoices";

export type VoiceStatus = "idle" | "recording" | "loading" | "transcribing";
export type VoiceMode = "hold" | "toggle";
export type VoiceOutputTarget = "auto" | "terminal" | "ai" | "clipboard";

export interface VoiceSettings {
  engine: "hex" | "local";
  hex_model: string;
  shortcut: string;
  shortcut_enabled: boolean;
  mode: VoiceMode;
  microphone: string;
  max_recording_seconds: number;
  model: string;
  language: string;
  translate_to_english: boolean;
  vad_enabled: boolean;
  vad_sensitivity: number;
  threads: number;
  dictionary: string[];
  unload_after_minutes: number;
  output_target: VoiceOutputTarget;
  append_space: boolean;
  auto_enter: boolean;
  command_style: boolean;
  audio_feedback: boolean;
  feedback_volume: number;
  show_overlay: boolean;
  history_enabled: boolean;
  history_limit: number;
  /** read aloud the reply to a dictated message */
  read_replies: boolean;
  /** name of a system voice; "" = the best voice for the language of the reply */
  reply_voice: string;
  reply_model: string;
  reply_speaker: string;
  reply_bot_voices: Record<string, ReplyVoice>;
  /** 0.75, 1, 1.25, 1.5 or 2 */
  reply_speed: number;
  /** voice conversations use OpenAI live voice through the Codex sign-in */
  live_voice: boolean;
  /** one of LIVE_VOICES; "" = OpenAI chooses */
  live_voice_name: string;
}

export interface VoiceModelInfo {
  id: string;
  name: string;
  description: string;
  /** whisper, distil, parakeet, canary, moonshine, sensevoice, omnilingual, gigaam or custom */
  family: string;
  /** "whisper" (whisper.cpp) or "onnx" */
  engine: string;
  size_mb: number;
  speed: number;
  accuracy: number;
  recommended: boolean;
  quant: string;
  /** ISO-639-1 codes, or "*" for every language the engine knows */
  languages: string[];
  auto_detect: boolean;
  needs_language: boolean;
  translate: boolean;
  custom: boolean;
  downloaded: boolean;
  partial_bytes: number;
}

export interface VoiceDownloadProgress {
  id: string;
  downloaded: number;
  total: number;
  /** "download" while bytes arrive, "extract" while a package is unpacked */
  phase: "download" | "extract";
  done: boolean;
  cancelled: boolean;
  error: string | null;
}

export interface VoiceHistoryEntry {
  id: string;
  text: string;
  at: number;
  audio_seconds: number;
  elapsed_ms: number;
  model: string;
  language: string;
}

export interface VoiceTranscript {
  id: string;
  text: string;
  no_speech: boolean;
  truncated: boolean;
  audio_seconds: number;
  elapsed_ms: number;
  model: string;
  language: string;
}

export interface VoiceErrorEvent {
  code: string;
  message: string;
}

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  engine: "hex",
  hex_model: "auto",
  shortcut: "Ctrl+Shift+Space",
  shortcut_enabled: true,
  mode: "hold",
  microphone: "",
  max_recording_seconds: 120,
  model: "small-q5",
  language: "auto",
  translate_to_english: false,
  vad_enabled: true,
  vad_sensitivity: 0.5,
  threads: 0,
  dictionary: [],
  unload_after_minutes: 5,
  output_target: "auto",
  append_space: true,
  auto_enter: false,
  command_style: true,
  audio_feedback: true,
  feedback_volume: 0.5,
  show_overlay: true,
  history_enabled: true,
  history_limit: 100,
  read_replies: false,
  reply_voice: "",
  reply_model: "system",
  reply_speaker: "",
  reply_bot_voices: {},
  reply_speed: 1,
  live_voice: false,
  live_voice_name: "",
};

/** What one turn of a voice conversation said, transcribed on this computer. */
export interface ClipTranscript {
  text: string;
  language: string;
  no_speech: boolean;
}

// Without the native shell (plain `pnpm dev` in a browser) there is no microphone engine: expose inert data
// so the UI still renders.
// Browser preview only: a few representative entries so the models screen can be designed and tested without the
// desktop app. The real list comes from the Rust catalogue.
const previewModel = (
  id: string,
  name: string,
  family: string,
  size_mb: number,
  speed: number,
  accuracy: number,
  languages: string[],
  extra: Partial<VoiceModelInfo> = {}
): VoiceModelInfo => ({
  id,
  name,
  description: "Vista previa del navegador: la lista real está en la app de escritorio.",
  family,
  engine: family === "whisper" || family === "distil" ? "whisper" : "onnx",
  size_mb,
  speed,
  accuracy,
  recommended: false,
  quant: "",
  languages,
  auto_detect: false,
  needs_language: false,
  translate: false,
  custom: false,
  downloaded: false,
  partial_bytes: 0,
  ...extra,
});

const WEB_MODELS: VoiceModelInfo[] = [
  previewModel("small-q5", "Small comprimido", "whisper", 181, 4, 3, ["*"], { recommended: true, quant: "q5", auto_detect: true, translate: true }),
  previewModel("turbo-q5", "Turbo comprimido", "whisper", 547, 3, 5, ["*"], { quant: "q5", auto_detect: true, translate: true }),
  previewModel("base-en", "Base · inglés", "whisper", 141, 5, 2, ["en"]),
  previewModel("distil-large-v3", "Distil Large v3 · inglés", "distil", 1449, 4, 5, ["en"]),
  previewModel("parakeet-v3", "Parakeet v3", "parakeet", 464, 4, 5, ["es", "en", "fr", "de", "it", "pt", "pl", "ru", "uk", "nl"], { recommended: true, auto_detect: true, quant: "int8", downloaded: true }),
  previewModel("fastconformer-es", "FastConformer · español", "parakeet", 102, 5, 4, ["es"], { quant: "int8" }),
  previewModel("canary-flash", "Canary 180M Flash", "canary", 146, 5, 4, ["en", "es", "de", "fr"], { needs_language: true, quant: "int8" }),
  previewModel("moonshine-base-es", "Moonshine Base · español", "moonshine", 48, 5, 3, ["es"], { quant: "int8" }),
  previewModel("sensevoice", "SenseVoice", "sensevoice", 158, 5, 4, ["zh", "en", "ja", "ko", "yue"], { quant: "int8" }),
  previewModel("omnilingual-300m", "Omnilingual 300M", "omnilingual", 278, 3, 3, ["*"], { auto_detect: true, quant: "int8" }),
];

export const voiceGetSettings = async (): Promise<VoiceSettings> =>
  isTauriEnvironment()
    ? invoke<VoiceSettings>("voice_get_settings")
    : DEFAULT_VOICE_SETTINGS;

export const voiceUpdateSettings = async (
  patch: Partial<VoiceSettings>
): Promise<VoiceSettings> =>
  isTauriEnvironment()
    ? invoke<VoiceSettings>("voice_update_settings", { patch })
    : { ...DEFAULT_VOICE_SETTINGS, ...patch };

export const voiceSetBotReply = (id: string, choice: ReplyVoice | null): Promise<VoiceSettings> =>
  invoke("voice_update_settings", { patch: { reply_bot_voice: { id, choice } } });

export const voiceListMicrophones = async (): Promise<{
  devices: string[];
  default: string | null;
}> =>
  isTauriEnvironment()
    ? invoke("voice_list_microphones")
    : { devices: [], default: null };

export const voiceListModels = async (): Promise<VoiceModelInfo[]> =>
  isTauriEnvironment() ? invoke("voice_list_models") : WEB_MODELS;

export const voiceModelsDir = async (): Promise<string> =>
  isTauriEnvironment() ? invoke("voice_models_dir") : "";

export const voiceDownloadModel = (id: string): Promise<void> =>
  invoke("voice_download_model", { id });
export const voiceCancelDownload = (id: string): Promise<void> =>
  invoke("voice_cancel_download", { id });
export const voiceDeleteModel = (id: string): Promise<void> =>
  invoke("voice_delete_model", { id });
export const voiceUnloadModel = (): Promise<void> => invoke("voice_unload_model");

export const voiceStart = (): Promise<void> => invoke("voice_start");
export const voiceStop = (): Promise<void> => invoke("voice_stop");
export const voiceToggle = (): Promise<void> => invoke("voice_toggle");
export const voiceCancel = (): Promise<void> => invoke("voice_cancel");
export const voiceStatus = async (): Promise<VoiceStatus> =>
  isTauriEnvironment() ? invoke<VoiceStatus>("voice_status") : "idle";

export interface HexModel {
  id: string;
  name: string;
  installed: boolean;
  verified: boolean;
  downloadBytes: number | null;
  languages: string[];
  supportsLanguageDetection: boolean;
}

export interface HexStatus {
  installed: boolean;
  connected: boolean;
  version: string | null;
  models: HexModel[];
  error: string | null;
  hardware: VoiceHardware | null;
  recommendation: HexRecommendation | null;
}

export interface VoiceHardware {
  cpu: string;
  physicalCores: number;
  logicalCores: number;
  memoryBytes: number;
  simd: string;
  gpus: { name: string; memoryBytes: number; backend?: string | null }[];
}

export interface HexAssessment {
  id: string;
  group: "suitable" | "demanding" | "unknown" | "other_language";
  profile: string;
  description: string;
  estimatedRamBytes: number | null;
  fits: boolean | null;
  languageSupported: boolean;
}

export interface HexRecommendation {
  modelId: string | null;
  reason: string;
  assessments: HexAssessment[];
}

export interface HexProgress {
  model: string;
  progress: { type: "downloading" | "verifying" | "loading"; downloadedBytes?: number; totalBytes?: number };
}

export const voiceHexStatus = (language: string): Promise<HexStatus> => isTauriEnvironment()
  ? invoke("voice_hex_status", { language })
  : Promise.resolve({ installed: false, connected: false, version: null, models: [], hardware: null, recommendation: null, error: "El dictado requiere la app de escritorio de Maquina." });
export const voiceHexPrepare = (model: string, language: string): Promise<void> => invoke("voice_hex_prepare", { model, language });
export const voiceHexCancel = (): Promise<void> => invoke("voice_hex_cancel");
export const voiceHexDelete = (model: string): Promise<void> => invoke("voice_hex_delete", { model });
export const onVoiceHexProgress = (callback: (progress: HexProgress) => void): Promise<UnlistenFn> => subscribe("voice-hex-progress", callback);

/** Loads the dictation model before the first turn of a voice conversation. */
export const voicePrepareModel = (): Promise<void> => (isTauriEnvironment() ? invoke("voice_prepare_model") : Promise.resolve());
/** Transcribes a clip the voice pane recorded: 16-bit mono PCM, little endian, base64. */
export const voiceTranscribeClip = (pcm: string, rate: number): Promise<ClipTranscript> => invoke("voice_transcribe_clip", { pcm, rate });

export const voiceHistory = async (): Promise<VoiceHistoryEntry[]> =>
  isTauriEnvironment() ? invoke("voice_history") : [];
export const voiceHistoryDelete = (id: string): Promise<void> =>
  invoke("voice_history_delete", { id });
export const voiceHistoryClear = (): Promise<void> => invoke("voice_history_clear");

function subscribe<T>(
  event: string,
  callback: (payload: T) => void
): Promise<UnlistenFn> {
  if (!isTauriEnvironment()) return Promise.resolve(() => {});
  return listen<T>(event, (e) => callback(e.payload));
}

export const onVoiceState = (cb: (p: { status: VoiceStatus }) => void) =>
  subscribe("voice-state", cb);
export const onVoiceLevel = (cb: (level: number) => void) =>
  subscribe<number>("voice-level", cb);
export const onVoiceTranscript = (cb: (p: VoiceTranscript) => void) =>
  subscribe("voice-transcript", cb);
export const onVoiceError = (cb: (p: VoiceErrorEvent) => void) =>
  subscribe("voice-error", cb);
export const onVoiceDownloadProgress = (
  cb: (p: VoiceDownloadProgress) => void
) => subscribe("voice-download-progress", cb);
