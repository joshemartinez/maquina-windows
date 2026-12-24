import { create } from "zustand";
import { useSettingsStore } from "./useSettingsStore";
import {
  DEFAULT_VOICE_SETTINGS,
  VoiceDownloadProgress,
  VoiceHistoryEntry,
  VoiceModelInfo,
  VoiceSettings,
  VoiceStatus,
  voiceCancelDownload,
  voiceDeleteModel,
  voiceDownloadModel,
  voiceGetSettings,
  voiceHistory,
  voiceHistoryClear,
  voiceHistoryDelete,
  voiceListMicrophones,
  voiceListModels,
  voiceUpdateSettings,
  voiceSetBotReply,
  voiceHexStatus,
  voiceHexPrepare,
  voiceHexCancel,
  voiceHexDelete,
  type HexStatus,
  type HexProgress,
} from "../lib/voiceBridge";
import { ownReplyVoice, type ReplyVoice } from "../lib/localVoices";

export type VoiceModalTab = "general" | "conversation" | "models" | "advanced" | "history" | "about";

interface VoiceStoreState {
  hex: HexStatus | null;
  hexChecking: boolean;
  hexPreparing: HexProgress | null;
  hexError: string | null;
  hexDeleting: string | null;
  refreshHex: () => Promise<void>;
  prepareHex: (model?: string) => Promise<void>;
  deleteHex: (model: string) => Promise<void>;
  cancelHex: () => Promise<void>;
  applyHexProgress: (progress: HexProgress) => void;
  status: VoiceStatus;
  level: number;
  settings: VoiceSettings;
  settingsLoaded: boolean;
  models: VoiceModelInfo[];
  downloads: Record<string, VoiceDownloadProgress>;
  history: VoiceHistoryEntry[];
  microphones: string[];
  defaultMicrophone: string | null;
  lastResult: { id: string; text: string; at: number } | null;
  lastNotice: { kind: "error" | "info"; code: string; message: string; at: number } | null;
  menuOpen: boolean;
  modalOpen: boolean;
  modalTab: VoiceModalTab;

  setStatus: (status: VoiceStatus) => void;
  setLevel: (level: number) => void;
  setLastResult: (result: { id: string; text: string } | null) => void;
  notify: (kind: "error" | "info", code: string, message: string) => void;
  clearNotice: () => void;
  setMenuOpen: (open: boolean) => void;
  openModal: (tab?: VoiceModalTab) => void;
  closeModal: () => void;
  setModalTab: (tab: VoiceModalTab) => void;

  loadSettings: () => Promise<void>;
  /** Applies instantly in the UI and rolls back if the backend rejects it (e.g. a taken shortcut). */
  updateSettings: (patch: Partial<VoiceSettings>) => Promise<string | null>;
  setBotReplyVoice: (id: string, choice: ReplyVoice | null) => Promise<string | null>;
  refreshModels: () => Promise<void>;
  refreshMicrophones: () => Promise<void>;
  refreshHistory: () => Promise<void>;
  applyDownloadProgress: (progress: VoiceDownloadProgress) => void;
  downloadModel: (id: string) => Promise<void>;
  cancelDownload: (id: string) => Promise<void>;
  deleteModel: (id: string) => Promise<void>;
  deleteHistoryEntry: (id: string) => Promise<void>;
  clearHistory: () => Promise<void>;
}

let hexPreparation = 0;
let hexStatusRequest = 0;

