import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import type { MascotSource } from "../store/useMascotStore";
import { createThrottledWriter } from "./persistThrottle.ts";

export type ToastTone = "info" | "error" | "done" | "blocked";

export interface Toast {
  id: number;
  text: string;
  title: string;
  body?: string;
  tone: ToastTone;
  agentId?: string;
  botId?: string;
  avatar?: MascotSource | null;
  icon?: string;
  paneId?: string;
  dedupeKey?: string;
  createdAt: number;
  onClick?: () => void;
  readAt?: number;
}

export interface PushAppToastOptions {
  title: string;
  body?: string;
  tone?: ToastTone;
  agentId?: string;
  botId?: string;
  avatar?: MascotSource | null;
  icon?: string;
  paneId?: string;
  dedupeKey?: string;
  /** Kept for existing callers; floating notices always last TOAST_DURATION_MS. */
  ms?: number;
  onClick?: () => void;
}

interface ToastState {
  toasts: Toast[];
  history: Toast[];
  markRead: (id: number) => void;
  markAllRead: () => void;
  clearHistory: () => void;
  dismiss: (id: number) => void;
  dismissByPane: (paneId: string) => void;
}

export const TOAST_DURATION_MS = 5000;
export const NOTIFICATION_HISTORY_LIMIT = 200;

export const useToasts = create<ToastState>()(persist((set) => ({
  toasts: [],
  history: [],
  markRead: (id) => set((s) => ({ history: s.history.map((item) => item.id === id && !item.readAt ? { ...item, readAt: Date.now() } : item) })),
  markAllRead: () => set((s) => ({ history: s.history.map((item) => item.readAt ? item : { ...item, readAt: Date.now() }) })),
  clearHistory: () => set({ history: [] }),
  dismiss: (id) =>
    set((s) => (s.toasts.some((t) => t.id === id) ? { toasts: s.toasts.filter((t) => t.id !== id) } : s)),
  dismissByPane: (paneId) =>
    set((s) => (s.toasts.some((t) => t.paneId === paneId) ? { toasts: s.toasts.filter((t) => t.paneId !== paneId) } : s)),
}), {
  name: "maquina.notifications.v1",
  storage: createJSONStorage(() => {
    // cada toast escribe el historial dos veces (alta y autodescarte); con varios agentes
    // terminando a la vez eso serializa 200 entradas una y otra vez. La primera escritura de
    // una tanda sigue siendo síncrona y al cerrar la página se escribe lo pendiente.
    let pending: Record<string, string> = {};
    const write = createThrottledWriter(() => {
      for (const [key, value] of Object.entries(pending)) {
        try { localStorage.setItem(key, value); } catch { /* Keep the inbox available in memory. */ }
      }
      pending = {};
    });
    return {
      getItem: (key) => { try { return localStorage.getItem(key); } catch { return null; } },
      setItem: (key, value) => { pending[key] = value; write(); },
      removeItem: (key) => { try { localStorage.removeItem(key); } catch { /* Storage may be unavailable. */ } },
    };
  }),
  // Callbacks work in the current session; persisted entries navigate using their bot/pane IDs.
  partialize: (s) => ({ history: s.history.map(({ onClick: _onClick, ...item }) => item) }),
}));

let nextId = 1;
const timers = new Map<number, ReturnType<typeof setTimeout>>();
let soundHandler: ((tone: ToastTone) => void) | null = null;

export function registerToastSoundHandler(handler: (tone: ToastTone) => void): void {
  soundHandler = handler;
}

function scheduleDismiss(id: number, ms: number) {
  const prev = timers.get(id);
  if (prev) clearTimeout(prev);
  timers.set(
    id,
    setTimeout(() => {
      timers.delete(id);
      useToasts.getState().dismiss(id);
    }, ms)
  );
}

/** Pushes a floating notification card in the bottom-right corner of the app. */
export function pushAppToast(options: PushAppToastOptions): number {
  const id = Math.max(nextId++, ...useToasts.getState().history.map((item) => item.id + 1));
  nextId = id + 1;
  const now = Date.now();
  const title = options.title.trim() || "Notificación";
  const body = options.body?.trim() || undefined;
  const tone: ToastTone = options.tone ?? "info";
  const text = body ? `${title} · ${body}` : title;
  const entry: Toast = {
    id, text, title, body, tone,
    agentId: options.agentId, botId: options.botId, avatar: options.avatar,
    icon: options.icon, paneId: options.paneId, dedupeKey: options.dedupeKey,
    createdAt: now, onClick: options.onClick,
  };

  useToasts.setState((s) => {
    const filtered = s.toasts.filter((item) => {
      if (options.paneId && item.paneId === options.paneId) return false;
      if (options.dedupeKey && item.dedupeKey === options.dedupeKey) return false;
      if (now - item.createdAt < 600 && (item.title === title || item.text === text || item.text.startsWith(title))) {
        return false;
      }
      return true;
    });
    return {
      history: [entry, ...s.history.filter((item) =>
        !(now - item.createdAt < 600 && item.title === title && item.body === body && item.tone === tone &&
          item.paneId === options.paneId && item.botId === options.botId && item.agentId === options.agentId)
      )].slice(0, NOTIFICATION_HISTORY_LIMIT),
      toasts: [
        ...filtered.slice(-3),
        entry,
      ],
    };
  });

  // All floating notices share the same lifetime; history survives dismissal.
  scheduleDismiss(id, TOAST_DURATION_MS);
  soundHandler?.(tone);
  return id;
}

/** Short, non-blocking in-app notification card at the bottom-right of the window. */
export function toast(text: string, tone: ToastTone = "info", ms = TOAST_DURATION_MS): void {
  const clean = text.trim();
  if (!clean) return;
  const parts = clean.split(/\s+·\s+/);
  const title = parts[0] || clean;
  const body = parts.length > 1 ? parts.slice(1).join(" · ") : undefined;
  pushAppToast({ title, body, tone, ms });
}
