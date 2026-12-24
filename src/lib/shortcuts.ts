import type { WidgetType } from "../types/workspace.ts";

/** Every in-app shortcut the user can rebind. Combos are stored as "Ctrl+Alt+Shift+Meta+Key". */
export type ShortcutId =
  | "commandPalette"
  | "openSettings"
  | "recordScreen"
  | "toggleMascot"
  | "newTerminal"
  | "newFiles"
  | "newBrowser"
  | "newGit"
  | "newAi"
  | "newFlowchart"
  | "newNotes"
  | "newMacropad"
  | "newAirplay"
  | "newAndroid"
  | "zoomIn"
  | "zoomOut"
  | "zoomReset"
  | "terminalNewTab" | "terminalClosePane" | "terminalNextTab" | "terminalPreviousTab"
  | "terminalSplitRight" | "terminalSplitDown" | "terminalMaximize"
  | "terminalFocusLeft" | "terminalFocusRight" | "terminalFocusUp" | "terminalFocusDown"
  | "terminalRenameTab" | "terminalReorderLeft" | "terminalReorderRight"
  | "terminalNextAttention" | "terminalParkTab"
  | "terminalCopy" | "terminalPaste" | "terminalSearch" | "terminalNewline"
  | "terminalFontIn" | "terminalFontOut" | "terminalFontReset"
  | "terminalHistorySearch" | "terminalComplete" | "terminalPrevCommand" | "terminalNextCommand"
  | "terminalAgentCenter" | "terminalProjectTools" | "terminalGuide";

export type ShortcutGroup = "General" | "Nueva ventana" | "Escala de la interfaz" | "Terminal";
export type ShortcutScope = "terminal" | "terminalTab" | "terminalInput";

export interface ShortcutDef {
  id: ShortcutId;
  label: string;
  group: ShortcutGroup;
  default: string;
  /** Widget created by this shortcut, when it is a "new window" one. */
  widget?: WidgetType;
  scope?: ShortcutScope;
  /** Terminal font zoom replaces UI zoom only while its input owns focus. */
  overridesGlobal?: ShortcutId;
}

