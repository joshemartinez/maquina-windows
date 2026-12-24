import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Moon, Sun, Sunset, X } from "lucide-react";
import type { TerminalPalette, Theme, ThemeMode, ThemeVariant } from "../../themes/types";
import { useSettingsStore } from "../../store/useSettingsStore";
import { t } from "../../lib/i18n";
import { ColorField } from "../ui/ColorPicker";
import { ThemePreview } from "./ThemePreview";
import { createThemeDraft, colorSwatchHex, INTERFACE_COLORS, SIDEBAR_COLORS, type ColorControl } from "./themeDraft";
import "./themeEditor.css";

const ANSI_NAMES = ["Rojo", "Verde", "Amarillo", "Azul", "Magenta", "Cian"];

const ColorRow: React.FC<{ label: string; value: string; onChange: (value: string) => void }> = ({ label, value, onChange }) => (
  <div className="theme-color-row">
    <ColorField value={colorSwatchHex(value)} onChange={onChange} label={t(label)} className="theme-color-swatch" />
    <span>{label}</span>
    <code title={value}>{value}</code>
  </div>
);

export const ThemeEditor: React.FC<{ source: Theme; editing: boolean; onClose: () => void }> = ({ source, editing, onClose }) => {
  const [draft, setDraft] = useState(() => createThemeDraft(source, editing));
  const [appearance, setAppearance] = useState<ThemeMode | "soft">(() => {
    const s = useSettingsStore.getState();
    return s.themePref === "soft" ? "soft" : s.getResolvedMode();
  });
  const mode = appearance === "dark" ? "dark" : "light";
  const panel = useRef<HTMLDivElement>(null);
  const name = useRef<HTMLInputElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const variant = draft.variants[mode]!;

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    name.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      // The color picker handles Escape in capture phase, before the editor or Settings.
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        e.stopPropagation();
        close.current();
      }
      if (e.key !== "Tab" || !panel.current?.contains(document.activeElement)) return;
      const controls = [...panel.current.querySelectorAll<HTMLElement>('button:not([disabled]), input, [tabindex="0"]')];
      const first = controls[0], last = controls[controls.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); }
    };
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("keydown", onKey); previous?.focus(); };
  }, []);

  const updateVariant = (patch: Partial<ThemeVariant>) => setDraft(current => ({
    ...current, variants: { ...current.variants, [mode]: { ...current.variants[mode], ...patch } },
  }));
  const updateColor = (control: ColorControl, value: string) => {
    const colors = { ...variant.colors, [control.key]: value };
    for (const key of control.related ?? []) colors[key] = value;
    updateVariant({ colors });
  };
  const updateTerminal = (patch: Partial<TerminalPalette>) => updateVariant({ terminal: { ...variant.terminal, ...patch } });
  const updateAnsi = (index: number, value: string) => {
    const ansi = [...variant.terminal!.ansi!] as [string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string];
    ansi[index] = value;
    updateTerminal({ ansi });
  };
  const save = () => {
    useSettingsStore.getState().addCustomTheme({ ...draft, name: draft.name.trim() || t("Mi tema") });
    onClose();
  };
  const colors = (controls: ColorControl[]) => controls.map(control => (
    <ColorRow key={control.key} label={control.label} value={variant.colors![control.key] ?? "#808080"} onChange={value => updateColor(control, value)} />
  ));

  return createPortal(
    <div className="theme-editor-scrim app-scrim" onMouseDown={e => { e.stopPropagation(); onClose(); }}>
      <div ref={panel} className="theme-editor sheet-enter" role="dialog" aria-modal="true" aria-label={t(editing ? "Editar paleta" : "Nueva paleta")} onMouseDown={e => e.stopPropagation()}>
        <header className="theme-editor-header">
          <div><h2>{editing ? "Editar paleta" : "Nueva paleta"}</h2><p>Diseña tu Maquina</p></div>
          <button type="button" className="theme-editor-icon" onClick={onClose} aria-label={t("Cerrar editor de paleta")}><X size={17} /></button>
        </header>
        <div className="theme-editor-body">
          <aside className="theme-editor-controls">
            <label className="theme-editor-name"><span>Nombre de la paleta</span><input ref={name} value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })} /></label>
            <div className="theme-mode-switch" role="group" aria-label={t("Variante de la paleta")}>
              {(["dark", "light", "soft"] as const).map(value => <button key={value} type="button" aria-pressed={appearance === value} onClick={() => setAppearance(value)}>{value === "dark" ? <Moon size={13} /> : value === "light" ? <Sun size={13} /> : <Sunset size={13} />}{value === "dark" ? "Oscuro" : value === "light" ? "Claro" : "Suave"}</button>)}
            </div>
            <p className="theme-editor-hint">Cada variante conserva sus propios colores.</p>
            {appearance === "soft" && <p className="theme-editor-hint">Suave aplica un tono cálido a la variante clara. Los cambios se guardan en esa variante.</p>}
            <section><h3>Interfaz</h3>{colors(INTERFACE_COLORS)}</section>
            <section><h3>Espacios y bots</h3>{colors(SIDEBAR_COLORS)}</section>
            <section><h3>Terminal</h3>
              <ColorRow label="Fondo de terminal" value={variant.terminal!.background!} onChange={background => updateTerminal({ background })} />
              <ColorRow label="Texto de terminal" value={variant.terminal!.foreground!} onChange={foreground => updateTerminal({ foreground })} />
              <ColorRow label="Cursor" value={variant.terminal!.cursor!} onChange={cursor => updateTerminal({ cursor })} />
              <ColorRow label="Texto del cursor" value={variant.terminal!.cursorAccent!} onChange={cursorAccent => updateTerminal({ cursorAccent })} />
              <ColorRow label="Selección de terminal" value={variant.terminal!.selection!} onChange={selection => updateTerminal({ selection })} />
              <h4>Colores ANSI</h4>
              {ANSI_NAMES.map((label, i) => <ColorRow key={label} label={label} value={variant.terminal!.ansi![i + 1]} onChange={value => updateAnsi(i + 1, value)} />)}
              <details><summary>Colores ANSI adicionales</summary>
                <ColorRow label="Negro ANSI" value={variant.terminal!.ansi![0]} onChange={value => updateAnsi(0, value)} />
                <ColorRow label="Blanco ANSI" value={variant.terminal!.ansi![7]} onChange={value => updateAnsi(7, value)} />
                <ColorRow label="Negro brillante" value={variant.terminal!.ansi![8]} onChange={value => updateAnsi(8, value)} />
                {ANSI_NAMES.map((label, i) => <ColorRow key={label} label={`${label} brillante`} value={variant.terminal!.ansi![i + 9]} onChange={value => updateAnsi(i + 9, value)} />)}
                <ColorRow label="Blanco brillante" value={variant.terminal!.ansi![15]} onChange={value => updateAnsi(15, value)} />
              </details>
            </section>
          </aside>
          <div className="theme-editor-stage">
            <ThemePreview theme={draft} mode={appearance} />
            <p className="theme-editor-hint">Vista previa con contenido de ejemplo. Los colores se aplican al guardar; el fondo y la transparencia de tu app se conservan.</p>
          </div>
        </div>
        <footer className="theme-editor-footer">
          <span>Vista previa en tiempo real</span>
          <button type="button" className="theme-editor-cancel" onClick={onClose}>Cancelar</button>
          <button type="button" className="theme-editor-save" onClick={save}><Check size={14} />Guardar y aplicar</button>
        </footer>
      </div>
    </div>, document.body,
  );
};
