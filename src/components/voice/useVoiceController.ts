import { useEffect } from "react";
import {
  onVoiceDownloadProgress,
  onVoiceError,
  onVoiceLevel,
  onVoiceState,
  onVoiceTranscript,
  onVoiceHexProgress,
  voiceCancel,
  VoiceSettings,
  VoiceStatus,
  VoiceTranscript,
} from "../../lib/voiceBridge";
import { useVoiceStore } from "../../store/useVoiceStore";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { activeTerminal, useTerminalViewStore } from "../../store/useTerminalViewStore";
import { layoutBounds } from "../../lib/terminalLayout";
import { useViewStore } from "../../store/useViewStore";
import { describeVoiceCommand, parseVoiceCommand, type VoiceCommand } from "../../lib/voiceCommands";
import { getVoiceSink, deliverVoiceConversation, takeIslandDictation } from "../../lib/voiceSink";
import { focusedVoiceField, insertVoiceText } from "../../lib/voiceText";

/** Short tones for start / stop / error, synthesised so no audio assets are needed. */
let audioCtx: AudioContext | null = null;
function playTone(kind: "start" | "stop" | "error", volume: number) {
  try {
    audioCtx ??= new AudioContext();
    const ctx = audioCtx;
    if (ctx.state === "suspended") void ctx.resume();
    const now = ctx.currentTime;
    const notes =
      kind === "start" ? [660, 880] : kind === "stop" ? [880, 600] : [220, 180];
    const gain = ctx.createGain();
    // kept deliberately quiet: the microphone is open when the start tone plays
    const peak = 0.12 * Math.max(0, Math.min(1, volume));
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(Math.max(peak, 0.0002), now + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.16);
    gain.connect(ctx.destination);
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      osc.type = "sine";
      osc.frequency.value = freq;
      osc.connect(gain);
      osc.start(now + i * 0.07);
      osc.stop(now + i * 0.07 + 0.09);
    });
  } catch {
    // audio feedback is a nicety: never let it break dictation
  }
}

/** Terminal commands are lowercase without a sentence-ending full stop; Whisper writes prose. */
export function toCommandStyle(text: string): string {
  let out = text.trim().replace(/[.。]+$/, "");
  if (/^[A-ZÁÉÍÓÚÑ][a-záéíóúñ]/.test(out)) {
    out = out[0].toLowerCase() + out.slice(1);
  }
  return out;
}

/**
 * In the terminal view, the focused shell of the open tab (the canvas terminals are not on screen there). A browser pane
 * takes no typing: the tab's first shell gets the text instead.
 */
function terminalViewPane(): string | undefined {
  if (useViewStore.getState().view !== "terminal") return undefined;
  const station = activeTerminal(useTerminalViewStore.getState(), useWorkspaceStore.getState().activeWorkspaceId);
  if (!station) return undefined;
  const shells = layoutBounds(station.layout).panes.filter(({ pane }) => pane.node.type === "terminal").map(({ pane }) => pane.node.id);
  return shells.includes(station.activePaneId) ? station.activePaneId : shells[0];
}

/** Types into the terminal on screen: the terminal view's focused pane, or the last used canvas terminal. */
function typeIntoTerminal(text: string) {
  const pane = terminalViewPane();
  if (!pane && useViewStore.getState().view === "terminal") {
    // without a tab there is nowhere visible to type: never start a hidden canvas terminal for it
    useVoiceStore.getState().notify("info", "no_terminal", "Abre una terminal para dictar en ella");
    return;
  }
  useWorkspaceStore.getState().insertTextToTerminal(text, pane);
}

function resolveTarget(settings: VoiceSettings): "terminal" | "ai" | "clipboard" {
  if (settings.output_target !== "auto") return settings.output_target;
  // the terminal view shows only terminals
  if (useViewStore.getState().view === "terminal") return "terminal";
  // "auto": follow whichever of terminal / AI agent the user touched last (highest z-index)
  const ws = useWorkspaceStore.getState().getActiveWorkspace();
  const top = ws.nodes
    .filter((n) => !n.minimized && (n.type === "terminal" || n.type === "ai-agent"))
    .sort((a, b) => b.zIndex - a.zIndex)[0];
  return top?.type === "ai-agent" ? "ai" : "terminal";
}

function runVoiceCommand(command: VoiceCommand) {
  const ws = useWorkspaceStore.getState();
  switch (command.kind) {
    case "open":
      for (let i = 0; i < command.count; i++) {
        const title = command.title ? `${command.title} #${i + 1}` : undefined;
        ws.addNode(command.widget, {
          ...(title ? { title } : {}),
          config: command.command ? { initCommand: command.command } : {},
        });
      }
      break;
    case "run":
      typeIntoTerminal(`${command.command}
`);
      break;
    case "layout":
      ws.setLayoutMode(command.mode);
      break;
    case "arrange":
      ws.autoArrangeCanvasNodes();
      break;
    case "fit":
      ws.fitViewportToNodes();
      break;
  }
}