export const SHORTCUT_DEFS: ShortcutDef[] = [
  { id: "commandPalette", label: "Buscar acciones", group: "General", default: "Ctrl+K" },
  { id: "openSettings", label: "Abrir ajustes", group: "General", default: "Ctrl+," },
  { id: "recordScreen", label: "Grabar pantalla / detener la grabación", group: "General", default: "Ctrl+Shift+R" },
  { id: "toggleMascot", label: "Mostrar u ocultar el bot", group: "General", default: "Ctrl+Shift+M" },
  { id: "newTerminal", label: "Nueva terminal", group: "Nueva ventana", default: "Alt+T", widget: "terminal" },
  { id: "newFiles", label: "Nuevo explorador de archivos", group: "Nueva ventana", default: "Alt+E", widget: "files" },
  { id: "newBrowser", label: "Nuevo navegador", group: "Nueva ventana", default: "Alt+B", widget: "browser" },
  { id: "newGit", label: "Nuevo panel de Git", group: "Nueva ventana", default: "Alt+G", widget: "git" },
  { id: "newAi", label: "Nuevo agente IA", group: "Nueva ventana", default: "Alt+A", widget: "ai-agent" },
  { id: "newFlowchart", label: "Nuevo diagrama", group: "Nueva ventana", default: "Alt+D", widget: "flowchart" },
  { id: "newNotes", label: "Nuevo bloc de notas", group: "Nueva ventana", default: "Alt+N", widget: "notes" },
  { id: "newMacropad", label: "Nuevo Macro Pad", group: "Nueva ventana", default: "Alt+M", widget: "macropad" },
  { id: "newAirplay", label: "Duplicar pantalla", group: "Nueva ventana", default: "Alt+P", widget: "airplay" },
  { id: "newAndroid", label: "Android APK", group: "Nueva ventana", default: "Alt+K", widget: "android" },
  { id: "zoomIn", label: "Aumentar la escala", group: "Escala de la interfaz", default: "Ctrl+=" },
  { id: "zoomOut", label: "Reducir la escala", group: "Escala de la interfaz", default: "Ctrl+-" },
  { id: "zoomReset", label: "Restablecer la escala", group: "Escala de la interfaz", default: "Ctrl+0" },
  { id: "terminalNewTab", label: "Nueva pestaña de terminal", group: "Terminal", scope: "terminal", default: "Ctrl+Shift+T" },
  { id: "terminalClosePane", label: "Cerrar panel", group: "Terminal", scope: "terminal", default: "Ctrl+Shift+W" },
  { id: "terminalNextTab", label: "Siguiente pestaña", group: "Terminal", scope: "terminal", default: "Ctrl+Tab" },
  { id: "terminalPreviousTab", label: "Pestaña anterior", group: "Terminal", scope: "terminal", default: "Ctrl+Shift+Tab" },
  { id: "terminalSplitRight", label: "Dividir a la derecha", group: "Terminal", scope: "terminal", default: "Ctrl+Shift+D" },
  { id: "terminalSplitDown", label: "Dividir hacia abajo", group: "Terminal", scope: "terminal", default: "Ctrl+Shift+E" },
  { id: "terminalMaximize", label: "Maximizar panel", group: "Terminal", scope: "terminal", default: "Ctrl+Shift+Enter" },
  { id: "terminalFocusLeft", label: "Enfocar panel izquierdo", group: "Terminal", scope: "terminal", default: "Alt+ArrowLeft" },
  { id: "terminalFocusRight", label: "Enfocar panel derecho", group: "Terminal", scope: "terminal", default: "Alt+ArrowRight" },
  { id: "terminalFocusUp", label: "Enfocar panel superior", group: "Terminal", scope: "terminal", default: "Alt+ArrowUp" },
  { id: "terminalFocusDown", label: "Enfocar panel inferior", group: "Terminal", scope: "terminal", default: "Alt+ArrowDown" },
  { id: "terminalRenameTab", label: "Renombrar pestaña", group: "Terminal", scope: "terminal", default: "F2" },
  { id: "terminalNextAttention", label: "Ir al siguiente agente que te necesita", group: "Terminal", scope: "terminal", default: "Ctrl+Shift+U" },
  { id: "terminalParkTab", label: "Aparcar pestaña", group: "Terminal", scope: "terminal", default: "Ctrl+Shift+H" },
  { id: "terminalReorderLeft", label: "Mover pestaña a la izquierda", group: "Terminal", scope: "terminalTab", default: "Shift+ArrowLeft" },
  { id: "terminalReorderRight", label: "Mover pestaña a la derecha", group: "Terminal", scope: "terminalTab", default: "Shift+ArrowRight" },
  { id: "terminalCopy", label: "Copiar selección", group: "Terminal", scope: "terminalInput", default: "Ctrl+Shift+C" },
  { id: "terminalPaste", label: "Pegar", group: "Terminal", scope: "terminalInput", default: "Ctrl+Shift+V" },
  { id: "terminalNewline", label: "Insertar salto de línea", group: "Terminal", scope: "terminalInput", default: "Shift+Enter" },
  { id: "terminalSearch", label: "Buscar en la salida", group: "Terminal", scope: "terminalInput", default: "Ctrl+Shift+F" },
  { id: "terminalFontIn", label: "Aumentar letra de terminal", group: "Terminal", scope: "terminalInput", default: "Ctrl+=", overridesGlobal: "zoomIn" },
  { id: "terminalFontOut", label: "Reducir letra de terminal", group: "Terminal", scope: "terminalInput", default: "Ctrl+-", overridesGlobal: "zoomOut" },
  { id: "terminalFontReset", label: "Restablecer letra de terminal", group: "Terminal", scope: "terminalInput", default: "Ctrl+0", overridesGlobal: "zoomReset" },
  { id: "terminalHistorySearch", label: "Buscar en el historial de comandos", group: "Terminal", scope: "terminalInput", default: "Ctrl+R" },
  { id: "terminalComplete", label: "Sugerencias para lo que escribes", group: "Terminal", scope: "terminalInput", default: "Ctrl+Space" },
  { id: "terminalPrevCommand", label: "Ir al comando anterior", group: "Terminal", scope: "terminalInput", default: "Ctrl+ArrowUp" },
  { id: "terminalNextCommand", label: "Ir al comando siguiente", group: "Terminal", scope: "terminalInput", default: "Ctrl+ArrowDown" },
  { id: "terminalAgentCenter", label: "Centro de agentes", group: "Terminal", scope: "terminal", default: "Ctrl+Shift+A" },
  { id: "terminalProjectTools", label: "Tareas y recetas del proyecto", group: "Terminal", scope: "terminal", default: "Ctrl+Shift+J" },
  { id: "terminalGuide", label: "¿Qué puedo hacer aquí?", group: "Terminal", scope: "terminal", default: "Ctrl+Shift+G" },
];

export const SHORTCUT_GROUPS: ShortcutGroup[] = ["General", "Nueva ventana", "Escala de la interfaz", "Terminal"];

export type ShortcutOverrides = Partial<Record<ShortcutId, string>>;

/** Combos that would break text editing or the OS, so they cannot be assigned. */
const RESERVED = new Set(["Ctrl+C", "Ctrl+V", "Ctrl+X", "Ctrl+A", "Ctrl+Z", "Ctrl+Y", "Ctrl+S", "Ctrl+F", "Alt+F4"]);

const MODIFIER_ORDER = ["Ctrl", "Alt", "Shift", "Meta"] as const;
const PURE_MODIFIERS = new Set(["Control", "Alt", "Shift", "Meta", "AltGraph", "OS"]);

function canonKey(key: string): string {
  if (key === " ") return "Space";
  if (key === "+") return "=";
  if (key === "_") return "-";
  if (key.length === 1) return key.toUpperCase();
  return key.length > 1 ? key[0].toUpperCase() + key.slice(1) : key;
}

