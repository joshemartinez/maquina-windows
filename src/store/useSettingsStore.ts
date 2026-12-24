import { create } from "zustand";
import { setAppZoom } from "../lib/svgZoom";
import { effectChoice, sliderChoice, soundChoice } from "../lib/buttonSounds";
import { DEFAULT_DESKTOP_OVERLAYS, normalizeDesktopOverlays, type DesktopOverlaysPreferences } from "../lib/desktopOverlays";
import { DEFAULT_TERMINAL_AI_SETTINGS, normalizeTerminalAiSettings, type TerminalAiSettings } from "../lib/terminalExtras/aiSettings";
import { DEFAULT_MEMORY_CLEANER, normalizeMemoryCleaner, type MemoryCleanerSettings } from "../lib/memoryCleaner";
import { normalizeTerminalFontFeatures, type TerminalFontFeaturesMap } from "../lib/terminalFontVariants";
import { usageWidgetSourcesOf, type UsageWidgetSource } from "../lib/usageWidget";
import { normalizeConnections, normalizeCustomProviders, type ProviderConnection, type ProviderDefinition } from "../lib/providerCatalog";
import { normalizeCustomClis, type CliToolDefinition } from "../lib/cliTools";
import type { ShortcutOverrides } from "../lib/shortcuts";
import { applySoftTone, applyThemeToDom } from "../themes/applyTheme";
import {
  getBuiltinTheme,
  getDefaultTheme,
  listBuiltinThemes,
} from "../themes/presets";
import {
  DEFAULT_THEME_ID,
  PREVIOUS_DEFAULT_THEME_ID,
  TEST_THEME_ID,
  Theme,
  ThemeMode,
  ThemePref,
} from "../themes/types";
import {
  clearWallpaperFromIdb,
  loadWallpaperFromIdb,
  saveWallpaperFileToIdb,
  saveWallpaperUrlToIdb,
  WallpaperMediaKind,
} from "../lib/wallpaperStorage";

/** "modern": Apple-style; "classic" (Optimizada): the flat look from before; "glass" (Vidrio): translucent glass over a soft aurora;
 *  "test" (shown as «Taller»): Maquina's own dense workspace look (dark slate surfaces, flat panels, a single accent), see
 *  test-ui.css. The stored value stays "test" so saved preferences and the data-ui="test" styles keep working. */
export type UiStyle = "modern" | "classic" | "glass" | "test" | "tui";
const UI_STYLES: readonly UiStyle[] = ["modern", "classic", "glass", "test", "tui"];
const uiStyleOf = (v: unknown): UiStyle => (UI_STYLES.includes(v as UiStyle) ? (v as UiStyle) : "modern");

const SETTINGS_STORAGE_KEY = "maquina_preferences_v1";
const THEME_REDESIGN_FLAG = "maquina_theme_cristal_v1";

export type SettingsTabId =
  | "desktop"
  | "general"
  | "wallpaper"
  | "themes"
  | "editor"
  | "shortcuts"
  | "voice"
  | "browser"
  | "models"
  | "agents"
  | "about"
  | "terminal"
  | "terminalAi"
  | "terminalMemory"
  | "connections"
  | "system";

export type TerminalCursorStyle = "bar" | "block" | "underline";
export type TerminalFontWeight = "normal" | "500" | "600" | "bold";
export type WallpaperFitMode = "cover" | "contain" | "fill" | "none";

export interface ProviderCredentials {
  ollamaEndpoint: string;
  ollamaModel: string;
  lmstudioEndpoint: string;
  lmstudioModel: string;
  openrouterKey: string;
  openrouterModel: string;
  anthropicKey: string;
  anthropicModel: string;
  openaiKey: string;
  openaiModel: string;
  opencodeKey: string;
  opencodeModel: string;
  geminiKey: string;
  geminiModel: string;
  deepseekKey: string;
  deepseekModel: string;
  defaultProvider: string;
  connections: Record<string, ProviderConnection>;
  customProviders: ProviderDefinition[];
}

