import { useEffect, useRef } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isTauriEnvironment, memoryConfigure } from "./tauriBridge";
import { backendConfig, errorText, etaText, type MemCleanRecord, type MemForecastAlert, type MemLeak } from "./memoryCleaner";
import { formatBytes } from "./systemStatsFormat";
import { useSettingsStore } from "../store/useSettingsStore";
import { cleanedToast, useMemoryCleanerStore } from "../store/useMemoryCleanerStore";
import { pushAppToast } from "./toast";
import { t } from "./i18n";

let notifyPermission: Promise<boolean> | null = null;

/**
 * A program that leaks passed 1 GB (or one more GB): a toast when Maquina is in front, a Windows notification when
 * the user is elsewhere — that is when a leak goes unnoticed.
 */
export async function announceLeak(leak: MemLeak): Promise<void> {
  const count = leak.pids?.length ?? 1;
  const name = count > 1 ? `${leak.name} ×${count}` : leak.name;
  const title = t("{name} no para de crecer", { name });
  const body = t("Ya usa {size} y crece {rate} por minuto. Recórtalo o ciérralo en Liberar memoria.", {
    size: formatBytes(leak.current),
    rate: formatBytes(leak.perMinute),
  });
  await notifyUser(title, body, `memory-leak-${leak.name}`);
}

/** The commit charge (or RAM, with the automatic mode off) will run out soon at the current pace. */
export async function announceForecast(alert: MemForecastAlert): Promise<void> {
  const eta = t(etaText(alert.secs));
  const title = alert.kind === "commit" ? t("La memoria se acabará en {eta}", { eta }) : t("La RAM se llenará en {eta}", { eta });
  const body = alert.app
    ? t("{app} es lo que más ha crecido (+{size}). Ciérralo o recórtalo antes de que los programas empiecen a fallar.", { app: alert.app, size: formatBytes(alert.grown) })
    : t("Cierra programas que no uses antes de que empiecen a fallar.");
  await notifyUser(title, body, "memory-forecast");
}

/** A toast when Maquina is in front; a Windows notification when the user is elsewhere. */
async function notifyUser(title: string, body: string, dedupeKey: string): Promise<void> {
  let focused = true;
  try {
    const win = getCurrentWindow();
    const [isFocused, minimized, visible] = await Promise.all([win.isFocused(), win.isMinimized(), win.isVisible()]);
    focused = isFocused && !minimized && visible;
  } catch {
    // outside Tauri: the toast
  }
  if (focused) {
    pushAppToast({ title, body, tone: "info", dedupeKey });
    return;
  }
  try {
    const api = await import("@tauri-apps/plugin-notification");
    notifyPermission ??= (async () => (await api.isPermissionGranted()) || (await api.requestPermission()) === "granted")();
    if (await notifyPermission) api.sendNotification({ title, body });
    else pushAppToast({ title, body, tone: "info", dedupeKey });
  } catch {
    pushAppToast({ title, body, tone: "info", dedupeKey });
  }
}

/**
 * Keeps the memory cleaner's backend in step with the settings (automatic mode, leak watch, exclusions, global
 * shortcut), asks for administrator rights at startup when the user chose so, and passes the backend's records to
 * the panel. Main window only, so UAC is never asked twice.
 */
export function useMemoryCleanerSync() {
  const settings = useSettingsStore((s) => s.memoryCleaner);
  const lastShortcutError = useRef("");

  useEffect(() => {
    if (!isTauriEnvironment() || getCurrentWindow().label !== "main") return;
    memoryConfigure(backendConfig(settings))
      .then(() => {
        lastShortcutError.current = "";
      })
      .catch((e) => {
        const text = errorText(e);
        if (text === lastShortcutError.current) return;
        lastShortcutError.current = text;
        pushAppToast({ title: t("Liberar memoria"), body: text, tone: "error", dedupeKey: "memory-cleaner-shortcut" });
      });
  }, [settings]);

  useEffect(() => {
    if (!isTauriEnvironment() || getCurrentWindow().label !== "main") return;
    if (useSettingsStore.getState().memoryCleaner.elevateOnStart) void useMemoryCleanerStore.getState().elevate();
    let stop: (() => void) | undefined;
    let alive = true;
    void listen<MemCleanRecord>("memory-cleaner-record", (event) => {
      const record = event.payload;
      useMemoryCleanerStore.getState().receive(record);
      // a cleaning from the global shortcut happened outside the window: say what it did
      if (record.source === "shortcut" && record.verdict === "pending") cleanedToast(record);
    }).then((unlisten) => {
      if (alive) stop = unlisten;
      else unlisten();
    });
    let stopLeaks: (() => void) | undefined;
    void listen<MemLeak>("memory-cleaner-leak", (event) => {
      if (useSettingsStore.getState().memoryCleaner.leakNotify) void announceLeak(event.payload);
    }).then((unlisten) => {
      if (alive) stopLeaks = unlisten;
      else unlisten();
    });
    let stopForecast: (() => void) | undefined;
    void listen<MemForecastAlert>("memory-cleaner-forecast", (event) => void announceForecast(event.payload)).then((unlisten) => {
      if (alive) stopForecast = unlisten;
      else unlisten();
    });
    return () => {
      alive = false;
      stop?.();
      stopLeaks?.();
      stopForecast?.();
    };
  }, []);
}
