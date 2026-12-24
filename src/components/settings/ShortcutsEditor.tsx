import React, { useEffect, useRef, useState } from "react";
import { Mic, RotateCcw, X } from "lucide-react";
import {
  checkCombo,
  comboFromEvent,
  comboParts,
  getCombo,
  setShortcutCapturing,
  SHORTCUT_DEFS,
  SHORTCUT_GROUPS,
  ShortcutDef,
} from "../../lib/shortcuts";
import { useSettingsStore } from "../../store/useSettingsStore";
import { useVoiceStore } from "../../store/useVoiceStore";
import { Button, IconButton } from "../ui/kit";
import { t } from "../../lib/i18n";

const Keys: React.FC<{ combo: string }> = ({ combo }) => {
  const parts = comboParts(combo);
  if (parts.length === 0) return <span className="text-[11px] text-neutral-600">Sin asignar</span>;
  return (
    <span className="inline-flex items-center gap-1">
      {parts.map((p, i) => (
        <span key={i} className="kbd">
          {p}
        </span>
      ))}
    </span>
  );
};

const REASONS: Record<string, string> = {
  "needs-modifier": "Añade Ctrl, Alt o Meta para que no interfiera al escribir.",
  reserved: "Esa combinación se usa para copiar, pegar o guardar.",
};

export const ShortcutRow: React.FC<{ def: ShortcutDef }> = ({ def }) => {
  const overrides = useSettingsStore((s) => s.shortcutOverrides);
  const update = useSettingsStore((s) => s.updatePreferences);
  const voiceCombo = useVoiceStore((s) => (s.settings.shortcut_enabled ? s.settings.shortcut : ""));
  const [listening, setListening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);

  const combo = getCombo(def.id, overrides);
  const customized = overrides[def.id] !== undefined && overrides[def.id] !== def.default;

  const assign = (next: string) => {
    const rest = { ...overrides };
    if (next === def.default) delete rest[def.id];
    else rest[def.id] = next;
    update({ shortcutOverrides: rest });
  };

  useEffect(() => {
    if (!listening) return;
    setShortcutCapturing(true);
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") {
        setListening(false);
        setError(null);
        return;
      }
      if ((e.key === "Backspace" || e.key === "Delete") && !e.ctrlKey && !e.altKey && !e.metaKey) {
        assign("");
        setListening(false);
        setError(null);
        return;
      }
      const next = comboFromEvent(e);
      if (!next) return;
      const result = checkCombo(def.id, next, overrides, voiceCombo);
      if (!result.ok) {
        setError(result.reason === "conflict" ? `Ya lo usa «${result.with}»` : REASONS[result.reason]);
        return;
      }
      assign(next);
      setListening(false);
      setError(null);
    };
    const onDown = (e: MouseEvent) => {
      if (!btnRef.current?.contains(e.target as Node)) {
        setListening(false);
        setError(null);
      }
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("mousedown", onDown, true);
    return () => {
      setShortcutCapturing(false);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("mousedown", onDown, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listening, overrides, voiceCombo]);

  return (
    <div className="group py-2 border-b border-neutral-900 last:border-b-0">
      <div className="flex items-center justify-between gap-3 min-h-8">
        <span className="text-xs">{def.label}</span>
        <div className="flex items-center gap-1 shrink-0">
          {customized && !listening && (
            <IconButton onClick={() => {
              const result = checkCombo(def.id, def.default, overrides, voiceCombo);
              if (!result.ok) { setError(result.reason === "conflict" ? `Ya lo usa «${result.with}»` : REASONS[result.reason]); return; }
              assign(def.default); setError(null);
            }} title={`Volver a «${comboParts(def.default).join(" ")}»`}>
              <RotateCcw className="w-3 h-3" />
            </IconButton>
          )}
          {combo && !listening && (
            <IconButton onClick={() => assign("")} title="Quitar el atajo" className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100">
              <X className="w-3 h-3" />
            </IconButton>
          )}
          <button
            ref={btnRef}
            type="button"
            aria-label={t(def.label)}
            onClick={() => {
              setError(null);
              setListening((v) => !v);
            }}
            title="Pulsa y escribe la nueva combinación"
            className={`min-w-[120px] h-7 px-2 rounded-md border flex items-center justify-center cursor-pointer ${
              listening
                ? "border-neutral-500 bg-neutral-900 text-white"
                : "border-neutral-800 hover:border-neutral-600 hover:bg-neutral-900"
            }`}
          >
            {listening ? (
              <span className="text-[11px] text-neutral-300 animate-pulse">Pulsa las teclas…</span>
            ) : (
              <Keys combo={combo} />
            )}
          </button>
        </div>
      </div>
      {(listening || error) && (
        <p className={`mt-1 text-right text-[11px] ${error ? "text-red-400" : "text-neutral-500"}`}>
          {error ?? "Esc cancela · Retroceso quita el atajo"}
        </p>
      )}
    </div>
  );
};

/** Editable list of the app's keyboard shortcuts, plus the read-only ones. */
export const ShortcutsEditor: React.FC = () => {
  const overrides = useSettingsStore((s) => s.shortcutOverrides);
  const update = useSettingsStore((s) => s.updatePreferences);
  const voice = useVoiceStore((s) => s.settings);
  const openVoice = useVoiceStore((s) => s.openModal);
  const anyCustom = Object.keys(overrides).length > 0;

  return (
    <div className="space-y-5">
      {SHORTCUT_GROUPS.map((group) => (
        <section key={group}>
          <h4 className="text-[11px] text-neutral-500 mb-1">{group}</h4>
          <div>
            {SHORTCUT_DEFS.filter((d) => d.group === group).map((def) => (
              <ShortcutRow key={def.id} def={def} />
            ))}
          </div>
        </section>
      ))}

      <section>
        <h4 className="text-[11px] text-neutral-500 mb-1">Otros</h4>
        <div className="py-2 border-b border-neutral-900 flex items-center justify-between gap-3 min-h-8">
          <span className="text-xs flex items-center gap-2">
            <Mic className="w-3.5 h-3.5 text-neutral-500" /> Dictado por voz
            <span className="text-[11px] text-neutral-500">· funciona en todo el sistema</span>
          </span>
          <div className="flex items-center gap-2">
            {voice.shortcut_enabled ? (
              <Keys combo={voice.shortcut} />
            ) : (
              <span className="text-[11px] text-neutral-600">Desactivado</span>
            )}
            <Button size="sm" onClick={() => openVoice("general")}>
              Cambiar
            </Button>
          </div>
        </div>
        <div className="py-2 flex items-center justify-between gap-3 min-h-8">
          <span className="text-xs">Zoom en el pizarrón</span>
          <span className="inline-flex items-center gap-1">
            <span className="kbd">Ctrl</span>
            <span className="text-[11px] text-neutral-600">+</span>
            <span className="kbd">Rueda</span>
          </span>
        </div>
      </section>

      <div className="flex justify-end">
        <Button size="sm" disabled={!anyCustom} onClick={() => update({ shortcutOverrides: {} })}>
          <RotateCcw className="w-3 h-3" />
          Restablecer todos
        </Button>
      </div>
    </div>
  );
};