export interface PreferencesData {
  desktopOverlays: DesktopOverlaysPreferences;
  // Appearance & Theme
  themePref: ThemePref;
  themeId: string;
  customThemes: Theme[];
  backgroundImageDataUrl: string | null;
  backgroundOpacity: number;
  backgroundBlur: number;
  backgroundBrightness: number;
  backgroundSaturation: number;
  backgroundFit: WallpaperFitMode;
  wallpaperMuted: boolean;
  wallpaperVolume: number;
  wallpaperPlaybackRate: number;
  widgetOpacity: number;
  showCanvasGrid: boolean;
  showBotQuickAccess: boolean;
  showAiUsageWidget: boolean;
  showCpuWidget: boolean;
  showRamWidget: boolean;
  showGpuWidget: boolean;
  showPixelClockWidget: boolean;
  zoomLevel: number;
  /** "modern": the Apple-style look; "classic": the look Maquina had before the redesign */
  uiStyle: UiStyle;

  // Explorer
  showHiddenFiles: boolean;
  explorerGitDecorations: boolean;

  // Terminal
  /** Background opacity of the terminal and left panel when a wallpaper is selected. */
  terminalOpacity: number;
  /** xterm only: "auto" and "webgl" draw on the GPU; "dom" is the always-available fallback. */
  terminalRenderer: "auto" | "webgl" | "dom";
  terminalCursorBlink: boolean;
  terminalCursorStyle: TerminalCursorStyle;
  terminalFontFamily: string;
  terminalFontFeatures: TerminalFontFeaturesMap;
  terminalFontWeight: TerminalFontWeight;
  terminalFontSize: number;
  terminalLetterSpacing: number;
  terminalScrollback: number;
  terminalDefaultShell: "powershell" | "cmd" | "git-bash" | "wsl";
  confirmCloseRunningTerminal: boolean;
  /** Ask before closing a tab or pane in the Terminal section (its dialog can turn this off with «No volver a preguntar») */
  confirmCloseTerminalSession: boolean;
  /** Windows toast when a background terminal finishes, rings the bell or waits for an answer */
  notifyTerminals: boolean;
  /** Local MCP server so agents can read and drive the terminals. Off until the user turns it on. */
  mcpEnabled: boolean;
  /** Web page on the local network that mirrors the terminals and lets a phone answer them. Off until turned on. */
  remoteEnabled: boolean;
  /** Shells keep running in a background host when the app closes, and come back on the next start */
  persistentTerminals: boolean;
  /** Terminal error detection and AI fix settings */
  terminalAi: TerminalAiSettings;
  /** «Liberar memoria» in the machine-status widget */
  memoryCleaner: MemoryCleanerSettings;

  // Editor
  editorFontSize: number;
  editorWordWrap: boolean;
  editorWordWrapColumn: number;
  editorAutoSave: boolean;
  editorAutoSaveDelay: number;
  editorFormatOnSave: boolean;

  // Agents & Models
  usageWidgetSources: UsageWidgetSource[];
  customCliTools: CliToolDefinition[];
  agentNotifications: boolean;
  agentNotificationSound: boolean;
  chatTypingSound: boolean;
  actionSounds: boolean;
  /** "maquina" (synthesized) or a recorded sound of the pack in lib/buttonSounds */
  keyboardSound: string;
  clickSound: string;
  /** Where key and click sounds play: only in Bots or in the whole app */
  soundScope: "bots" | "all";
  soundVolume: number;
  /** "none" or one of the pack's ticks, while dragging sliders */
  sliderSound: string;
  /** "maquina" or one of the pack's effects, when a task is done */
  completionSound: string;
  /** The pack's retro crunch and the random pitch spread (0–0.5) of key and click sounds */
  soundLofi: boolean;
  soundPitch: number;
  defaultCliAgent: "claude" | "gemini" | "codex" | "aider" | "ollama";
  providers: ProviderCredentials;

  // Keyboard: only the shortcuts the user changed ("" means unassigned)
  shortcutOverrides: ShortcutOverrides;
}

