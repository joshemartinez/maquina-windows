import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isTauriEnvironment } from "./tauriBridge";
import { pageHealth } from "./uiHealthRules";

/**
 * The page's side of the native watchdog (src-tauri/src/watchdog.rs) and of the black-screen recovery.
 *
 * The main window is black underneath (tauri.conf.json backgroundColor and the dark themes), so a page that is alive but
 * draws nothing looks like a black window. Two things are reported so Rust can tell that case apart from a hang:
 * - the heartbeat, every few seconds, now says whether the page is visible, whether the interface is on the page, and
 *   whether a frame was drawn since the last beat (one requestAnimationFrame per beat: it only fires when the
 *   compositor produces frames, so a stuck GPU/compositor shows up as beats with no frame);
 * - every uncaught error goes to logs/ui-errors.log, so a blank screen leaves a trace.
 */

let heartbeatStarted = false;

/** Starts the main window's heartbeat. Lives outside React so a crashed interface keeps reporting how it is. */
export function startUiHeartbeat(): void {
  if (heartbeatStarted || !isTauriEnvironment() || getCurrentWindow().label !== "main") return;
  heartbeatStarted = true;
  let frameSeen = true;
  let hiddenSinceLastBeat = false;
  const probe = () => {
    frameSeen = false;
    requestAnimationFrame(() => { frameSeen = true; });
  };
  const beat = () => {
    const health = pageHealth(
      document.visibilityState === "visible",
      hiddenSinceLastBeat,
      document.getElementById("root")?.childElementCount ?? 0,
      frameSeen,
    );
    hiddenSinceLastBeat = document.visibilityState !== "visible";
    void invoke("ui_heartbeat", { health }).catch(() => {});
    probe();
  };
  beat();
  setInterval(beat, 5000);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") beat();
    else hiddenSinceLastBeat = true;
  });
  window.addEventListener("focus", beat);
}

const recent = new Map<string, number>();
let minuteStart = 0;
let minuteCount = 0;

export type RecoverablePanel = "ide" | "editor";
type PanelAction = "abierto" | "mostrado" | "oculto" | "cerrado" | "reintento";
const panelTransitions: { at: number; panel: RecoverablePanel; id: string; action: PanelAction }[] = [];

/** Keep recent panel changes in memory and include them only when writing an error. */
export function recordPanelTransition(panel: RecoverablePanel, id: string, action: PanelAction): void {
  panelTransitions.push({ at: Date.now(), panel, id, action });
  if (panelTransitions.length > 12) panelTransitions.shift();
}

/** Writes an error to logs/ui-errors.log: the same message at most every 10 s, and at most 20 lines a minute. */
export function logUiError(kind: string, message: string, detail?: string): void {
  if (!isTauriEnvironment()) return;
  const now = Date.now();
  const key = kind + "\u0000" + message;
  if (now - (recent.get(key) ?? 0) < 10_000) return;
  if (now - minuteStart > 60_000) {
    minuteStart = now;
    minuteCount = 0;
  }
  if (++minuteCount > 20) return;
  recent.set(key, now);
  if (recent.size > 200) recent.clear();
  let label = "main";
  try { label = getCurrentWindow().label; } catch { /* not in a Tauri window */ }
  const transitions = panelTransitions.map(({ at, panel, id, action }) => `-${Math.max(0, now - at)} ms ${panel} [${id}] ${action}`);
  const report = [transitions.length ? `--- transiciones de panel ---\n${transitions.join("\n")}` : "", detail].filter(Boolean).join("\n");
  void invoke("ui_error_log", { window: label, kind, message: message.slice(0, 2000), detail: report.slice(0, 8000) || null }).catch(() => {});
}

function describe(reason: unknown): [string, string | undefined] {
  if (reason instanceof Error) return [reason.name + ": " + reason.message, reason.stack];
  try { return [typeof reason === "string" ? reason : JSON.stringify(reason), undefined]; } catch { return [String(reason), undefined]; }
}

export function logReactUiError(kind: string, error: unknown, componentStack?: string | null, context?: string): void {
  const [message, stack] = describe(error);
  logUiError(kind, message || "error", [context, componentStack && `--- componentes ---${componentStack}`, stack].filter(Boolean).join("\n"));
}

let errorsInstalled = false;

/** Sends every uncaught error and unhandled promise rejection of this window to the log. */
export function installUiErrorLog(): void {
  if (errorsInstalled || !isTauriEnvironment()) return;
  errorsInstalled = true;
  window.addEventListener("error", (event) => {
    const [message, stack] = event.error !== undefined && event.error !== null ? describe(event.error) : [event.message, undefined];
    logUiError("error", message || "error", [stack, event.filename ? `${event.filename}:${event.lineno}:${event.colno}` : ""].filter(Boolean).join("\n") || undefined);
  });
  window.addEventListener("unhandledrejection", (event) => {
    const [message, stack] = describe(event.reason);
    logUiError("promesa", message, stack);
  });
}
