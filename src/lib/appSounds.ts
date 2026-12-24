import { bind, play, press, release, setVolume, unlock, type SoundName } from "cuelume";
import { useSettingsStore } from "../store/useSettingsStore";
import { useViewStore } from "../store/useViewStore";
import { playNotificationSound } from "./notify";
import {
  SYNTH_SOUND,
  keySoundFor,
  playButtonSound,
  playErrorNote,
  playSoundEffect,
  pressButtonSound,
  readyButtonSound,
  wakeButtonSounds,
  type PlayStyle,
} from "./buttonSounds";

let started = false;
let taskAudio: AudioContext | null = null;
const inBots = () => useViewStore.getState().view === "bots";
const wholeApp = () => useSettingsStore.getState().soundScope === "all";
/** Key and click sounds play in Bots only, or everywhere when the user chose so. */
const soundsHere = () => wholeApp() || inBots();

function taskContext(): AudioContext | null {
  try {
    if (!taskAudio || taskAudio.state === "closed") taskAudio = new AudioContext();
    return taskAudio;
  } catch {
    return null;
  }
}

/** Prepare audio during a gesture, so a later background completion can sound. */
function prepareSounds() {
  const settings = useSettingsStore.getState();
  if (soundsHere() && (settings.actionSounds || settings.chatTypingSound)) {
    void unlock();
    wakeButtonSounds();
  }
  if (inBots() && settings.agentNotificationSound) {
    const context = taskContext();
    if (context?.state === "suspended") void context.resume().catch(() => {});
  }
}

/** Plays an action cue, including actions triggered without a pointer. */
export function playActionSound(sound: SoundName = "tap") {
  const settings = useSettingsStore.getState();
  if (!soundsHere() || !settings.actionSounds) return;
  if (settings.clickSound !== SYNTH_SOUND) {
    if (sound === "error") {
      playErrorNote(style());
      return;
    }
    if (playButtonSound(settings.clickSound, style())) return;
  }
  try { play(sound); } catch { /* An unavailable audio device must not fail an action. */ }
}

/** Plays the completion notification sound when a bot or task finishes. */
export function playCompletionSound() {
  if (!useSettingsStore.getState().agentNotificationSound) return;
  // Detached workspace windows receive the same team events; the main window owns task cues.
  if (typeof window !== "undefined" && new URLSearchParams(window.location.search).has("workspace")) return;
  playNotificationSound("done");
}

const CONTROLS = 'button, a[href], [role="button"], [role="tab"], [role="switch"], [role="menuitem"], [role="option"], [role="combobox"], input[type="checkbox"], input[type="radio"], select, summary';
const SILENT = '[inert], [data-app-sound="none"]';

function controlAt(target: EventTarget | null): Element | null {
  if (!(target instanceof Element) || target.closest(SILENT)) return null;
  const control = target.closest(CONTROLS);
  if (!control || control.matches(':disabled, [aria-disabled="true"]')) return null;
  return control;
}

function actionClick(event: Pick<MouseEvent, "target" | "detail">) {
  const control = controlAt(event.target);
  if (!control || control.matches("select")) return;
  if (useSettingsStore.getState().clickSound !== SYNTH_SOUND && event.detail !== 0) return;
  const role = control.getAttribute("role");
  const cue: SoundName = role === "switch" || control.matches('input[type="checkbox"]') ? "toggle"
    : ["tab", "option", "menuitem", "combobox"].includes(role ?? "") || control.matches('input[type="radio"]') ? "select"
    : control.hasAttribute("aria-expanded") ? (control.getAttribute("aria-expanded") === "true" ? "close" : "open")
    : control.matches("a[href]") ? "navigate" : "tap";
  playActionSound(cue);
}

/** React capture keeps Bots-only action cues within its controls and portals. */
export const botSoundHandlers = {
  onClickCapture: (event: Pick<MouseEvent, "target" | "detail">) => {
    if (!wholeApp()) actionClick(event);
  },
  onChangeCapture: (event: Pick<Event, "target">) => {
    if (!wholeApp()) selectChange(event);
  },
};

type KeyRole = "printable" | "space" | "delete" | "enter";

function keyRole(key: string): KeyRole | null {
  if (key === " ") return "space";
  if (key === "Backspace" || key === "Delete") return "delete";
  if (key === "Enter") return "enter";
  return key.length === 1 ? "printable" : null;
}

const TEXT_INPUTS = new Set(["", "text", "search", "email", "url", "tel", "number"]);

/** Fields that take text: inputs, text areas (the terminal's included) and editors. Passwords stay silent. */
function typesText(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement) || target.closest(SILENT)) return false;
  if (target instanceof HTMLTextAreaElement) return !target.readOnly && !target.disabled;
  if (target instanceof HTMLInputElement) return TEXT_INPUTS.has(target.type) && !target.readOnly && !target.disabled;
  return target.isContentEditable;
}

/** Volume, the retro crunch and the pitch spread chosen in Settings. */
const style = (): PlayStyle => {
  const s = useSettingsStore.getState();
  return { volume: s.soundVolume, lofi: s.soundLofi, pitch: s.soundPitch };
};
const heldKeys = new Map<string, () => void>();
const synthKeys = new Set<string>();
const heldPointers = new Map<number, () => void>();

