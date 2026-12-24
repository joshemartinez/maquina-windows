import { TooltipLayer } from "./components/ui/TooltipLayer";
import { useDesktopOverlays } from "./lib/useDesktopOverlays";
import { useMemoryCleanerSync } from "./lib/useMemoryCleanerSync";
import { GlobalContextMenu } from "./components/ui/ContextMenu";
import { useProductivityEngine } from "./lib/useProductivityEngine";
import React, { useEffect, useRef } from "react";
import { TopBar } from "./components/layout/TopBar";
import { WorkspaceCanvas } from "./components/canvas/WorkspaceCanvas";
import { BottomDock } from "./components/layout/BottomDock";
import { CommandPalette } from "./components/layout/CommandPalette";
import { SettingsModal } from "./components/settings/SettingsModal";
import { VoiceOverlay } from "./components/voice/VoiceOverlay";
import { ToastHost } from "./components/layout/ToastHost";
import { useMcpBridge } from "./lib/useMcpBridge";
import { useMobileBridge } from "./lib/useMobileBridge";
import { useTerminalTurnTracker } from "./lib/useTerminalTurnTracker";
import { useAgentPilot } from "./lib/agentPilot/useAgentPilot";
import { useAgentPilotStore } from "./store/useAgentPilotStore";
import { notifyOs } from "./lib/agentPilot/osNotifyRuntime";
import { extrasFor } from "./lib/terminalExtras/controller";
import { useTerminalExtrasStore } from "./store/useTerminalExtrasStore";
import { useTerminalTabsSync } from "./lib/terminalTabsSync";
import { useTerminalViewStore } from "./store/useTerminalViewStore";
import { useTerminalAgentStore } from "./store/useTerminalAgentStore";
import { useTerminalTurnStore } from "./store/useTerminalTurnStore";
import { RecorderPanel } from "./components/recorder/RecorderPanel";
import { UsagePanel } from "./components/usage/UsagePanel";
import { DirectorPanel } from "./components/director/DirectorPanel";
import { DirectorChat } from "./components/director/DirectorChat";
import { useTeamStore } from "./store/useTeamStore";
import { TerminalView } from "./components/terminal/TerminalView";
import { BotsView } from "./components/bots/BotsView";
import { useViewStore } from "./store/useViewStore";
import { MascotLayer } from "./components/mascot/MascotLayer";
import { BoardBots } from "./components/mascot/BoardBots";
import { useMascotStore } from "./store/useMascotStore";
import { useLanguage } from "./lib/i18n";
import { IS_LINUX } from "./lib/platform";
import { useUiStore } from "./store/useUiStore";
import { useVoiceStore } from "./store/useVoiceStore";
import { useOrchestratorStore } from "./store/useOrchestratorStore";
import { MascotStudio } from "./components/mascot/MascotStudio";
import { CountdownOverlay, RecordPanelHost } from "./components/studio/RecordButton";
import { StudioEditor } from "./components/studio/StudioEditor";
import { useStudioStore } from "./store/useStudioStore";
import { useVoiceController } from "./components/voice/useVoiceController";
import { useGlobalShortcuts } from "./lib/useGlobalShortcuts";
import { useSettingsStore } from "./store/useSettingsStore";
import { useWorkspaceStore } from "./store/useWorkspaceStore";
import { Marketplace } from "./components/marketplace/Marketplace";
import { useAvatarPrewarm } from "./lib/mascot/useTeamAvatarPrewarm";
import { TuiBoot } from "./components/layout/TuiBoot";

// A workspace moved to its own window loads this page with ?workspace=; the TUI start-up plays only in the main window
const detachedWindow = new URLSearchParams(window.location.search).has("workspace");

// development only (stripped from production builds): lets the browser tests drive and inspect the board
if (import.meta.env.DEV) Object.assign(window, { __maquinaStores: { workspace: useWorkspaceStore, settings: useSettingsStore, studio: useStudioStore, orchestrator: useOrchestratorStore, team: useTeamStore, view: useViewStore, mascot: useMascotStore, ui: useUiStore, voice: useVoiceStore, language: useLanguage, terminal: useTerminalViewStore, terminalAgents: useTerminalAgentStore, terminalTurns: useTerminalTurnStore, agentPilot: useAgentPilotStore }, __maquinaPilotDebug: { notifyOs, extrasFor, extrasStore: useTerminalExtrasStore } });

