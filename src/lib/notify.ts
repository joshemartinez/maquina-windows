import { getCurrentWindow } from "@tauri-apps/api/window";
import { SYNTH_SOUND, playSoundEffect } from "./buttonSounds";
import { isTauriEnvironment } from "./tauriBridge";
import { useTerminalAgentStore, type TerminalAgentStatus } from "../store/useTerminalAgentStore";
import { useSettingsStore } from "../store/useSettingsStore";
import type { MascotSource } from "../store/useMascotStore";
import { pushAppToast, registerToastSoundHandler, type ToastTone } from "./toast";
import { notifyOs } from "./agentPilot/osNotifyRuntime";
import doneSoundUrl from "../assets/sounds/agent-done.wav";
import requestSoundUrl from "../assets/sounds/agent-request.wav";

export interface NotifyOptions {
  tone?: ToastTone;
  agentId?: string;
  botId?: string;
  avatar?: MascotSource | null;
  icon?: string;
  paneId?: string;
  dedupeKey?: string;
  onClick?: () => void;
}

/**
 * Shows an in-app floating notification card in the bottom-right corner
 * (instead of sending alerts to the Windows Notification Center).
 */
export async function notifyDesktop(title: string, body: string, options?: NotifyOptions): Promise<void> {
  const tone: ToastTone =
    options?.tone ??
    (/necesita|permiso|aprobaci|approval|allow|pregunta/i.test(`${title} ${body}`) ? "blocked" : "done");
  pushAppToast({
    title,
    body,
    tone,
    agentId: options?.agentId,
    botId: options?.botId,
    avatar: options?.avatar,
    icon: options?.icon,
    paneId: options?.paneId,
    dedupeKey: options?.dedupeKey,
    onClick: options?.onClick,
  });
  if (!isTauriEnvironment()) return;
  if (typeof document !== "undefined" && (document.hidden || !document.hasFocus())) requestAttentionOnce();
}

let lastSoundAt = 0;

/** Asks Windows to flash the taskbar button once per absence: an agent that finishes many short turns while the
 * user is away must not call the window hundreds of times (each request is a native call on the window's thread). */
let attentionPending = false;
if (typeof window !== "undefined") window.addEventListener("focus", () => { attentionPending = false; });
export function requestAttentionOnce(): void {
  if (attentionPending || !isTauriEnvironment()) return;
  attentionPending = true;
  void getCurrentWindow().requestUserAttention(2).catch(() => { attentionPending = false; });
}

/** A finished agent is announced at most once a minute while nobody looks at it: a long session alternates short
 * bursts of work and pauses, and each pause would otherwise bring another card, sound and island notice. */
export const DONE_NOTICE_GAP_MS = 60_000;

function playFallbackTone(kind: "done" | "blocked"): void {
  try {
    const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const now = ctx.currentTime;
    const notes = kind === "blocked" ? [523.25, 440] : [587.33, 880];
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, now + i * 0.11);
      gain.gain.setValueAtTime(0.001, now + i * 0.11);
      gain.gain.exponentialRampToValueAtTime(0.16, now + i * 0.11 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.11 + 0.24);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + i * 0.11);
      osc.stop(now + i * 0.11 + 0.25);
    });
    setTimeout(() => void ctx.close().catch(() => {}), 700);
  } catch {
    // ignore audio fallback errors
  }
}

/** Plays Maquina's notification sound: "agent-done" when an agent finishes, "agent-request" when it needs the user
 * (both made by scripts/generateNotificationSounds.mjs). */
export function playNotificationSound(kind: "done" | "blocked"): void {
  const now = Date.now();
  if (now - lastSoundAt < 450) return;
  lastSoundAt = now;
  const settings = useSettingsStore.getState();
  if (kind === "done" && settings.completionSound !== SYNTH_SOUND) {
    // a recorded effect of the button pack; Maquina's own notice if it cannot play
    void playSoundEffect(settings.completionSound, { volume: 0.85, lofi: settings.soundLofi, pitch: 0 }).then((ok) => {
      if (!ok) playDefaultNotice(kind);
    });
    return;
  }
  playDefaultNotice(kind);
}

function playDefaultNotice(kind: "done" | "blocked"): void {
  try {
    const audio = new Audio(kind === "blocked" ? requestSoundUrl : doneSoundUrl);
    audio.volume = 0.85;
    const played = audio.play();
    if (played) {
      void played.catch(() => playFallbackTone(kind));
    }
  } catch {
    playFallbackTone(kind);
  }
}