function keyDown(event: KeyboardEvent) {
  prepareSounds();
  const settings = useSettingsStore.getState();
  if (!settings.chatTypingSound || event.repeat || event.ctrlKey || event.metaKey || event.altKey || !soundsHere()) return;
  if (!typesText(event.target)) return;
  const role = keyRole(event.key);
  if (!role) return;
  if (settings.keyboardSound !== SYNTH_SOUND) {
    const release = pressButtonSound(keySoundFor(settings.keyboardSound, role), style());
    if (release) heldKeys.set(event.code, release);
    else play("type", { key: role });
  } else if (!(event.target as Element).closest("[data-cuelume-type]")) {
    try { press("type", { key: role }); synthKeys.add(event.code); } catch { /* no audio device */ }
  }
}

function keyUp(event: KeyboardEvent) {
  const held = heldKeys.get(event.code);
  if (held) {
    heldKeys.delete(event.code);
    if (soundsHere() && useSettingsStore.getState().chatTypingSound) held();
  }
  if (synthKeys.delete(event.code)) {
    try { release("type"); } catch { /* no audio device */ }
  }
}

function pointerDown(event: PointerEvent) {
  prepareSounds();
  const settings = useSettingsStore.getState();
  if (event.button !== 0 || !settings.actionSounds || settings.clickSound === SYNTH_SOUND || !soundsHere()) return;
  const control = controlAt(event.target);
  if (!control || control.matches("select")) return;
  const release = pressButtonSound(settings.clickSound, style());
  if (release) heldPointers.set(event.pointerId, release);
  else play("tap");
}

function pointerUp(event: PointerEvent) {
  const held = heldPointers.get(event.pointerId);
  if (!held) return;
  heldPointers.delete(event.pointerId);
  if (event.type === "pointerup" && soundsHere() && useSettingsStore.getState().actionSounds) held();
}

function click(event: MouseEvent) {
  if (wholeApp()) actionClick(event);
}

let lastTick = 0;

/** Dragging a slider ticks like the pack's own sliders. */
function sliderInput(event: Event) {
  const settings = useSettingsStore.getState();
  if (!(event.target instanceof HTMLInputElement) || event.target.type !== "range") return;
  if (!settings.actionSounds || settings.sliderSound === "none" || !soundsHere()) return;
  const now = performance.now();
  if (now - lastTick < 35) return;
  lastTick = now;
  pressButtonSound(settings.sliderSound, style());
}

function selectChange(event: Pick<Event, "target">) {
  if (controlAt(event.target) instanceof HTMLSelectElement) playActionSound("select");
}

function followChoices() {
  const settings = useSettingsStore.getState();
  try { setVolume(settings.soundVolume); } catch { /* no audio device */ }
  for (const id of [settings.keyboardSound, keySoundFor(settings.keyboardSound, "space"), settings.clickSound, settings.sliderSound]) {
    if (id !== SYNTH_SOUND && id !== "none") void readyButtonSound(id);
  }
  if (settings.clickSound !== SYNTH_SOUND) void readyButtonSound("easter-egg-notes-final");
}

/** Plays a choice from Settings so the user hears it before keeping it. */
export function previewSound(id: string, kind: "key" | "click") {
  void unlock();
  wakeButtonSounds();
  const level = style();
  if (id === SYNTH_SOUND) {
    try {
      if (kind === "key") {
        press("type", { key: "printable" });
        setTimeout(() => release("type"), 110);
      } else play("tap");
    } catch { /* no audio device */ }
    return;
  }
  void readyButtonSound(id).then((ok) => {
    if (ok) playButtonSound(id, level, kind === "key" ? 0.11 : 0.14);
  });
}

/** Plays a task-done effect from Settings, or Maquina's own notice. */
export function previewCompletion(id: string) {
  wakeButtonSounds();
  if (id === SYNTH_SOUND) playNotificationSound("done");
  else void playSoundEffect(id, { ...style(), volume: 0.85, pitch: 0 });
}

/** Typing attributes are only enabled by message composers while the Bots section is active. */
export function startAppSounds() {
  if (started || typeof document === "undefined") return;
  started = true;
  bind();
  window.addEventListener("keydown", keyDown, true);
  window.addEventListener("keyup", keyUp, true);
  window.addEventListener("pointerdown", pointerDown, true);
  window.addEventListener("pointerup", pointerUp, true);
  window.addEventListener("pointercancel", pointerUp, true);
  window.addEventListener("click", click, true);
  window.addEventListener("change", (event) => { if (wholeApp()) selectChange(event); }, true);
  window.addEventListener("input", sliderInput, true);
  window.addEventListener("blur", () => {
    heldKeys.clear();
    synthKeys.clear();
    heldPointers.clear();
  });
  followChoices();
  useSettingsStore.subscribe((state, previous) => {
    if (state.keyboardSound !== previous.keyboardSound || state.clickSound !== previous.clickSound || state.sliderSound !== previous.sliderSound || state.soundVolume !== previous.soundVolume) followChoices();
  });
}
