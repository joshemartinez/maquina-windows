import { create } from "zustand";

/**
 * Data of the productivity widgets (clock, calendar, tasks, launcher). It lives here, not inside each widget, so an alarm
 * rings and a reminder fires even when its widget is closed or minimised (see useProductivityEngine).
 */

export type Repeat = "none" | "daily" | "weekly" | "monthly" | "yearly";

export interface Alarm {
  id: string;
  /** HH:MM, 24 hours */
  time: string;
  label: string;
  /** 0 = Sunday … 6 = Saturday; empty = once */
  days: number[];
  enabled: boolean;
  /** "YYYY-MM-DD HH:MM" of the last time it rang, so it rings once per minute */
  lastRang?: string;
}

export interface TimerItem {
  id: string;
  label: string;
  totalMs: number;
  remainingMs: number;
  running: boolean;
  endsAt?: number;
}

export interface Stopwatch {
  running: boolean;
  startedAt?: number;
  elapsedMs: number;
  laps: number[];
}

export type PomodoroPhase = "focus" | "short" | "long";

export interface Pomodoro {
  phase: PomodoroPhase;
  running: boolean;
  endsAt?: number;
  remainingMs: number;
  /** Focus sessions finished in a row, to know when the long break comes */
  streak: number;
  focusMin: number;
  shortMin: number;
  longMin: number;
  /** Focus sessions finished today */
  doneToday: number;
  doneDay: string;
}

export interface Reminder {
  id: string;
  title: string;
  /** YYYY-MM-DD of the first occurrence */
  date: string;
  /** HH:MM, or empty for "sometime that day" (rings at 09:00) */
  time: string;
  repeat: Repeat;
  done: boolean;
  /** Day (YYYY-MM-DD) it last rang */
  firedOn?: string;
}

export type TaskColumn = "todo" | "doing" | "done";

export interface Task {
  id: string;
  title: string;
  column: TaskColumn;
  /** 0 normal, 1 high, 2 urgent */
  priority: 0 | 1 | 2;
  createdAt: number;
  doneAt?: number;
}

export type LauncherKind = "url" | "command" | "folder";

export interface LauncherItem {
  id: string;
  label: string;
  kind: LauncherKind;
  value: string;
}

interface Data {
  alarms: Alarm[];
  timers: TimerItem[];
  stopwatch: Stopwatch;
  pomodoro: Pomodoro;
  reminders: Reminder[];
  tasks: Task[];
  launcher: LauncherItem[];
  /** IANA time zones shown under the clock */
  zones: string[];
}

const KEY = "maquina_productivity_v1";

export const dayKey = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
export const uid = () => Math.random().toString(36).slice(2, 10);

const DEFAULTS: Data = {
  alarms: [],
  timers: [],
  stopwatch: { running: false, elapsedMs: 0, laps: [] },
  pomodoro: { phase: "focus", running: false, remainingMs: 25 * 60_000, streak: 0, focusMin: 25, shortMin: 5, longMin: 15, doneToday: 0, doneDay: dayKey() },
  reminders: [],
  tasks: [],
  launcher: [],
  zones: ["America/Mexico_City", "Europe/Madrid", "Asia/Tokyo"],
};

function load(): Data {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || "{}") as Partial<Data>;
    const arr = <T,>(v: unknown, fallback: T[]): T[] => (Array.isArray(v) ? (v as T[]) : fallback);
    return {
      alarms: arr(raw.alarms, DEFAULTS.alarms),
      timers: arr<TimerItem>(raw.timers, []).map((t) => (t.running && t.endsAt ? t : { ...t, running: false })),
      stopwatch: { ...DEFAULTS.stopwatch, ...(raw.stopwatch ?? {}) },
      pomodoro: { ...DEFAULTS.pomodoro, ...(raw.pomodoro ?? {}) },
      reminders: arr(raw.reminders, DEFAULTS.reminders),
      tasks: arr(raw.tasks, DEFAULTS.tasks),
      launcher: arr(raw.launcher, DEFAULTS.launcher),
      zones: arr<string>(raw.zones, DEFAULTS.zones),
    };
  } catch {
    return DEFAULTS;
  }
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;
function save(data: Data) {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      localStorage.setItem(KEY, JSON.stringify(data));
    } catch {
      // the widgets still work for this session
    }
  }, 250);
}

interface Actions {
  patch: (fn: (d: Data) => Partial<Data>) => void;
}

export const useProductivityStore = create<Data & Actions>((set, get) => ({
  ...load(),
  patch: (fn) => {
    set((state) => fn(state));
    const { patch: _drop, ...data } = get();
    void _drop;
    save(data);
  },
}));

// ---- helpers the widgets and the engine share -------------------------------------------------------------------------------

/** Does a reminder fall on this day (YYYY-MM-DD)? */
export function occursOn(r: Reminder, day: string): boolean {
  if (r.repeat === "none") return r.date === day;
  if (day < r.date) return false;
  const a = new Date(`${r.date}T00:00:00`);
  const b = new Date(`${day}T00:00:00`);
  switch (r.repeat) {
    case "daily":
      return true;
    case "weekly":
      return a.getDay() === b.getDay();
    case "monthly":
      return a.getDate() === b.getDate();
    case "yearly":
      return a.getDate() === b.getDate() && a.getMonth() === b.getMonth();
  }
}

export const REPEAT_LABEL: Record<Repeat, string> = {
  none: "No se repite",
  daily: "Cada día",
  weekly: "Cada semana",
  monthly: "Cada mes",
  yearly: "Cada año",
};

/** 1:23:45 or 23:45 */
export function clockText(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const two = (n: number) => String(n).padStart(2, "0");
  return h ? `${h}:${two(m)}:${two(s)}` : `${two(m)}:${two(s)}`;
}

/** The same, with tenths, for the stopwatch */
export function stopwatchText(ms: number): string {
  const t = Math.floor(ms / 100);
  const tenths = t % 10;
  const total = Math.floor(t / 10);
  const two = (n: number) => String(n).padStart(2, "0");
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  return `${h ? `${h}:` : ""}${two(m)}:${two(total % 60)}.${tenths}`;
}

export const phaseMs = (p: Pomodoro, phase: PomodoroPhase) => (phase === "focus" ? p.focusMin : phase === "short" ? p.shortMin : p.longMin) * 60_000;