registerToastSoundHandler((tone) => {
  if (!useSettingsStore.getState().agentNotificationSound) return;
  playNotificationSound(tone === "blocked" || tone === "error" ? "blocked" : "done");
});

const IDLE_MS = 6000;
const AGENT_IDLE_MS = 2200;
const MIN_BURST_MS = 2000;
const MIN_BURST_CHARS = 2000;
const BOOT_GRACE_MS = 1800;

// OSC sequences (window title, hyperlinks, …) end in BEL too, so they must not count as a "bell"
const OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const OSC_NOTIFY = /\x1b\](?:9|777;notify);([^\x07\x1b]*)/;
const OSC_7501 = /\x1b\]7501;([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
const ANSI_ESCAPE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

const SPINNER_OR_WORKING_RE =
  /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏◐◓◑◒⣾⣽⣻⢿⡿⣟⣯⣷]|(?:esc|ctrl\+c)\s+to\s+(?:interrupt|cancel)|thinking(?:\.\.\.|…)|working(?:\.\.\.|…)|generating(?:\.\.\.|…)/i;
const TITLE_WORKING_RE =
  /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏◐◓◑◒⣾⣽⣻⢿⡿⣟⣯⣷✳✶✢✽]|(?:\b(?:working|thinking|running)\b)/i;
const APPROVAL_PROMPT_RE =
  /(?:\[y\/n\]|\(y\/n\)|\[Y\/n\]|\[y\/N\]|yes,\s*allow|allow\s+(?:once|always|this|tool|command|edit|bash|read|write)|do you want to (?:proceed|run|allow|make|edit|create|delete|execute)|would you like to (?:proceed|run|allow)|approve\b|requires?\s+approval|permission\s+requested|waiting\s+for\s+(?:your\s+)?(?:input|approval|confirmation)|¿(?:deseas|quieres)\s+(?:permitir|ejecutar|continuar))/i;

export function isApprovalPrompt(text: string): boolean {
  if (!text) return false;
  const tail = text.slice(-600);
  return APPROVAL_PROMPT_RE.test(tail);
}

export interface ActivityNotifierOptions {
  paneId?: string;
  isLooking?: () => boolean;
  isSoundEnabled?: () => boolean;
  getContextLabel?: () => string;
  getTailText?: () => string;
}

export interface ActivityNotifier {
  onInput: (data: string) => void;
  onTitle: (title: string) => void;
  onOsc7501: (payload: string) => void;
  onOutput: (data: string) => void;
  onExit: () => void;
  dispose: () => void;
}

/**
 * Watches one terminal pane, tracks its agent's status ("idle" | "working" | "done" | "blocked"),
 * plays the notification sounds, raises in-app toasts when an unfocused agent
 * finishes or needs attention, and sends OS notifications when the window is in the background.
 */