async function deliver(transcript: VoiceTranscript, field: HTMLElement | null) {
  const { settings, notify } = useVoiceStore.getState();
  const workspace = useWorkspaceStore.getState();

  // dictation started from the dynamic island: the text goes back to it, as said
  const island = takeIslandDictation();
  if (island) {
    island(transcript.text);
    return;
  }
  // "Máquina, abre una terminal…": a spoken command instead of text to type
  const command = parseVoiceCommand(transcript.text);
  if (command) {
    runVoiceCommand(command);
    notify("info", "voice_command", describeVoiceCommand(command));
    return;
  }
  if (!transcript.text) return;
  const dictatedText = settings.append_space && !settings.auto_enter ? `${transcript.text} ` : transcript.text;
  const sink = getVoiceSink();
  if (settings.output_target === "auto" && field) {
    if (document.hasFocus() && focusedVoiceField() === field) {
      const chatField = sink?.field();
      if (sink && chatField === field) {
        sink.deliver(dictatedText, settings.auto_enter, chatField);
        return;
      }
      if (insertVoiceText(field, dictatedText)) return;
    }
    notify("info", "voice_field", "No se pudo escribir en el campo de dictado");
    return;
  }

  if (sink) {
    sink.deliver(dictatedText, settings.auto_enter);
    return;
  }
  const target = resolveTarget(settings);

  let text = transcript.text;
  if (target === "terminal" && settings.command_style) text = toCommandStyle(text);
  if (!text) return;

  // a trailing space only makes sense when nothing is submitted right after
  const withTail = settings.append_space && !settings.auto_enter ? `${text} ` : text;

  if (target === "clipboard") {
    try {
      await navigator.clipboard.writeText(withTail);
      notify("info", "clipboard", "Texto copiado al portapapeles");
    } catch {
      notify("error", "clipboard", "No se pudo copiar al portapapeles");
    }
    return;
  }
  if (target === "ai") {
    workspace.dispatchTextToAi(withTail, settings.auto_enter);
    return;
  }
  typeIntoTerminal(settings.auto_enter ? `${text}\r` : withTail);
}

/**
 * Wires the native voice engine to the UI: mirrors its state into the store, plays audio feedback, routes
 * finished transcripts to the focused field or the configured output and lets Esc cancel dictation.
 * Mount once, near the app root.
 */
export function useVoiceController() {
  useEffect(() => {
    const store = useVoiceStore.getState();
    store.loadSettings();
    store.refreshModels();
    store.refreshMicrophones();
    store.refreshHistory();

    let disposed = false;
    const unlisten: (() => void)[] = [];
    const keep = (p: Promise<() => void>) =>
      p.then((fn) => (disposed ? fn() : unlisten.push(fn)));

    let previous: VoiceStatus = "idle";
    let field: HTMLElement | null = null;
    keep(
      onVoiceState(({ status }) => {
        const { settings, setStatus } = useVoiceStore.getState();
        if (previous === "idle" && (status === "loading" || status === "recording")) {
          field = document.hasFocus() ? focusedVoiceField() : null;
        }
        if (status === "idle") field = null;
        if (settings.audio_feedback) {
          if (status === "recording" && previous !== "recording") {
            playTone("start", settings.feedback_volume);
          } else if (previous === "recording" && status !== "recording") {
            playTone("stop", settings.feedback_volume);
          }
        }
        previous = status;
        setStatus(status);
      })
    );
    keep(onVoiceLevel((level) => useVoiceStore.getState().setLevel(level)));
    keep(onVoiceHexProgress((progress) => useVoiceStore.getState().applyHexProgress(progress)));
    keep(
      onVoiceTranscript((transcript) => {
        const state = useVoiceStore.getState();
        if (deliverVoiceConversation(transcript)) {
          if (!transcript.no_speech) { state.setLastResult({ id: transcript.id, text: transcript.text }); state.refreshHistory(); }
          return;
        }
        if (transcript.no_speech) {
          state.notify("info", "no_speech", "No se detectó voz");
          return;
        }
        state.setLastResult({ id: transcript.id, text: transcript.text });
        state.refreshHistory();
        void deliver(transcript, field);
      })
    );
    keep(
      onVoiceError((error) => {
        const state = useVoiceStore.getState();
        state.notify("error", error.code, error.message);
        if (state.settings.audio_feedback) playTone("error", state.settings.feedback_volume);
      })
    );
    keep(
      onVoiceDownloadProgress((progress) =>
        useVoiceStore.getState().applyDownloadProgress(progress)
      )
    );

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const { status } = useVoiceStore.getState();
      // Esc belongs to the terminal (vim, readline...) unless a dictation is actually running
      if (status === "idle") return;
      e.preventDefault();
      e.stopPropagation();
      voiceCancel().catch(() => {});
    };
    window.addEventListener("keydown", onKeyDown, true);

    return () => {
      disposed = true;
      unlisten.forEach((fn) => fn());
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, []);
}
