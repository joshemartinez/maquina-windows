import React, { useEffect, useState } from "react";
import {
  AudioLines,
  Cpu,
  Download,
  FolderOpen,
  History,
  Info,
  Mic,
  RefreshCw,
  SlidersHorizontal,
  Trash2,
  X,
  Copy,
  CornerDownLeft,
  Check,
  MessagesSquare,
} from "lucide-react";
import { ConversationTab } from "./ConversationTab";
import { useLanguage } from "../../lib/i18n";
import { openInExplorer } from "../../lib/tauriBridge";
import { voiceModelsDir, voiceUnloadModel, VoiceHistoryEntry } from "../../lib/voiceBridge";
import { useVoiceStore, VoiceModalTab } from "../../store/useVoiceStore";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { OUTPUT_TARGETS, UNLOAD_OPTIONS, VOICE_LANGUAGES } from "./constants";
import { ModelsPanel } from "./ModelsPanel";
import { HexVoicePanel } from "./HexVoicePanel";
import { ShortcutCapture } from "./ShortcutCapture";
import { formatBytes, Meter, SelectBox, Segmented, SettingRow, Slider, Switch } from "./ui";

const TABS: { id: VoiceModalTab; label: string; icon: React.FC<{ className?: string }> }[] = [
  { id: "general", label: "General", icon: Mic },
  { id: "conversation", label: "Conversación", icon: MessagesSquare },
  { id: "models", label: "Modelos", icon: Cpu },
  { id: "advanced", label: "Avanzado", icon: SlidersHorizontal },
  { id: "history", label: "Historial", icon: History },
  { id: "about", label: "Acerca de", icon: Info },
];

// ------------------------------------------------------------------ General