const DEFAULT_PREFERENCES: PreferencesData = {
  desktopOverlays: DEFAULT_DESKTOP_OVERLAYS,
  themePref: "dark",
  themeId: DEFAULT_THEME_ID,
  customThemes: [],
  backgroundImageDataUrl: null,
  backgroundOpacity: 0.45,
  backgroundBlur: 0,
  backgroundBrightness: 100,
  backgroundSaturation: 100,
  backgroundFit: "cover",
  wallpaperMuted: true,
  wallpaperVolume: 0.5,
  wallpaperPlaybackRate: 1,
  widgetOpacity: 0.9,
  showCanvasGrid: true,
  showBotQuickAccess: true,
  showAiUsageWidget: true,
  showCpuWidget: true,
  showRamWidget: true,
  showGpuWidget: true,
  showPixelClockWidget: true,
  uiStyle: "modern",
  zoomLevel: 1,

  showHiddenFiles: true,
  explorerGitDecorations: true,

  terminalOpacity: 0.85,
  terminalRenderer: "auto",
  terminalCursorBlink: true,
  terminalCursorStyle: "bar",
  terminalFontFamily: '"JetBrains Mono", Consolas, monospace',
  terminalFontFeatures: {},
  terminalFontWeight: "normal",
  terminalFontSize: 13,
  terminalLetterSpacing: 0,
  terminalScrollback: 5000,
  terminalDefaultShell: "powershell",
  confirmCloseRunningTerminal: false,
  confirmCloseTerminalSession: true,
  notifyTerminals: true,
  mcpEnabled: false,
  remoteEnabled: false,
  persistentTerminals: true,
  terminalAi: DEFAULT_TERMINAL_AI_SETTINGS,
  memoryCleaner: DEFAULT_MEMORY_CLEANER,

  editorFontSize: 12,
  editorWordWrap: true,
  editorWordWrapColumn: 100,
  editorAutoSave: false,
  editorAutoSaveDelay: 1000,
  editorFormatOnSave: false,

  usageWidgetSources: usageWidgetSourcesOf(undefined),
  customCliTools: [],
  agentNotifications: true,
  agentNotificationSound: true,
  chatTypingSound: true,
  actionSounds: true,
  keyboardSound: "maquina",
  clickSound: "maquina",
  soundScope: "bots",
  soundVolume: 0.7,
  sliderSound: "tick-sprite",
  completionSound: "maquina",
  soundLofi: false,
  soundPitch: 0.1,
  defaultCliAgent: "claude",
  providers: {
    ollamaEndpoint: "http://localhost:11434/v1/chat/completions",
    ollamaModel: "qwen2.5-coder:7b",
    lmstudioEndpoint: "http://localhost:1234/v1/chat/completions",
    lmstudioModel: "local-model",
    openrouterKey: "",
    openrouterModel: "anthropic/claude-3.7-sonnet",
    anthropicKey: "",
    anthropicModel: "claude-3-7-sonnet-latest",
    openaiKey: "",
    openaiModel: "gpt-4o",
    opencodeKey: "",
    geminiKey: "",
    geminiModel: "",
    deepseekKey: "",
    deepseekModel: "",
    opencodeModel: "glm-5.2",
    defaultProvider: "ollama",
    connections: {},
    customProviders: [],
  },
  shortcutOverrides: {},
};

function resolveEffectiveMode(pref: ThemePref): ThemeMode {
  if (pref === "light" || pref === "dark") return pref;
  if (pref === "soft") return "light";
  if (
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-color-scheme: light)").matches
  ) {
    return "light";
  }
  return "dark";
}

const soundLevel = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0.7);

const pitchLevel = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? Math.min(0.5, Math.max(0, value)) : 0.1);