export function createActivityNotifier(
  getTitle: () => string,
  isEnabled: () => boolean,
  options: ActivityNotifierOptions = {}
): ActivityNotifier {
  const { paneId, isLooking, isSoundEnabled = () => true, getContextLabel, getTailText } = options;
  const createdAt = Date.now();
  let burstStart = 0;
  let lastOutput = 0;
  let chars = 0;
  let visibleChars = 0;
  let chunks = 0;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let bellTimer: ReturnType<typeof setTimeout> | null = null;
  let lastToast = 0;
  let lastDoneNotice = 0;

  let typedSinceEnter = 0;
  let lastEnterAt = 0;
  let turnActive = false;
  let hasTurnOutput = false;
  let workStartedAt = 0;
  let hadTitleSpinner = false;

  const inBackground = () => document.hidden || !document.hasFocus();
  const lookingAtPane = () => (isLooking ? isLooking() : !inBackground());
  const getAgent = () => (paneId ? useTerminalAgentStore.getState().sessions[paneId] : undefined);

  const toastDesktop = (title: string, body: string) => {
    const now = Date.now();
    if (now - lastToast < 3000) return;
    lastToast = now;
    const session = getAgent();
    void notifyDesktop(title, body, { paneId, agentId: session?.id });
  };

  const resetBurst = () => {
    burstStart = 0;
    chars = 0;
    visibleChars = 0;
    chunks = 0;
  };

  const clearTimers = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (bellTimer) {
      clearTimeout(bellTimer);
      bellTimer = null;
    }
  };

  const startWorking = (withOutput: boolean) => {
    if (!paneId) return;
    const session = getAgent();
    if (!session) return;
    if (!turnActive) {
      turnActive = true;
      workStartedAt = Date.now();
    }
    if (withOutput) hasTurnOutput = true;
    if (session.status !== "working") {
      useTerminalAgentStore.getState().setStatus(paneId, "working");
    }
  };

  const finishAgentTurn = (kind: "done" | "blocked", detail?: string) => {
    clearTimers();
    const workedMs = workStartedAt ? Date.now() - workStartedAt : lastOutput - burstStart;
    turnActive = false;
    hasTurnOutput = false;
    workStartedAt = 0;
    hadTitleSpinner = false;
    resetBurst();

    if (!paneId) return;
    const session = getAgent();
    if (!session) return;

    const looking = lookingAtPane();
    const prevStatus: TerminalAgentStatus = session.status;

    if (kind === "blocked") {
      useTerminalAgentStore.getState().setStatus(paneId, "blocked");
      if (prevStatus !== "blocked" && isSoundEnabled()) {
        playNotificationSound("blocked");
      }
      if (!looking && prevStatus !== "blocked") {
        const body = detail?.trim() || getContextLabel?.() || getTitle();
        useTerminalAgentStore.getState().pushToast({
          paneId,
          agentId: session.id,
          agentName: session.name,
          status: "blocked",
          title: `${session.name} te necesita`,
          body,
        });
        void notifyOs(`${session.name} te necesita`, body);
        if (inBackground()) requestAttentionOnce();
      }
      return;
    }

    // kind === "done"
    if (looking) {
      useTerminalAgentStore.getState().setStatus(paneId, "idle");
      if (workedMs >= 8000 && isSoundEnabled()) {
        playNotificationSound("done");
      }
      return;
    }

    useTerminalAgentStore.getState().setStatus(paneId, "done");
    const now = Date.now();
    // already announced a moment ago and still unseen: the status is enough
    if (prevStatus === "done" || now - lastDoneNotice < DONE_NOTICE_GAP_MS) return;
    lastDoneNotice = now;
    if (isSoundEnabled()) {
      playNotificationSound("done");
    }
    if (isEnabled()) {
      const body = detail?.trim() || getContextLabel?.() || getTitle();
      useTerminalAgentStore.getState().pushToast({
        paneId,
        agentId: session.id,
        agentName: session.name,
        status: "done",
        title: `${session.name} terminó`,
        body,
      });
      void notifyOs(`${session.name} terminó`, body);
      if (inBackground()) requestAttentionOnce();
    }
  };

  const applyOsc7501 = (raw: string) => {
    if (!paneId || !getAgent()) return;
    let statusWord = raw.trim().toLowerCase();
    if (raw.trim().startsWith("{")) {
      try {
        const parsed = JSON.parse(raw.trim()) as { status?: string };
        if (parsed.status) statusWord = parsed.status.toLowerCase();
      } catch {
        // ignore malformed json
      }
    }
    if (statusWord === "working") {
      startWorking(true);
    } else if (statusWord === "blocked" || statusWord === "error") {
      finishAgentTurn("blocked");
    } else if (statusWord === "done" || statusWord === "idle") {
      if (turnActive || getAgent()?.status === "working" || getAgent()?.status === "blocked") {
        finishAgentTurn("done");
      } else {
        useTerminalAgentStore.getState().setStatus(paneId, "idle");
      }
    }
  };

  const onIdle = () => {
    idleTimer = null;
    const session = getAgent();
    if (session && paneId) {
      if (turnActive && hasTurnOutput) {
        const tail = getTailText?.() ?? "";
        finishAgentTurn(isApprovalPrompt(tail) ? "blocked" : "done");
        return;
      }
      if (turnActive && !hasTurnOutput) {
        turnActive = false;
        workStartedAt = 0;
        useTerminalAgentStore.getState().setStatus(paneId, "idle");
        resetBurst();
        return;
      }
    }

    const worked = lastOutput - burstStart >= MIN_BURST_MS || chars >= MIN_BURST_CHARS;
    if (worked && isEnabled() && inBackground()) {
      toastDesktop(getTitle(), "Terminó o está esperando tu respuesta");
    }
    resetBurst();
  };

  const scheduleIdle = (ms: number) => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(onIdle, ms);
  };

  return {
    onInput(data) {
      if (!paneId) return;
      const session = getAgent();
      if (data === "\x03") {
        // User pressed Ctrl+C: cancel active turn quietly if output stops
        typedSinceEnter = 0;
        if (turnActive) {
          scheduleIdle(700);
          turnActive = false;
          hasTurnOutput = false;
          if (session && session.status === "working") {
            useTerminalAgentStore.getState().setStatus(paneId, "idle");
          }
        }
        return;
      }
      if (data.includes("\r") || data.includes("\n")) {
        lastEnterAt = Date.now();
        if (session && (typedSinceEnter > 0 || session.status === "blocked" || session.status === "done")) {
          startWorking(false);
          scheduleIdle(5500);
        }
        typedSinceEnter = 0;
        return;
      }
      if (data === "\x7f" || data === "\b") {
        typedSinceEnter = Math.max(0, typedSinceEnter - 1);
      } else if (!data.startsWith("\x1b") && !/[\x00-\x1f]/.test(data)) {
        typedSinceEnter += data.length;
      } else if (data.length > 6 && !data.startsWith("\x1b[")) {
        // Bracketed paste or multi-char input
        typedSinceEnter += data.length;
      }
    },
    onTitle(title) {
      if (!paneId || !getAgent()) return;
      const now = Date.now();
      if (TITLE_WORKING_RE.test(title)) {
        if (now - createdAt > BOOT_GRACE_MS || lastEnterAt > 0) {
          hadTitleSpinner = true;
          startWorking(true);
          scheduleIdle(AGENT_IDLE_MS);
        }
      } else if (hadTitleSpinner && turnActive) {
        hadTitleSpinner = false;
        scheduleIdle(650);
      }
    },
    onOsc7501(payload) {
      applyOsc7501(payload);
    },
    onOutput(data) {
      const now = Date.now();
      if (!burstStart || now - lastOutput > 2500) {
        burstStart = now;
        chars = 0;
        visibleChars = 0;
        chunks = 0;
      }
      lastOutput = now;
      chars += data.length;
      chunks += 1;

      // Early-exits: sin ESC ni BEL no hay OSC que buscar ni secuencias que limpiar. La mayor
      // parte del output de una terminal es texto plano y sale de aquí sin tocar una sola regex.
      const hasEsc = data.includes("\x1b");
      const hasBel = data.includes("\x07");
      const bellOutsideOsc = () => (hasEsc ? data.replace(OSC, "").includes("\x07") : hasBel);

      if (hasEsc && data.includes("]7501;")) {
        for (const match of data.matchAll(OSC_7501)) {
          applyOsc7501(match[1]);
        }
      }

      const visible = hasEsc ? data.replace(ANSI_ESCAPE, "") : data;
      const trimmedVisible = visible.trim();
      visibleChars += trimmedVisible.length;

      const session = getAgent();
      if (session && paneId) {
        const afterBoot = now - createdAt > BOOT_GRACE_MS;
        const afterEnter = lastEnterAt > 0 && now - lastEnterAt < 4000 && trimmedVisible.length > 0;
        const hasSpinner = afterBoot && SPINNER_OR_WORKING_RE.test(visible);
        const sustainedBurst = afterBoot && now - burstStart >= 900 && chunks >= 4 && visibleChars >= 45;

        if (turnActive) {
          if (trimmedVisible.length > 0 || hasSpinner) {
            hasTurnOutput = true;
          }
        } else if (afterEnter || hasSpinner || sustainedBurst) {
          startWorking(true);
        }

        const osc = hasEsc ? OSC_NOTIFY.exec(data) : null;
        if (osc) {
          const msg = osc[1].trim();
          finishAgentTurn(isApprovalPrompt(msg) ? "blocked" : "done", msg);
          return;
        }

        if (hasBel && bellOutsideOsc() && (turnActive || afterBoot)) {
          if (bellTimer) clearTimeout(bellTimer);
          bellTimer = setTimeout(() => {
            bellTimer = null;
            const tail = getTailText?.() ?? visible;
            finishAgentTurn(isApprovalPrompt(tail) ? "blocked" : "done");
          }, 400);
        }

        if (turnActive) {
          scheduleIdle(hasTurnOutput ? AGENT_IDLE_MS : 5500);
          return;
        }
      } else if (inBackground() && isEnabled()) {
        const osc = hasEsc ? OSC_NOTIFY.exec(data) : null;
        if (osc) {
          toastDesktop(getTitle(), osc[1].trim() || "Necesita tu atención");
        } else if (hasBel && bellOutsideOsc()) {
          toastDesktop(getTitle(), "Necesita tu atención");
        }
      }

      scheduleIdle(IDLE_MS);
    },
    onExit() {
      clearTimers();
      turnActive = false;
      hasTurnOutput = false;
      resetBurst();
      if (isEnabled() && inBackground()) toastDesktop(getTitle(), "La sesión terminó");
    },
    dispose() {
      clearTimers();
    },
  };
}
