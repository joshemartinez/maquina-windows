import React from "react";
import ReactDOM from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import "./fonts.css";
import "./index.css";
import "./classic-ui.css";
import "./glass-ui.css";
import "./test-ui.css";
import "./frame-ui.css";
import "./linux-perf.css";
import "./tui.css";
import "./tui-icons.css";
import { IS_LINUX } from "./lib/platform";
import { isTauriEnvironment, ptySetPersistent } from "./lib/tauriBridge";
import { startDomTranslation } from "./lib/i18n/dom";
import { skipAnimationIterationEvents } from "./lib/animationEvents";
import { trackScreenScale } from "./lib/svgZoom";
import { homeFolder, learnHomeFolder } from "./lib/homeFolder";
import { useSettingsStore } from "./store/useSettingsStore";
import { applyInstalledComponents } from "./store/useViewStore";
import { adoptPromotedBots } from "./lib/mascot/promoted";
import { startAppSounds } from "./lib/appSounds";
import { installUiErrorLog, logReactUiError, startUiHeartbeat } from "./lib/uiHealth";
import { AppErrorBoundary, UiRecovery, reloadMaquina } from "./components/layout/AppErrorBoundary";

// every uncaught error of this window goes to logs/ui-errors.log, so a blank screen leaves a trace
installUiErrorLog();

// Linux/Omarchy (WebKitGTK): activa el renderizado ligero de linux-perf.css
if (IS_LINUX) document.documentElement.classList.add("platform-linux");

const App = React.lazy(async () => {
  // the first projects open in this folder, and the app builds them as it loads: only the very first start waits for it
  const learnt = isTauriEnvironment() ? learnHomeFolder() : null;
  if (!homeFolder()) await learnt;
  const [app, selection] = await Promise.all([
    import('./App'),
    isTauriEnvironment() ? invoke("installed_components").catch(() => null) : null,
  ]);
  applyInstalledComponents(selection);
  return app;
});
const StudioHud = React.lazy(() => import('./components/studio/StudioHud').then(m => ({ default: m.StudioHud })));
const DesktopOverlay = React.lazy(() => import('./components/desktop/DesktopOverlay').then(m => ({ default: m.DesktopOverlay })));
const DesktopIsland = React.lazy(() => import('./components/desktop/DesktopIsland').then(m => ({ default: m.DesktopIsland })));

// The small recording bar is another window that loads this same page with ?hud=1
const isHud = new URLSearchParams(window.location.search).has("hud");
const desktop = new URLSearchParams(window.location.search).get("desktop");
const isDesktop = desktop === "dock";
const isIsland = desktop === "island";
const auxiliary = isHud || isDesktop || isIsland;

// The startup screen uses the saved light/dark mode before the lazy app renders.
if (!auxiliary && useSettingsStore.getState().uiStyle === "tui") useSettingsStore.getState().syncDomThemeAndZoom();

// The Rust side reads this choice when the first terminal starts, so it must be written before anything renders
if (!auxiliary) void ptySetPersistent(useSettingsStore.getState().persistentTerminals).catch(() => {});

// A bot of yours that is now part of the library becomes the library's (Godot), before anything is drawn
if (!auxiliary) adoptPromotedBots();
// el motor de audio se carga en diferido dentro de appSounds: aquí solo se arranca
if (!auxiliary) startAppSounds();

// the main window tells the native watchdog it is alive and drawing (outside React, so it keeps going if React fails)
if (!auxiliary) startUiHeartbeat();

// endless animations stay on the GPU instead of waking the page on every frame
skipAnimationIterationEvents();
trackScreenScale();

// the page is put in the chosen language as React draws it, so no text shows in Spanish first
startDomTranslation();

let showingFatalRecovery = false;
const root = ReactDOM.createRoot(document.getElementById("root") as HTMLElement, {
  onUncaughtError(error, info) {
    logReactUiError("interfaz-raíz", error, info.componentStack);
    if (auxiliary || showingFatalRecovery) return;
    showingFatalRecovery = true;
    window.setTimeout(() => root.render(<UiRecovery onRetry={reloadMaquina} />), 0);
  },
});
root.render(
  <React.StrictMode><AppErrorBoundary showPanel={!auxiliary}><React.Suspense fallback={null}>{isIsland ? <DesktopIsland /> : isDesktop ? <DesktopOverlay /> : isHud ? <StudioHud /> : <App />}</React.Suspense></AppErrorBoundary></React.StrictMode>
);
