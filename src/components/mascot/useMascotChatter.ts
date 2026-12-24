import { useCallback, useEffect, useRef } from "react";
import { useLanguage } from "../../lib/i18n";
import { CHATTER_KINDS, nextDelayMs, pickSay, readingMs, type ChatterContext, type ChatterKind, type Say } from "../../lib/mascot/chatter";
import { useProjectFacts } from "../../lib/mascot/projectFacts";
import { useMascotStore } from "../../store/useMascotStore";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";

const SAID_KEY = "maquina.mascot.said.v1";
const REMEMBER = 36;
/** Not while you are typing: wait for this long without a key */
const QUIET_KEYS_MS = 6000;
/** When it cannot speak right now it tries again soon instead of waiting the whole interval */
const RETRY_MS = 15_000;
const STARTED = Date.now();

const recentIds = (): string[] => {
  try {
    const raw = JSON.parse(localStorage.getItem(SAID_KEY) || "[]");
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string").slice(-REMEMBER) : [];
  } catch {
    return [];
  }
};
const remember = (id: string) => {
  try {
    localStorage.setItem(SAID_KEY, JSON.stringify([...recentIds().filter((x) => x !== id), id].slice(-REMEMBER)));
  } catch {
    // not remembered: it may repeat itself sooner
  }
};

interface Options {
  /** shows one bubble */
  say: (text: string, ms: number) => void;
  react: (state: "giggle" | "hello" | "done", ms: number) => void;
  /** nothing is going on that it should not interrupt (work, a chat, a recording, sleep); `forced` is when you asked for it */
  canSpeak: (forced: boolean) => boolean;
}

/**
 * The bot as a companion: every so often, when nobody is talking to it and nothing is going on, it says a joke, a
 * curiosity, something about the project or a tip. Returns `cancel` (stop what it is saying) and `speakNow`.
 */
export function useMascotChatter({ say, react, canSpeak }: Options) {
  const enabled = useMascotStore((s) => s.enabled);
  const chatter = useMascotStore((s) => s.chatter);
  const rate = useMascotStore((s) => s.chatterRate);
  const speakTick = useMascotStore((s) => s.speakTick);
  const lang = useLanguage((s) => s.lang);
  const facts = useProjectFacts();

  const latest = useRef({ facts, lang, say, react, canSpeak });
  latest.current = { facts, lang, say, react, canSpeak };
  const timers = useRef<number[]>([]);
  const lastKey = useRef(0);

  const cancel = useCallback(() => {
    timers.current.forEach((t) => window.clearTimeout(t));
    timers.current = [];
  }, []);

  const context = useCallback((): ChatterContext => {
    const { facts: f, lang: l } = latest.current;
    const nodes = useWorkspaceStore.getState().getActiveWorkspace().nodes;
    return {
      lang: l,
      hour: new Date().getHours(),
      sessionMinutes: (Date.now() - STARTED) / 60000,
      project: f ? { name: f.name, stack: f.stack, branch: f.branch, changed: f.changed, branches: f.branches, lastCommit: f.lastCommit, isRepo: f.isRepo } : undefined,
      terminals: nodes.filter((n) => n.type === "terminal").length,
      agents: nodes.filter((n) => n.type === "terminal" && Boolean(n.config.initCommand)).length,
      widgets: nodes.length,
    };
  }, []);

  /** Says it: one bubble, or two with a pause for a joke */
  const play = useCallback(
    (line: Say) => {
      cancel();
      remember(line.id);
      const { say: s, react: r } = latest.current;
      let at = 0;
      line.parts.forEach((part, i) => {
        const last = i === line.parts.length - 1;
        timers.current.push(
          window.setTimeout(() => {
            s(part, readingMs(part) + (last ? 0 : 400));
            if (last) r(line.kind === "joke" ? "giggle" : line.kind === "care" ? "done" : "hello", line.kind === "joke" ? 2600 : 1800);
          }, at)
        );
        // the punch line comes after the set-up has been read
        at += Math.max(2600, readingMs(part) * 0.75);
      });
    },
    [cancel]
  );

  const speak = useCallback(
    (forced: boolean): boolean => {
      const { kinds } = { kinds: Object.entries(useMascotStore.getState().chatterKinds).filter(([, on]) => on).map(([k]) => k as ChatterKind) };
      // "tell me something" with every kind switched off still tells something
      const allowed = forced && !kinds.length ? CHATTER_KINDS : kinds;
      const line = pickSay(context(), { kinds: allowed, recent: recentIds() });
      if (!line) return false;
      play(line);
      return true;
    },
    [context, play]
  );

  useEffect(() => {
    const onKey = () => (lastKey.current = Date.now());
    window.addEventListener("keydown", onKey, { passive: true });
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // the rhythm: a remark every so often while it is allowed to talk
  useEffect(() => {
    if (!enabled || !chatter) return;
    let timer = 0;
    const schedule = (ms: number) => {
      timer = window.setTimeout(tick, ms);
    };
    const tick = () => {
      const free = latest.current.canSpeak(false) && document.visibilityState === "visible" && Date.now() - lastKey.current > QUIET_KEYS_MS;
      if (!free) return schedule(RETRY_MS);
      if (!speak(false)) return schedule(RETRY_MS * 4);
      schedule(nextDelayMs(rate));
    };
    // the first remark comes sooner, so you notice it is there
    schedule(Math.min(nextDelayMs(rate), 40_000));
    return () => window.clearTimeout(timer);
  }, [enabled, chatter, rate, speak]);

  // "tell me something" (menu, palette, settings)
  const lastTick = useRef(speakTick);
  useEffect(() => {
    if (lastTick.current === speakTick) return;
    lastTick.current = speakTick;
    if (latest.current.canSpeak(true)) speak(true);
  }, [speakTick, speak]);

  useEffect(() => cancel, [cancel]);
  return { cancel };
}