function loadPreferences(): PreferencesData {
  try {
    const raw =
      localStorage.getItem(SETTINGS_STORAGE_KEY) ||
      localStorage.getItem("t3r_preferences_v1");
    if (raw) {
      const parsed = JSON.parse(raw);
      // the «Astryx» style and its themes were removed: whoever used them goes back to the default look
      if (parsed.uiStyle === "astryx") parsed.uiStyle = "modern";
      if (typeof parsed.themeId === "string" && parsed.themeId.startsWith("astryx-")) parsed.themeId = DEFAULT_THEME_ID;
      // UI redesign: anyone still on the old default theme moves to the new one, once
      if (!localStorage.getItem(THEME_REDESIGN_FLAG)) {
        localStorage.setItem(THEME_REDESIGN_FLAG, "1");
        if (!parsed.themeId || parsed.themeId === PREVIOUS_DEFAULT_THEME_ID) {
          parsed.themeId = DEFAULT_THEME_ID;
          localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(parsed));
        }
      }
      return {
        ...DEFAULT_PREFERENCES,
        ...parsed,
        showAiUsageWidget: parsed.showAiUsageWidget !== false,
        showCpuWidget: parsed.showCpuWidget !== false,
        showRamWidget: parsed.showRamWidget !== false,
        showGpuWidget: parsed.showGpuWidget !== false,
        showPixelClockWidget: parsed.showPixelClockWidget !== false,
        keyboardSound: soundChoice(parsed.keyboardSound),
        clickSound: soundChoice(parsed.clickSound),
        soundScope: parsed.soundScope === "all" ? "all" : "bots",
        soundVolume: soundLevel(parsed.soundVolume),
        sliderSound: sliderChoice(parsed.sliderSound),
        completionSound: effectChoice(parsed.completionSound),
        soundLofi: parsed.soundLofi === true,
        soundPitch: pitchLevel(parsed.soundPitch),
        desktopOverlays: normalizeDesktopOverlays(parsed.desktopOverlays),
        terminalFontFeatures: normalizeTerminalFontFeatures(parsed.terminalFontFeatures),
        terminalAi: normalizeTerminalAiSettings(parsed.terminalAi),
        memoryCleaner: normalizeMemoryCleaner(parsed.memoryCleaner),
        usageWidgetSources: usageWidgetSourcesOf(parsed.usageWidgetSources),
        customCliTools: normalizeCustomClis(parsed.customCliTools),
        providers: {
          ...DEFAULT_PREFERENCES.providers,
          ...(parsed.providers || {}),
          connections: normalizeConnections(parsed.providers?.connections),
          customProviders: normalizeCustomProviders(parsed.providers?.customProviders),
        },
        shortcutOverrides:
          parsed.shortcutOverrides && typeof parsed.shortcutOverrides === "object"
            ? Object.fromEntries(
                Object.entries(parsed.shortcutOverrides).filter(([, v]) => typeof v === "string")
              )
            : {},
      };
    }
  } catch {
    // ignore
  }
  return DEFAULT_PREFERENCES;
}

function savePreferences(data: PreferencesData) {
  try {
    // Do not store giant base64 strings in localStorage; IndexedDB handles large media
    const safeCopy: PreferencesData = {
      ...data,
      backgroundImageDataUrl:
        data.backgroundImageDataUrl &&
        data.backgroundImageDataUrl.length < 250000
          ? data.backgroundImageDataUrl
          : null,
    };
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(safeCopy));
  } catch {
    // ignore quota errors
  }
}

let activeObjectUrl: string | null = null;

interface SettingsStoreState extends PreferencesData {
  settingsModalOpen: boolean;
  settingsFocusTick: number;
  activeSettingsTab: SettingsTabId;

  // Live Wallpaper runtime state (from IndexedDB or ObjectURL, any size/format)
  wallpaperUrl: string | null;
  wallpaperKind: WallpaperMediaKind;
  wallpaperName: string | null;
  wallpaperSize: number;

  // Computed helpers
  getResolvedMode: () => ThemeMode;
  getActiveTheme: () => Theme;
  getAllThemes: () => Theme[];

  // Modal controls
  openSettings: (tab?: SettingsTabId) => void;
  closeSettings: () => void;
  setActiveSettingsTab: (tab: SettingsTabId) => void;