export const useVoiceStore = create<VoiceStoreState>((set, get) => ({
  hex: null,
  hexChecking: false,
  hexPreparing: null,
  hexError: null,
  hexDeleting: null,
  refreshHex: async () => {
    const request = ++hexStatusRequest;
    set({ hexChecking: true });
    try {
      const hex = await voiceHexStatus(get().settings.language);
      if (request === hexStatusRequest) set({ hex });
    } catch (error) {
      if (request === hexStatusRequest) set({ hex: { installed: true, connected: false, version: null, models: [], hardware: get().hex?.hardware ?? null, recommendation: null, error: String(error) } });
    } finally { if (request === hexStatusRequest) set({ hexChecking: false }); }
  },
  prepareHex: async (requestedModel) => {
    if (get().hexPreparing || get().hexDeleting || get().hexChecking) return;
    const { hex_model, language } = get().settings;
    const model = requestedModel ?? (hex_model === "auto" ? get().hex?.recommendation?.modelId : hex_model);
    if (!model) { set({ hexError: "No hay un modelo compatible con el idioma elegido. Prueba con otro idioma." }); return; }
    const generation = ++hexPreparation;
    set({ hexPreparing: { model, progress: { type: "loading" } }, hexError: null });
    try {
      await voiceHexPrepare(model, language);
    } catch (error) {
      if (generation === hexPreparation) set({ hexError: String(error) });
    } finally {
      if (generation === hexPreparation) {
        set({ hexPreparing: null });
        await get().refreshHex();
      }
    }
  },
  deleteHex: async (model) => {
    if (get().hexPreparing || get().hexDeleting || get().status !== "idle") return;
    set({ hexDeleting: model, hexError: null });
    try {
      await voiceHexDelete(model);
      if (get().settings.hex_model === model) {
        const error = await get().updateSettings({ hex_model: "auto" });
        if (error) set({ hexError: error });
      }
      await get().refreshHex();
    } catch (error) { set({ hexError: String(error) }); }
    finally { set({ hexDeleting: null }); }
  },
  cancelHex: async () => {
    ++hexPreparation;
    try {
      await voiceHexCancel();
      set({ hexPreparing: null, hexError: null });
      await get().refreshHex();
    } catch (error) { set({ hexError: String(error), hexPreparing: null }); }
  },
  applyHexProgress: (progress) => {
    if (get().hexPreparing?.model === progress.model) set({ hexPreparing: progress });
  },
  status: "idle",
  level: 0,
  settings: DEFAULT_VOICE_SETTINGS,
  settingsLoaded: false,
  models: [],
  downloads: {},
  history: [],
  microphones: [],
  defaultMicrophone: null,
  lastResult: null,
  lastNotice: null,
  menuOpen: false,
  modalOpen: false,
  modalTab: "general",

  setStatus: (status) =>
    set((s) => ({ status, level: status === "recording" ? s.level : 0 })),
  setLevel: (level) => set({ level }),
  setLastResult: (result) =>
    set({ lastResult: result ? { ...result, at: Date.now() } : null }),
  notify: (kind, code, message) =>
    set({ lastNotice: { kind, code, message, at: Date.now() } }),
  clearNotice: () => set({ lastNotice: null }),
  setMenuOpen: (open) => set({ menuOpen: open }),
  // Voice settings live in the main settings window ("Voz" section)
  openModal: (tab) => {
    set((s) => ({ menuOpen: false, modalTab: tab ?? s.modalTab }));
    useSettingsStore.getState().openSettings("voice");
  },
  closeModal: () => useSettingsStore.getState().closeSettings(),
  setModalTab: (tab) => set({ modalTab: tab }),

  loadSettings: async () => {
    try {
      const settings = await voiceGetSettings();
      set({ settings, settingsLoaded: true });
    } catch {
      set({ settingsLoaded: true });
    }
  },

  updateSettings: async (patch) => {
    const previous = get().settings;
    set({ settings: { ...previous, ...patch } });
    try {
      const saved = await voiceUpdateSettings(patch);
      set({ settings: saved });
      return null;
    } catch (err) {
      set({ settings: previous });
      return String(err);
    }
  },

  setBotReplyVoice: async (id, choice) => {
    try {
      const saved = await voiceSetBotReply(id, choice);
      set(({ settings }) => {
        const voice = ownReplyVoice(saved, id);
        const voices = voice ? { ...settings.reply_bot_voices, [id]: voice } : { ...settings.reply_bot_voices };
        if (!voice) delete voices[id];
        return { settings: { ...settings, reply_bot_voices: voices } };
      });
      return null;
    } catch (error) {
      return String(error);
    }
  },

  refreshModels: async () => {
    try {
      set({ models: await voiceListModels() });
    } catch {
      // keep whatever list we had
    }
  },

  refreshMicrophones: async () => {
    try {
      const { devices, default: def } = await voiceListMicrophones();
      set({ microphones: devices, defaultMicrophone: def });
    } catch {
      set({ microphones: [], defaultMicrophone: null });
    }
  },

  refreshHistory: async () => {
    try {
      set({ history: await voiceHistory() });
    } catch {
      set({ history: [] });
    }
  },

  applyDownloadProgress: (progress) => {
    const downloads = { ...get().downloads };
    if (progress.done || progress.cancelled || progress.error) {
      delete downloads[progress.id];
      set({ downloads });
      if (progress.error) {
        get().notify("error", "download", `Descarga fallida: ${progress.error}`);
      }
      get().refreshModels();
    } else {
      downloads[progress.id] = progress;
      set({ downloads });
    }
  },

  downloadModel: async (id) => {
    // show the bar immediately; real numbers follow from backend events
    set((s) => ({
      downloads: {
        ...s.downloads,
        [id]: { id, downloaded: 0, total: 0, phase: "download", done: false, cancelled: false, error: null },
      },
    }));
    try {
      await voiceDownloadModel(id);
    } catch (err) {
      const downloads = { ...get().downloads };
      delete downloads[id];
      set({ downloads });
      get().notify("error", "download", String(err));
    }
  },

  cancelDownload: async (id) => {
    await voiceCancelDownload(id).catch(() => {});
  },

  deleteModel: async (id) => {
    try {
      await voiceDeleteModel(id);
    } catch (err) {
      get().notify("error", "delete", String(err));
    }
    await get().refreshModels();
  },

  deleteHistoryEntry: async (id) => {
    await voiceHistoryDelete(id).catch(() => {});
    await get().refreshHistory();
  },

  clearHistory: async () => {
    await voiceHistoryClear().catch(() => {});
    await get().refreshHistory();
  },
}));
