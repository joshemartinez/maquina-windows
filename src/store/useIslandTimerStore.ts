import { create } from "zustand";

/**
 * The timer the dynamic island shows: a plain countdown or a pomodoro (25 min of focus, 5 of rest, 15 after every
 * fourth round). It lives in the main window, which also tells the island when it ends; it survives a restart.
 */
export type IslandTimerKind = "timer" | "focus" | "break";
export interface IslandTimer {
  kind: IslandTimerKind;
  /** true for a pomodoro: when one stretch ends the island offers the next */
  pomodoro: boolean;
  /** total length of this stretch, ms */
  total: number;
  /** when it ends while running; null while paused */
  endsAt: number | null;
  /** time left while paused, ms */
  left: number;
  /** pomodoro round (1, 2, 3…) */
  round: number;
  /** when it ran out; the island holds the alert until it is dismissed or the next stretch starts */
  finishedAt: number | null;
}

const KEY = "maquina_island_timer_v1";
export const POMODORO = { focus: 25, short: 5, long: 15, every: 4 } as const;
const min = (m: number) => Math.round(m * 60_000);

function load(): IslandTimer | null {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || "null");
    return v && typeof v.total === "number" && ["timer", "focus", "break"].includes(v.kind) ? v : null;
  } catch {
    return null;
  }
}
function save(timer: IslandTimer | null) {
  try {
    if (timer) localStorage.setItem(KEY, JSON.stringify(timer));
    else localStorage.removeItem(KEY);
  } catch {
    // the timer just won't survive a restart
  }
}

interface State {
  timer: IslandTimer | null;
  /** a countdown of `minutes`, or a pomodoro when `pomodoro` */
  start: (minutes: number, pomodoro?: boolean) => void;
  pause: () => void;
  resume: () => void;
  /** adds minutes to the running or paused stretch */
  add: (minutes: number) => void;
  cancel: () => void;
  /** pomodoro: from focus to rest, or from rest to the next round */
  next: () => void;
  /** marks it finished once its time is up; returns true when it just did */
  tick: (now?: number) => boolean;
}

export const useIslandTimerStore = create<State>((set, get) => {
  const put = (timer: IslandTimer | null) => { save(timer); set({ timer }); };
  return {
    timer: load(),
    start: (minutes, pomodoro = false) => {
      const total = min(pomodoro ? POMODORO.focus : Math.min(24 * 60, Math.max(0.1, minutes)));
      put({ kind: pomodoro ? "focus" : "timer", pomodoro, total, endsAt: Date.now() + total, left: total, round: 1, finishedAt: null });
    },
    pause: () => {
      const t = get().timer;
      if (!t || t.endsAt === null || t.finishedAt) return;
      put({ ...t, left: Math.max(0, t.endsAt - Date.now()), endsAt: null });
    },
    resume: () => {
      const t = get().timer;
      if (!t || t.endsAt !== null || t.finishedAt) return;
      put({ ...t, endsAt: Date.now() + t.left });
    },
    add: (minutes) => {
      const t = get().timer;
      if (!t) return;
      const extra = min(minutes);
      if (t.finishedAt) put({ ...t, total: extra, left: extra, endsAt: Date.now() + extra, finishedAt: null });
      else put({ ...t, total: t.total + extra, left: t.left + extra, endsAt: t.endsAt === null ? null : t.endsAt + extra });
    },
    cancel: () => put(null),
    next: () => {
      const t = get().timer;
      if (!t?.pomodoro) return put(null);
      const toBreak = t.kind === "focus";
      const total = min(toBreak ? (t.round % POMODORO.every === 0 ? POMODORO.long : POMODORO.short) : POMODORO.focus);
      put({ ...t, kind: toBreak ? "break" : "focus", round: toBreak ? t.round : t.round + 1, total, left: total, endsAt: Date.now() + total, finishedAt: null });
    },
    tick: (now = Date.now()) => {
      const t = get().timer;
      if (!t || t.finishedAt || t.endsAt === null || now < t.endsAt) return false;
      put({ ...t, left: 0, endsAt: null, finishedAt: now });
      return true;
    },
  };
});