export const App: React.FC = () => {
  useDesktopOverlays();
  useMemoryCleanerSync();
  useMcpBridge();
  useMobileBridge();
  useTerminalTurnTracker();
  useAgentPilot();
  useTerminalTabsSync();
  useProductivityEngine();
  const wallpaperUrl = useSettingsStore((s) => s.wallpaperUrl);
  const tui = useSettingsStore((s) => s.uiStyle === "tui") && !detachedWindow;
  const wallpaperKind = useSettingsStore((s) => s.wallpaperKind);
  const backgroundOpacity = useSettingsStore((s) => s.backgroundOpacity);
  const backgroundBlur = useSettingsStore((s) => s.backgroundBlur);
  const backgroundBrightness = useSettingsStore((s) => s.backgroundBrightness);
  const backgroundSaturation = useSettingsStore((s) => s.backgroundSaturation);
  const backgroundFit = useSettingsStore((s) => s.backgroundFit);
  const wallpaperMuted = useSettingsStore((s) => s.wallpaperMuted);
  const wallpaperVolume = useSettingsStore((s) => s.wallpaperVolume);
  const wallpaperPlaybackRate = useSettingsStore(
    (s) => s.wallpaperPlaybackRate
  );

  const tiling = useWorkspaceStore(
    (s) => s.workspaces.find((w) => w.id === s.activeWorkspaceId)?.layoutMode === "tiling"
  );
  const view = useViewStore((s) => s.view);
  const terminalInstalled = useViewStore((s) => s.availableViews.includes("terminal"));
  const bots = view === "bots";

  const openSettings = useSettingsStore((s) => s.openSettings);
  const updatePreferences = useSettingsStore((s) => s.updatePreferences);
  const syncDomThemeAndZoom = useSettingsStore((s) => s.syncDomThemeAndZoom);
  const hydrateWallpaperFromIdb = useSettingsStore(
    (s) => s.hydrateWallpaperFromIdb
  );

  const videoRef = useRef<HTMLVideoElement | null>(null);

  useVoiceController();
  useGlobalShortcuts();
  // the team's bots are worked out in quiet moments, so their first animation does not stall
  useAvatarPrewarm();

  // agents keep working with the panel closed: listen from the start so their questions are never missed
  useEffect(() => {
    void useTeamStore.getState().init();
  }, []);

  useEffect(() => {
    syncDomThemeAndZoom();
    hydrateWallpaperFromIdb();

    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const handleSchemeChange = () => syncDomThemeAndZoom();
    mq.addEventListener("change", handleSchemeChange);

    return () => {
      mq.removeEventListener("change", handleSchemeChange);
    };
  }, [
    openSettings,
    updatePreferences,
    syncDomThemeAndZoom,
    hydrateWallpaperFromIdb,
  ]);

  useEffect(() => {
    const vid = videoRef.current;
    if (!vid) return;
    vid.muted = wallpaperMuted;
    vid.volume = Math.max(0, Math.min(1, wallpaperVolume));
    vid.playbackRate = wallpaperPlaybackRate || 1;
  }, [wallpaperUrl, wallpaperMuted, wallpaperVolume, wallpaperPlaybackRate]);

  const filterCss = [
    // WebKitGTK (Linux) blurs by software on every frame over the whole window: the wallpaper blur is
    // dropped there and only the cheap brightness/saturate adjustments are kept.
    backgroundBlur > 0 && !IS_LINUX ? `blur(${backgroundBlur}px)` : "",
    backgroundBrightness !== 100 ? `brightness(${backgroundBrightness}%)` : "",
    backgroundSaturation !== 100 ? `saturate(${backgroundSaturation}%)` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const wallpaperBlur = backgroundBlur > 0 && !IS_LINUX;

  return (
    <div data-wallpaper={wallpaperUrl ? "" : undefined} className="app-root h-screen w-screen flex flex-col bg-black text-white overflow-hidden relative">
      {/* Universal Wallpaper Engine Layer (Image, GIF, WebP, Video MP4/WebM/MOV of any size & resolution) */}
      {wallpaperUrl && (
        <div className="app-wallpaper fixed inset-0 pointer-events-none z-0 overflow-hidden">
          {wallpaperKind === "video" ? (
            <video
              ref={videoRef}
              key={wallpaperUrl}
              src={wallpaperUrl}
              autoPlay
              loop
              playsInline
              muted={wallpaperMuted}
              style={{
                opacity: backgroundOpacity,
                filter: filterCss || undefined,
                objectFit: backgroundFit,
                transform: wallpaperBlur ? "scale(1.06)" : undefined,
              }}
              className="w-full h-full"
            />
          ) : (
            <img
              key={wallpaperUrl}
              src={wallpaperUrl}
              alt=""
              style={{
                opacity: backgroundOpacity,
                filter: filterCss || undefined,
                objectFit: backgroundFit,
                transform: wallpaperBlur ? "scale(1.06)" : undefined,
              }}
              className="w-full h-full"
            />
          )}
        </div>
      )}

      <TopBar />
      <main className={`app-main flex-1 min-h-0 w-full flex relative overflow-hidden bg-transparent z-10 ${
          view === "workspace" && tiling ? "pb-[68px]" : ""
        }`}>
        {terminalInstalled && <div className={view === "terminal" ? "flex flex-1 min-w-0 min-h-0" : "hidden"} aria-hidden={view !== "terminal"}>
          <TerminalView />
        </div>}
        {bots ? (
          <BotsView />
        ) : view !== "terminal" ? (
          <WorkspaceCanvas />
        ) : null}
      </main>
      {view === "workspace" && <BottomDock />}
      <CommandPalette />
      <SettingsModal />
      <Marketplace />
      <VoiceOverlay />
      <ToastHost />
      <RecorderPanel />
      <UsagePanel />
      <DirectorPanel />
      {view === "workspace" && <DirectorChat />}
      {view === "workspace" && <BoardBots />}
      {view === "workspace" && <MascotLayer />}
      <MascotStudio />
      <CountdownOverlay />
      <RecordPanelHost />
      <StudioEditor />
      <GlobalContextMenu />
      <TooltipLayer />
      {tui && <TuiBoot />}
    </div>
  );
};

export default App;