const GeneralTab: React.FC = () => {
  const s = useVoiceStore((st) => st.settings);
  const microphones = useVoiceStore((st) => st.microphones);
  const defaultMic = useVoiceStore((st) => st.defaultMicrophone);
  const update = useVoiceStore((st) => st.updateSettings);
  const refreshMics = useVoiceStore((st) => st.refreshMicrophones);
  const micMissing = s.microphone && !microphones.includes(s.microphone);
  const models = useVoiceStore((st) => st.models);
  const hexModels = useVoiceStore(st => st.hex?.models);
  const locale = useLanguage(st => st.lang);
  const knownCodes = new Set(VOICE_LANGUAGES.map(language => language.code));
  const extraCodes = s.engine === "hex" ? [...new Set((hexModels ?? []).flatMap(model => model.languages))]
    .filter(code => code !== "*" && !knownCodes.has(code)).sort() : [];
  const languages = [...VOICE_LANGUAGES, ...extraCodes.map(code => {
    let label = code;
    try { label = new Intl.DisplayNames([locale], { type: "language" }).of(code) ?? code; } catch { /* provider-specific language code */ }
    return { code, label: label.charAt(0).toLocaleUpperCase(locale) + label.slice(1) };
  })];
  const activeModel = s.engine === "local" ? models.find((m) => m.id === s.model) : undefined;
  const languageWarning =
    activeModel &&
    s.language !== "auto" &&
    !activeModel.languages.includes("*") &&
    !activeModel.languages.includes(s.language)
      ? `«${activeModel.name}» no reconoce este idioma. Elige otro modelo en la pestaña Modelos.`
      : activeModel?.needs_language && s.language === "auto"
      ? `«${activeModel.name}» no detecta el idioma: elige uno para que funcione bien.`
      : null;

  return (
    <div>
      {s.engine === "hex" && <HexVoicePanel />}
      <SettingRow
        title="Atajo de teclado"
        description="Funciona en todo el sistema, incluso con la app en segundo plano."
      >
        <ShortcutCapture
          value={s.shortcut}
          onChange={(combo, resume) =>
            update(resume ? { shortcut: combo, shortcut_enabled: true } : { shortcut: combo })
          }
        />
      </SettingRow>
      <SettingRow title="Atajo global activado" description="Desactívalo para usar solo el botón del dock.">
        <Switch
          checked={s.shortcut_enabled}
          onChange={(shortcut_enabled) => update({ shortcut_enabled })}
          label="Atajo global activado"
        />
      </SettingRow>
      <SettingRow
        title="Modo de activación"
        description="Mantener: habla mientras sostienes el atajo y suéltalo para transcribir. Alternar: púlsalo para empezar y otra vez para terminar."
      >
        <Segmented
          value={s.mode}
          onChange={(mode) => update({ mode })}
          options={[
            { value: "hold", label: "Mantener para hablar" },
            { value: "toggle", label: "Pulsar para alternar" },
          ]}
        />
      </SettingRow>
      <SettingRow title="Micrófono">
        <div className="flex items-center gap-1.5">
          <SelectBox
            value={s.microphone}
            onChange={(e) => update({ microphone: e.target.value })}
            className="w-56"
          >
            <option value="">{`Predeterminado${defaultMic ? ` (${defaultMic})` : ""}`}</option>
            {micMissing && <option value={s.microphone}>{`${s.microphone} (desconectado)`}</option>}
            {microphones.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </SelectBox>
          <button
            type="button"
            onClick={refreshMics}
            className="p-1.5 rounded-lg border border-neutral-800 hover:border-neutral-600 text-neutral-400 hover:text-white transition cursor-pointer"
            title="Buscar micrófonos de nuevo"
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </button>
        </div>
      </SettingRow>
      <SettingRow
        title="Idioma hablado"
        description={
          languageWarning ??
          (s.engine === "hex" ? "Detecta el idioma mientras hablas o elige uno para mejorar el reconocimiento." : "Fijar el idioma mejora la precisión y la velocidad. En Modelos puedes filtrar por idioma.")
        }
      >
        <SelectBox aria-label="Idioma hablado" value={s.language} onChange={(e) => update({ language: e.target.value })} className="w-56">
          {languages.map((l) => (
            <option key={l.code} value={l.code}>
              {l.label}
            </option>
          ))}
        </SelectBox>
      </SettingRow>
      {s.engine === "local" && <SettingRow title="Traducir al inglés" description="Habla en cualquier idioma y recibe el texto en inglés.">
        <Switch
          checked={s.translate_to_english}
          onChange={(translate_to_english) => update({ translate_to_english })}
          label="Traducir al inglés"
        />
      </SettingRow>}
    </div>
  );
};

const OutputSettings: React.FC = () => {
  const s = useVoiceStore(st => st.settings);
  const update = useVoiceStore(st => st.updateSettings);
  return <>
      <div className="pt-5 pb-1 text-[10px] uppercase tracking-wider text-neutral-500 font-semibold">
        Salida del texto
      </div>
      <SettingRow title="Enviar el texto a" description={OUTPUT_TARGETS.find((t) => t.value === s.output_target)?.hint}>
        <SelectBox
          value={s.output_target}
          onChange={(e) => update({ output_target: e.target.value as typeof s.output_target })}
          className="w-56"
        >
          {OUTPUT_TARGETS.map((t) => (
            <option key={t.value} value={t.value}>
              {t.label}
            </option>
          ))}
        </SelectBox>
      </SettingRow>
      <SettingRow
        title="Estilo comando para terminal"
        description="Quita el punto final y la mayúscula inicial para que «Git status.» se escriba como «git status»."
      >
        <Switch checked={s.command_style} onChange={(command_style) => update({ command_style })} label="Estilo comando" />
      </SettingRow>
      <SettingRow title="Añadir espacio al final" description="Útil para seguir dictando frase tras frase.">
        <Switch checked={s.append_space} onChange={(append_space) => update({ append_space })} label="Añadir espacio" />
      </SettingRow>
      <SettingRow
        title="Ejecutar con Enter"
        description="Pulsa Enter al terminar: en la terminal ejecuta la orden y en el agente IA envía el mensaje."
      >
        <Switch checked={s.auto_enter} onChange={(auto_enter) => update({ auto_enter })} label="Ejecutar con Enter" />
      </SettingRow>

      <div className="pt-5 pb-1 text-[10px] uppercase tracking-wider text-neutral-500 font-semibold">
        Respuesta visual y sonora
      </div>
      <SettingRow title="Sonidos de inicio y fin">
        <div className="flex items-center gap-3">
          {s.audio_feedback && (
            <Slider
              value={s.feedback_volume}
              min={0}
              max={1}
              step={0.05}
              onChange={(feedback_volume) => update({ feedback_volume })}
              format={(v) => `${Math.round(v * 100)}%`}
            />
          )}
          <Switch checked={s.audio_feedback} onChange={(audio_feedback) => update({ audio_feedback })} label="Sonidos" />
        </div>
      </SettingRow>
      <SettingRow title="Mostrar indicador flotante" description="Medidor de voz y estado sobre el dock mientras dictas.">
        <Switch checked={s.show_overlay} onChange={(show_overlay) => update({ show_overlay })} label="Indicador flotante" />
      </SettingRow>
  </>;
};

// ------------------------------------------------------------------ Advanced

const DictionaryEditor: React.FC = () => {
  const words = useVoiceStore((st) => st.settings.dictionary);
  const update = useVoiceStore((st) => st.updateSettings);
  const [draft, setDraft] = useState("");

  const add = () => {
    const word = draft.trim();
    if (!word || words.some((w) => w.toLowerCase() === word.toLowerCase())) {
      setDraft("");
      return;
    }
    update({ dictionary: [...words, word] });
    setDraft("");
  };

  return (
    <div className="space-y-2 w-full">
      <div className="flex gap-1.5">
        <input
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              add();
            }
          }}
          placeholder="Palabra o nombre (Enter para añadir)"
          className="flex-1 bg-black border border-neutral-800 focus:border-white rounded-lg px-2.5 py-1.5 text-[11px] text-white focus:outline-none placeholder:text-neutral-600"
        />
        <button
          type="button"
          onClick={add}
          className="px-3 rounded-lg bg-neutral-900 text-white text-[11px] font-semibold hover:bg-neutral-200 transition cursor-pointer"
        >
          Añadir
        </button>
      </div>
      {words.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {words.map((word) => (
            <span
              key={word}
              className="inline-flex items-center gap-1 pl-2 pr-1 py-0.5 rounded-md bg-neutral-900 border border-neutral-800 text-[11px] text-white font-mono"
            >
              {word}
              <button
                type="button"
                onClick={() => update({ dictionary: words.filter((w) => w !== word) })}
                className="p-0.5 rounded hover:bg-neutral-700 cursor-pointer"
                aria-label={`Quitar ${word}`}
              >
                <X className="w-3 h-3" />
              </button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
};

const AdvancedTab: React.FC = () => {
  const s = useVoiceStore((st) => st.settings);
  const update = useVoiceStore((st) => st.updateSettings);
  const busy = useVoiceStore(st => st.status !== "idle" || !!st.hexPreparing || !!st.hexDeleting);

  return (
    <div>
      <SettingRow title="Motor de dictado" description="Hex procesa la voz en segundo plano. El motor clásico permite seguir usando tus modelos anteriores.">
        <SelectBox aria-label="Motor de dictado" value={s.engine} disabled={busy} onChange={e => void update({ engine: e.target.value as "hex" | "local" })}>
          <option value="hex">Hex (recomendado)</option>
          <option value="local">Clásico</option>
        </SelectBox>
      </SettingRow>
      <SettingRow
        title="Detección de voz (VAD)"
        description="Recorta los silencios antes de transcribir y evita que el modelo invente texto cuando no hablas."
      >
        <Switch checked={s.vad_enabled} onChange={(vad_enabled) => update({ vad_enabled })} label="Detección de voz" />
      </SettingRow>
      {s.vad_enabled && (
        <SettingRow title="Sensibilidad" description="Más alta detecta voz más baja; más baja ignora mejor el ruido de fondo.">
          <Slider
            value={s.vad_sensitivity}
            min={0}
            max={1}
            step={0.05}
            onChange={(vad_sensitivity) => update({ vad_sensitivity })}
            format={(v) => `${Math.round(v * 100)}%`}
          />
        </SettingRow>
      )}
      <SettingRow title="Duración máxima de la grabación" description="La grabación se detiene sola al llegar a este límite.">
        <Slider
          value={s.max_recording_seconds}
          min={10}
          max={300}
          step={10}
          onChange={(max_recording_seconds) => update({ max_recording_seconds })}
          format={(v) => `${v}s`}
        />
      </SettingRow>
      {s.engine === "local" && <SettingRow title="Hilos de CPU" description="Automático usa los núcleos disponibles (hasta 8).">
        <SelectBox
          value={String(s.threads)}
          onChange={(e) => update({ threads: Number(e.target.value) })}
          className="w-40"
        >
          <option value="0">Automático</option>
          {[2, 4, 6, 8, 12, 16].map((n) => (
            <option key={n} value={n}>{`${n} hilos`}</option>
          ))}
        </SelectBox>
      </SettingRow>}
      {s.engine === "local" && <SettingRow title="Descargar el modelo de memoria" description="Libera RAM cuando no dictas; el siguiente dictado tarda unos segundos más.">
        <div className="flex items-center gap-1.5">
          <SelectBox
            value={String(s.unload_after_minutes)}
            onChange={(e) => update({ unload_after_minutes: Number(e.target.value) })}
            className="w-48"
          >
            {UNLOAD_OPTIONS.map((o) => (
              <option key={o.minutes} value={o.minutes}>
                {o.label}
              </option>
            ))}
          </SelectBox>
          <button
            type="button"
            onClick={() => voiceUnloadModel().catch(() => {})}
            className="px-2 py-1.5 rounded-lg border border-neutral-800 hover:border-neutral-600 text-[11px] text-neutral-400 hover:text-white transition cursor-pointer"
          >
            Liberar ahora
          </button>
        </div>
      </SettingRow>}
      <SettingRow
        stacked
        title="Diccionario personalizado"
        description="Nombres, siglas y comandos que el modelo suele escribir mal (Kubernetes, Tauri, pnpm…). Se usan para guiar la transcripción y corregir palabras parecidas."
      >
        <DictionaryEditor />
      </SettingRow>
      <SettingRow title="Guardar historial" description="Las transcripciones se guardan solo en este equipo; el audio no se guarda.">
        <div className="flex items-center gap-3">
          {s.history_enabled && (
            <Slider
              value={s.history_limit}
              min={10}
              max={500}
              step={10}
              onChange={(history_limit) => update({ history_limit })}
              format={(v) => `${v}`}
            />
          )}
          <Switch checked={s.history_enabled} onChange={(history_enabled) => update({ history_enabled })} label="Guardar historial" />
        </div>
      </SettingRow>
      <OutputSettings />
    </div>
  );
};

// ------------------------------------------------------------------ History

function timeAgo(at: number): string {
  const secs = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (secs < 60) return "hace un momento";
  if (secs < 3600) return `hace ${Math.round(secs / 60)} min`;
  if (secs < 86400) return `hace ${Math.round(secs / 3600)} h`;
  return new Date(at).toLocaleDateString();
}

const HistoryRow: React.FC<{ entry: VoiceHistoryEntry }> = ({ entry }) => {
  const remove = useVoiceStore((st) => st.deleteHistoryEntry);
  const insertTextToTerminal = useWorkspaceStore((st) => st.insertTextToTerminal);
  const [copied, setCopied] = useState(false);

  return (
    <div className="p-3 rounded-xl border border-neutral-800 bg-neutral-950/60 space-y-2">
      <p className="text-xs text-white leading-relaxed select-text whitespace-pre-wrap break-words">{entry.text}</p>
      <div className="flex items-center justify-between gap-2">
        <span className="text-[10px] text-neutral-500 font-mono truncate">{`${timeAgo(entry.at)} · ${entry.audio_seconds.toFixed(1)}s de audio · ${(entry.elapsed_ms / 1000).toFixed(1)}s · ${entry.language}`}</span>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(entry.text);
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1500);
              } catch {
                // clipboard unavailable
              }
            }}
            className="p-1.5 rounded-lg border border-neutral-800 hover:border-neutral-600 text-neutral-400 hover:text-white transition cursor-pointer"
            title="Copiar"
          >
            {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
          </button>
          <button
            type="button"
            onClick={() => insertTextToTerminal(entry.text)}
            className="p-1.5 rounded-lg border border-neutral-800 hover:border-neutral-600 text-neutral-400 hover:text-white transition cursor-pointer"
            title="Escribir en la terminal activa"
          >
            <CornerDownLeft className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => remove(entry.id)}
            className="p-1.5 rounded-lg border border-neutral-800 hover:border-red-500 text-neutral-400 hover:text-red-400 transition cursor-pointer"
            title="Eliminar"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
};