/** Normalizes "ctrl + shift + space" and friends into the canonical stored form. */
export function canonCombo(combo: string): string {
  if (!combo) return "";
  const parts = combo.split("+").map((p) => p.trim()).filter((p, i, all) => p || i === all.length - 1);
  // a trailing "+" key ("Ctrl++") splits into an empty last part
  const key = parts.length && parts[parts.length - 1] === "" ? "=" : parts[parts.length - 1] ?? "";
  const mods = new Set(parts.slice(0, -1).map((m) => m.toLowerCase()));
  const ordered = MODIFIER_ORDER.filter((m) => mods.has(m.toLowerCase()) || (m === "Ctrl" && mods.has("control")));
  return [...ordered, canonKey(key)].join("+");
}

/** Reads a key press into a combo; null while only modifiers are held. */
export function comboFromEvent(e: KeyboardEvent): string | null {
  if (e.isComposing || e.getModifierState?.("AltGraph") || PURE_MODIFIERS.has(e.key)) return null;
  const mods: string[] = [];
  if (e.ctrlKey) mods.push("Ctrl");
  if (e.altKey) mods.push("Alt");
  if (e.shiftKey) mods.push("Shift");
  if (e.metaKey) mods.push("Meta");
  // shifted symbols arrive as the symbol itself ("+"), fold them back to the physical key
  return [...mods, canonKey(e.key)].join("+");
}

export function eventMatches(e: KeyboardEvent, combo: string): boolean {
  if (!combo) return false;
  const pressed = comboFromEvent(e);
  if (!pressed) return false;
  const want = canonCombo(combo);
  if (pressed === want) return true;
  // "Ctrl+=" is also reached through Shift (it is "+" on most layouts)
  return pressed === want.replace("Ctrl+", "Ctrl+Shift+") && want.endsWith("=") && !want.includes("Shift");
}

export function getCombo(id: ShortcutId, overrides: ShortcutOverrides): string {
  const custom = overrides[id];
  if (custom !== undefined) return custom;
  return SHORTCUT_DEFS.find((d) => d.id === id)?.default ?? "";
}

export function scopedShortcut(e: KeyboardEvent, overrides: ShortcutOverrides, scopes: readonly ShortcutScope[]): ShortcutId | undefined {
  return SHORTCUT_DEFS.find((def) => def.scope && scopes.includes(def.scope) && eventMatches(e, getCombo(def.id, overrides)))?.id;
}

/** "Ctrl+=" -> ["Ctrl", "+"]: the keycaps to draw. */
export function comboParts(combo: string): string[] {
  const canon = canonCombo(combo);
  if (!canon) return [];
  const parts = canon.split("+");
  const key = parts.pop() ?? "";
  const shown: Record<string, string> = { "=": "+", Space: "Espacio", Escape: "Esc", ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→" };
  return [...parts, shown[key] ?? key];
}

export function formatCombo(combo: string): string {
  return comboParts(combo).join(" ");
}

export type ComboCheck =
  | { ok: true }
  | { ok: false; reason: "needs-modifier" | "reserved" | "conflict"; with?: string };

/** Validates a combo for `id` against the rules and the other assigned shortcuts (and the voice one). */
export function checkCombo(
  id: ShortcutId,
  combo: string,
  overrides: ShortcutOverrides,
  voiceCombo?: string
): ComboCheck {
  const canon = canonCombo(combo);
  const parts = canon.split("+");
  const key = parts[parts.length - 1];
  const hasCommandModifier = parts.some((p) => p === "Ctrl" || p === "Alt" || p === "Meta");
  const isFunctionKey = /^F([1-9]|1[0-2])$/.test(key);
  const ownDef = SHORTCUT_DEFS.find((def) => def.id === id);
  const tabNavigation = ownDef?.scope === "terminalTab" && parts.includes("Shift") && /^Arrow(Left|Right|Up|Down)$/.test(key);
  const newlineShortcut = id === "terminalNewline" && canon === "Shift+Enter";
  if (!hasCommandModifier && !isFunctionKey && !tabNavigation && !newlineShortcut) return { ok: false, reason: "needs-modifier" };
  if (RESERVED.has(canon)) return { ok: false, reason: "reserved" };

  for (const def of SHORTCUT_DEFS) {
    if (def.id === id) continue;
    if (def.id === ownDef?.overridesGlobal || def.overridesGlobal === id) continue;
    if (canonCombo(getCombo(def.id, overrides)) === canon) return { ok: false, reason: "conflict", with: def.label };
  }
  if (voiceCombo && canonCombo(voiceCombo) === canon) {
    return { ok: false, reason: "conflict", with: "Dictado por voz" };
  }
  return { ok: true };
}

// Set while a settings field is listening for a new combo, so the global handler stays quiet.
let capturing = false;
export const setShortcutCapturing = (value: boolean) => {
  capturing = value;
};
export const isShortcutCapturing = () => capturing;
