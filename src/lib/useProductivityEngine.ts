import { useEffect } from "react";
import { dayKey, occursOn, phaseMs, useProductivityStore, type PomodoroPhase } from "../store/useProductivityStore";
import { notifyDesktop } from "./notify";
import { toast } from "./toast";

let audio: AudioContext | null = null;

/** A short chime made with the audio API (no sound files to ship). */
export function playChime(kind: "alarm" | "soft" = "alarm"): void {
  try {
    audio ??= new AudioContext();
    const ctx = audio;
    if (ctx.state === "suspended") void ctx.resume();
    const notes = kind === "alarm" ? [880, 1175, 880, 1175, 880] : [660, 880];
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const t = ctx.currentTime + i * 0.22;
      osc.frequency.value = freq;
      osc.type = "sine";
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.18, t + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.2);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.22);
    });
  } catch {
    // no audio device: the toast and the notification still tell the user
  }
}

function ring(title: string, body: string, kind: "alarm" | "soft" = "alarm") {
  void notifyDesktop(title, body, { tone: kind === "alarm" ? "blocked" : "done" });
  playChime(kind);
}

const PHASE_NAME: Record<PomodoroPhase, string> = { focus: "Enfoque", short: "Pausa corta", long: "Pausa larga" };

/**
 * One tick a second, for the whole app: rings alarms, ends timers and pomodoro phases, and fires calendar reminders.
 * Mounted once in App, so none of it depends on a widget being open.
 */
export function useProductivityEngine(): void {
  useEffect(() => {
    const tick = () => {
      const now = new Date();
      const nowMs = now.getTime();
      const today = dayKey(now);
      const hhmm = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
      const stamp = `${today} ${hhmm}`;
      const s = useProductivityStore.getState();

      // alarms
      const dueAlarms = s.alarms.filter((a) => a.enabled && a.time === hhmm && a.lastRang !== stamp && (a.days.length === 0 || a.days.includes(now.getDay())));
      if (dueAlarms.length) {
        dueAlarms.forEach((a) => ring(a.label || "Alarma", a.time));
        s.patch((d) => ({
          alarms: d.alarms.map((a) => (dueAlarms.some((x) => x.id === a.id) ? { ...a, lastRang: stamp, enabled: a.days.length === 0 ? false : a.enabled } : a)),
        }));
      }

      // timers
      const doneTimers = s.timers.filter((t) => t.running && t.endsAt && t.endsAt <= nowMs);
      if (doneTimers.length) {
        doneTimers.forEach((t) => ring(t.label || "Temporizador", "Se acabó el tiempo"));
        s.patch((d) => ({ timers: d.timers.map((t) => (doneTimers.some((x) => x.id === t.id) ? { ...t, running: false, remainingMs: 0, endsAt: undefined } : t)) }));
      }

      // pomodoro: a finished phase starts the next one by itself
      const p = s.pomodoro;
      if (p.running && p.endsAt && p.endsAt <= nowMs) {
        const finishedFocus = p.phase === "focus";
        const streak = finishedFocus ? p.streak + 1 : p.phase === "long" ? 0 : p.streak;
        const next: PomodoroPhase = finishedFocus ? (streak % 4 === 0 ? "long" : "short") : "focus";
        const doneToday = (p.doneDay === today ? p.doneToday : 0) + (finishedFocus ? 1 : 0);
        ring(finishedFocus ? "Sesión de enfoque terminada" : `${PHASE_NAME[p.phase]} terminada`, `Toca: ${PHASE_NAME[next].toLowerCase()}`, "soft");
        const ms = phaseMs(p, next);
        s.patch(() => ({ pomodoro: { ...p, phase: next, streak, doneToday, doneDay: today, remainingMs: ms, endsAt: nowMs + ms, running: true } }));
      }

      // reminders (a reminder with no time rings at 09:00)
      const dueReminders = s.reminders.filter((r) => !r.done && r.firedOn !== today && occursOn(r, today) && (r.time || "09:00") <= hhmm);
      // a one-off reminder whose day passed while the app was closed still rings, once
      const missed = s.reminders.filter((r) => !r.done && r.repeat === "none" && r.date < today && r.firedOn === undefined);
      const all = [...dueReminders, ...missed.filter((m) => !dueReminders.includes(m))];
      if (all.length) {
        all.forEach((r) => ring(r.title, r.date < today ? `Era el ${r.date}` : r.time || "Hoy"));
        s.patch((d) => ({ reminders: d.reminders.map((r) => (all.some((x) => x.id === r.id) ? { ...r, firedOn: today } : r)) }));
      }
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, []);
}