const HistoryTab: React.FC = () => {
  const history = useVoiceStore((st) => st.history);
  const enabled = useVoiceStore((st) => st.settings.history_enabled);
  const clear = useVoiceStore((st) => st.clearHistory);
  const refresh = useVoiceStore((st) => st.refreshHistory);

  useEffect(() => {
    refresh();
  }, [refresh]);

  if (history.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-16 text-center text-neutral-500 gap-2">
        <AudioLines className="w-8 h-8" />
        <p className="text-xs">
          {enabled ? "Aún no hay dictados. Lo que digas aparecerá aquí." : "El historial está desactivado (Avanzado)."}
        </p>
      </div>
    );
  }
  return (
    <div className="space-y-2.5">
      <div className="flex justify-end">
        <button
          type="button"
          onClick={clear}
          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-neutral-800 hover:border-red-500 text-[11px] text-neutral-400 hover:text-red-400 transition cursor-pointer"
        >
          <Trash2 className="w-3 h-3" /> Vaciar historial
        </button>
      </div>
      {history.map((entry) => (
        <HistoryRow key={entry.id} entry={entry} />
      ))}
    </div>
  );
};

// ------------------------------------------------------------------ About

const AboutTab: React.FC = () => {
  const [dir, setDir] = useState("");
  useEffect(() => {
    voiceModelsDir().then(setDir).catch(() => {});
  }, []);
  return (
    <div className="space-y-4 text-xs text-neutral-300 leading-relaxed max-w-lg">
      <p>
        El dictado por voz de Maquina convierte tu voz en texto <strong className="text-white">sin conexión</strong>:
        la grabación se procesa en tu equipo con modelos Whisper y nunca se envía a ningún servidor. Solo se usa la red
        para descargar los modelos.
      </p>
      <ul className="space-y-1.5 list-disc pl-4 text-neutral-400">
        <li>Coloca el cursor en un campo de texto y usa el atajo o el micrófono para dictar.</li>
        <li>Esc cancela un dictado en curso sin escribir nada.</li>
        <li>El diccionario mejora nombres propios y comandos poco comunes.</li>
        <li>Los modelos «comprimidos» ocupan menos y pierden muy poca precisión.</li>
      </ul>
      {dir && (
        <div className="p-2.5 rounded-lg bg-neutral-950 border border-neutral-800">
          <div className="text-[10px] uppercase tracking-wider text-neutral-500 mb-1">Carpeta de modelos</div>
          <div className="font-mono text-[11px] text-neutral-300 break-all select-text">{dir}</div>
        </div>
      )}
    </div>
  );
};