  // Wallpaper methods (supports any file size & format via IndexedDB + ObjectURL)
  setWallpaperFromFile: (file: File) => Promise<void>;
  setWallpaperFromUrl: (
    url: string,
    forcedKind?: WallpaperMediaKind
  ) => Promise<void>;
  clearWallpaper: () => Promise<void>;
  hydrateWallpaperFromIdb: () => Promise<void>;

  // Preference mutators
  updatePreferences: (patch: Partial<PreferencesData>) => void;
  updateTerminalAi: (patch: Partial<TerminalAiSettings>) => void;
  updateMemoryCleaner: (patch: Partial<MemoryCleanerSettings>) => void;
  updateProviders: (patch: Partial<ProviderCredentials>) => void;
  setThemeId: (id: string) => void;
  setThemePref: (pref: ThemePref) => void;
  addCustomTheme: (theme: Theme) => void;
  removeCustomTheme: (id: string) => void;
  syncDomThemeAndZoom: () => void;
  /** Switches between the new and the previous interface; the matching theme comes along when the old one was in use */
  setUiStyle: (style: UiStyle) => void;
}

export const useSettingsStore = create<SettingsStoreState>((set, get) => {
  const initial = loadPreferences();
  // the interface style is known before the first paint, so the other look never flashes
  if (typeof document !== "undefined") document.documentElement.dataset.ui = uiStyleOf(initial.uiStyle);

  const persistAndSync = (patch: Partial<PreferencesData>) => {
    set((state) => {
      const nextState = { ...state, ...patch };
      const plain: PreferencesData = {
        desktopOverlays: normalizeDesktopOverlays(nextState.desktopOverlays),
        themePref: nextState.themePref,
        themeId: nextState.themeId,
        customThemes: nextState.customThemes,
        backgroundImageDataUrl: nextState.backgroundImageDataUrl,
        backgroundOpacity: nextState.backgroundOpacity,
        backgroundBlur: nextState.backgroundBlur,
        backgroundBrightness: nextState.backgroundBrightness,
        backgroundSaturation: nextState.backgroundSaturation,
        backgroundFit: nextState.backgroundFit,
        wallpaperMuted: nextState.wallpaperMuted,
        wallpaperVolume: nextState.wallpaperVolume,
        wallpaperPlaybackRate: nextState.wallpaperPlaybackRate,
        widgetOpacity: nextState.widgetOpacity,
        showCanvasGrid: nextState.showCanvasGrid,
        showBotQuickAccess: nextState.showBotQuickAccess,
        showAiUsageWidget: nextState.showAiUsageWidget,
        showCpuWidget: nextState.showCpuWidget,
        showRamWidget: nextState.showRamWidget,
        showGpuWidget: nextState.showGpuWidget,
        showPixelClockWidget: nextState.showPixelClockWidget,
        zoomLevel: nextState.zoomLevel,
        uiStyle: nextState.uiStyle,
        showHiddenFiles: nextState.showHiddenFiles,
        explorerGitDecorations: nextState.explorerGitDecorations,
        terminalOpacity: nextState.terminalOpacity,
        terminalRenderer: nextState.terminalRenderer,
        terminalCursorBlink: nextState.terminalCursorBlink,
        terminalCursorStyle: nextState.terminalCursorStyle,
        terminalFontFamily: nextState.terminalFontFamily,
        terminalFontFeatures: nextState.terminalFontFeatures,
        terminalFontWeight: nextState.terminalFontWeight,
        terminalFontSize: nextState.terminalFontSize,
        terminalLetterSpacing: nextState.terminalLetterSpacing,
        terminalScrollback: nextState.terminalScrollback,
        terminalDefaultShell: nextState.terminalDefaultShell,
        confirmCloseRunningTerminal: nextState.confirmCloseRunningTerminal,
        confirmCloseTerminalSession: nextState.confirmCloseTerminalSession,
        notifyTerminals: nextState.notifyTerminals,
        mcpEnabled: nextState.mcpEnabled,
        remoteEnabled: nextState.remoteEnabled,
        persistentTerminals: nextState.persistentTerminals,
        terminalAi: nextState.terminalAi,
        memoryCleaner: nextState.memoryCleaner,
        editorFontSize: nextState.editorFontSize,
        editorWordWrap: nextState.editorWordWrap,
        editorWordWrapColumn: nextState.editorWordWrapColumn,
        editorAutoSave: nextState.editorAutoSave,
        editorAutoSaveDelay: nextState.editorAutoSaveDelay,
        editorFormatOnSave: nextState.editorFormatOnSave,
        agentNotifications: nextState.agentNotifications,
        usageWidgetSources: nextState.usageWidgetSources,
        customCliTools: nextState.customCliTools,
        agentNotificationSound: nextState.agentNotificationSound,
        chatTypingSound: nextState.chatTypingSound,
        actionSounds: nextState.actionSounds,
        keyboardSound: soundChoice(nextState.keyboardSound),
        clickSound: soundChoice(nextState.clickSound),
        soundScope: nextState.soundScope === "all" ? "all" : "bots",
        soundVolume: soundLevel(nextState.soundVolume),
        sliderSound: sliderChoice(nextState.sliderSound),
        completionSound: effectChoice(nextState.completionSound),
        soundLofi: nextState.soundLofi === true,
        soundPitch: pitchLevel(nextState.soundPitch),
        defaultCliAgent: nextState.defaultCliAgent,
        providers: nextState.providers,
        shortcutOverrides: nextState.shortcutOverrides,
      };
      savePreferences(plain);
      return patch;
    });
    get().syncDomThemeAndZoom();
  };

  return {
    ...initial,
    settingsModalOpen: false,
    settingsFocusTick: 0,
    activeSettingsTab: "themes",
    wallpaperUrl: initial.backgroundImageDataUrl,
    wallpaperKind: "image",
    wallpaperName: initial.backgroundImageDataUrl ? "Wallpaper" : null,
    wallpaperSize: 0,

    getResolvedMode: () => resolveEffectiveMode(get().themePref),

    getAllThemes: () => [...listBuiltinThemes(), ...get().customThemes],

    getActiveTheme: () => {
      const id = get().themeId;
      return (
        getBuiltinTheme(id) ||
        get().customThemes.find((t) => t.id === id) ||
        getDefaultTheme()
      );
    },

    openSettings: (tab) =>
      set((state) => ({
        settingsModalOpen: true,
        settingsFocusTick: state.settingsFocusTick + 1,
        activeSettingsTab: tab || state.activeSettingsTab,
      })),

    closeSettings: () => set({ settingsModalOpen: false }),

    setActiveSettingsTab: (tab) => set({ activeSettingsTab: tab }),

    setWallpaperFromFile: async (file: File) => {
      if (activeObjectUrl) {
        URL.revokeObjectURL(activeObjectUrl);
        activeObjectUrl = null;
      }
      const objUrl = URL.createObjectURL(file);
      activeObjectUrl = objUrl;

      const record = await saveWallpaperFileToIdb(file);
      set({
        wallpaperUrl: objUrl,
        wallpaperKind: record.kind,
        wallpaperName: record.name,
        wallpaperSize: record.size,
        backgroundImageDataUrl: null,
      });
    },

    setWallpaperFromUrl: async (
      url: string,
      forcedKind?: WallpaperMediaKind
    ) => {
      const trimmed = url.trim();
      if (!trimmed) return;
      if (activeObjectUrl) {
        URL.revokeObjectURL(activeObjectUrl);
        activeObjectUrl = null;
      }
      const record = await saveWallpaperUrlToIdb(trimmed, forcedKind);
      set({
        wallpaperUrl: trimmed,
        wallpaperKind: record.kind,
        wallpaperName: record.name,
        wallpaperSize: 0,
        backgroundImageDataUrl: null,
      });
    },

    clearWallpaper: async () => {
      if (activeObjectUrl) {
        URL.revokeObjectURL(activeObjectUrl);
        activeObjectUrl = null;
      }
      await clearWallpaperFromIdb();
      set({
        wallpaperUrl: null,
        wallpaperName: null,
        wallpaperSize: 0,
        backgroundImageDataUrl: null,
      });
      persistAndSync({ backgroundImageDataUrl: null });
    },

    hydrateWallpaperFromIdb: async () => {
      const record = await loadWallpaperFromIdb();
      if (!record) return;
      if (record.blob) {
        if (activeObjectUrl) {
          URL.revokeObjectURL(activeObjectUrl);
        }
        const objUrl = URL.createObjectURL(record.blob);
        activeObjectUrl = objUrl;
        set({
          wallpaperUrl: objUrl,
          wallpaperKind: record.kind,
          wallpaperName: record.name,
          wallpaperSize: record.size,
        });
      } else if (record.externalUrl) {
        set({
          wallpaperUrl: record.externalUrl,
          wallpaperKind: record.kind,
          wallpaperName: record.name,
          wallpaperSize: 0,
        });
      }
    },

    updatePreferences: (patch) => persistAndSync(patch),

    updateMemoryCleaner: (patch) => {
      persistAndSync({ memoryCleaner: normalizeMemoryCleaner({ ...get().memoryCleaner, ...patch }) });
    },

    updateTerminalAi: (patch) => {
      persistAndSync({
        terminalAi: {
          ...get().terminalAi,
          ...patch,
        },
      });
    },

    updateProviders: (patch) => {
      persistAndSync({
        providers: {
          ...get().providers,
          ...patch,
        },
      });
    },

    setThemeId: (id) => persistAndSync({ themeId: id }),

    setThemePref: (pref) => persistAndSync({ themePref: pref }),

    addCustomTheme: (theme) => {
      const filtered = get().customThemes.filter((t) => t.id !== theme.id);
      persistAndSync({
        customThemes: [...filtered, theme],
        themeId: theme.id,
      });
    },

    removeCustomTheme: (id) => {
      const filtered = get().customThemes.filter((t) => t.id !== id);
      const nextThemeId =
        get().themeId === id ? DEFAULT_THEME_ID : get().themeId;
      persistAndSync({
        customThemes: filtered,
        themeId: nextThemeId,
      });
    },

    setUiStyle: (style) => {
      const { themeId } = get();
      const patch: Partial<PreferencesData> = { uiStyle: style };
      // each interface comes with its own default theme; a theme the user picked by hand stays
      const defaultFor = (s: UiStyle) =>
        s === "classic" ? PREVIOUS_DEFAULT_THEME_ID : s === "test" ? TEST_THEME_ID : DEFAULT_THEME_ID;
      const styleDefaults = [DEFAULT_THEME_ID, PREVIOUS_DEFAULT_THEME_ID, TEST_THEME_ID];
      if (style !== "tui" && styleDefaults.includes(themeId) && themeId !== defaultFor(style)) patch.themeId = defaultFor(style);
      persistAndSync(patch);
    },

    syncDomThemeAndZoom: () => {
      if (typeof document === "undefined") return;
      const state = get();
      const mode = state.getResolvedMode();
      const theme = state.getActiveTheme();
      document.documentElement.dataset.ui = uiStyleOf(state.uiStyle);
      applyThemeToDom(theme, mode);
      applySoftTone(theme, state.themePref === "soft");
      document.documentElement.style.setProperty(
        "--app-zoom",
        String(state.zoomLevel)
      );
      setAppZoom(state.zoomLevel);
      document.documentElement.style.setProperty(
        "--editor-font-size",
        `${state.editorFontSize}px`
      );
    },
  };
});

// Keep this independent of the mounted view: it also covers menus rendered in
// portals, restored wallpapers and images/videos loaded from files or URLs.
const syncWallpaperReadability = (url: string | null) => {
  if (typeof document !== "undefined") {
    document.documentElement.toggleAttribute("data-wallpaper", Boolean(url));
  }
};
syncWallpaperReadability(useSettingsStore.getState().wallpaperUrl);
useSettingsStore.subscribe((state, previous) => {
  if (state.wallpaperUrl !== previous.wallpaperUrl) syncWallpaperReadability(state.wallpaperUrl);
});
