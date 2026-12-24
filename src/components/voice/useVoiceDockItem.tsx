import { Loader2, Mic, Square } from "lucide-react";
import { isTauriEnvironment } from "../../lib/tauriBridge";
import { voiceCancel, voiceToggle } from "../../lib/voiceBridge";
import { useVoiceStore } from "../../store/useVoiceStore";
import type { DockItemData, DockMenuItem } from "../dock/Dock";
import { OUTPUT_TARGETS, VOICE_LANGUAGES } from "./constants";

/**
 * The microphone entry of the bottom dock. A click starts/stops dictating (the global shortcut from the voice
 * settings does the same); the right-click menu holds the quick options and opens the full settings window.
 */
export function useVoiceDockItem(): DockItemData {
  const status = useVoiceStore((s) => s.status);
  const settings = useVoiceStore((s) => s.settings);
  const models = useVoiceStore((s) => s.models);
  const microphones = useVoiceStore((s) => s.microphones);
  const defaultMicrophone = useVoiceStore((s) => s.defaultMicrophone);
  const update = useVoiceStore((s) => s.updateSettings);
  const openModal = useVoiceStore((s) => s.openModal);
  const notify = useVoiceStore((s) => s.notify);

  const native = isTauriEnvironment();
  const recording = status === "recording";
  const busy = status === "loading" || status === "transcribing";
  const downloaded = models.filter((m) => m.downloaded);

  const toggle = () => {
    if (!native) {
      notify("info", "web", "El dictado por voz requiere la app de escritorio (pnpm tauri dev)");
      return;
    }
    const action = busy ? voiceCancel : voiceToggle;
    action().catch((err) => notify("error", "voice", String(err)));
  };

  const micMissing = settings.microphone && !microphones.includes(settings.microphone);
  const microphoneRows: DockMenuItem[] = [
    {
      label: `Predeterminado${defaultMicrophone ? ` (${defaultMicrophone})` : ""}`,
      checked: settings.microphone === "",
      onClick: () => update({ microphone: "" }),
    },
    ...(micMissing
      ? [{ label: `${settings.microphone} (desconectado)`, checked: true, onClick: () => update({ microphone: settings.microphone }) }]
      : []),
    ...microphones.map((name) => ({
      label: name,
      checked: settings.microphone === name,
      onClick: () => update({ microphone: name }),
    })),
  ];

  const modelRows: DockMenuItem[] = downloaded.length
    ? downloaded.map((m) => ({
        label: m.name,
        checked: settings.model === m.id,
        onClick: () => update({ model: m.id }),
      }))
    : [{ label: "Descargar un modelo…", onClick: () => openModal("models") }];

  const menu: DockMenuItem[] = [
    { label: "Ajustes de voz…", onClick: () => openModal("general") },
    { separator: true },
    {
      label: "Activación",
      items: [
        { label: "Mantener pulsado", checked: settings.mode === "hold", onClick: () => update({ mode: "hold" }) },
        { label: "Pulsar para alternar", checked: settings.mode === "toggle", onClick: () => update({ mode: "toggle" }) },
      ],
    },
    settings.engine === "hex"
      ? { label: "Hex · Ajustes de dictado…", onClick: () => openModal("general") }
      : { label: "Modelo", items: modelRows },
    {
      label: "Idioma",
      items: VOICE_LANGUAGES.map((l) => ({
        label: l.label,
        checked: settings.language === l.code,
        onClick: () => update({ language: l.code }),
      })),
    },
    { label: "Micrófono", items: microphoneRows },
    {
      label: "Enviar texto a",
      items: OUTPUT_TARGETS.map((t) => ({
        label: t.label,
        checked: settings.output_target === t.value,
        onClick: () => update({ output_target: t.value as typeof settings.output_target }),
      })),
    },
    { separator: true },
    {
      label: "Ejecutar con Enter",
      checked: settings.auto_enter,
      onClick: () => update({ auto_enter: !settings.auto_enter }),
    },
  ];

  return {
    label: recording
      ? "Detener y transcribir"
      : busy
      ? "Cancelar transcripción"
      : `Dictar por voz${settings.shortcut_enabled ? ` (${settings.shortcut})` : ""}`,
    icon: recording ? (
      <Square className="w-[1em] h-[1em] fill-current text-red-400" />
    ) : busy ? (
      <Loader2 className="w-[1em] h-[1em] animate-spin" />
    ) : (
      <Mic className="w-[1em] h-[1em]" />
    ),
    className: recording ? "dock-item--recording" : undefined,
    active: recording || busy,
    badge: recording ? true : undefined,
    preserveFocus: true,
    onClick: toggle,
    menu,
  };
}