// ------------------------------------------------------------------ Panel

/** Voice settings, embedded as a section of the main settings window. */
export const VoiceSettingsPanel: React.FC = () => {
  const engine = useVoiceStore(s => s.settings.engine);
  const tab = useVoiceStore((s) => s.modalTab);
  const setTab = useVoiceStore((s) => s.setModalTab);
  const refreshModels = useVoiceStore((s) => s.refreshModels);
  const refreshMics = useVoiceStore((s) => s.refreshMicrophones);

  useEffect(() => {
    refreshModels();
    refreshMics();
  }, [refreshModels, refreshMics]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-1" role="tablist" aria-label="Ajustes de voz">
        {TABS.filter(item => engine === "local" || (item.id !== "models" && item.id !== "about")).map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id || (id === "general" && engine === "hex" && (tab === "models" || tab === "about"))}
            onClick={() => setTab(id)}
            className={`h-7 px-2.5 rounded-md text-xs flex items-center gap-1.5 cursor-pointer ${
              tab === id || (id === "general" && engine === "hex" && (tab === "models" || tab === "about")) ? "bg-neutral-800 text-white" : "text-neutral-400 hover:text-white hover:bg-neutral-900"
            }`}
          >
            <Icon className="w-3.5 h-3.5" />
            {label}
          </button>
        ))}
      </div>

      <div className="select-none">
        {(tab === "general" || (engine === "hex" && (tab === "models" || tab === "about"))) && <GeneralTab />}
        {tab === "conversation" && <ConversationTab />}
        {tab === "models" && engine === "local" && <ModelsPanel />}
        {tab === "advanced" && <AdvancedTab />}
        {tab === "history" && <HistoryTab />}
        {tab === "about" && engine === "local" && <AboutTab />}
      </div>
    </div>
  );
};
