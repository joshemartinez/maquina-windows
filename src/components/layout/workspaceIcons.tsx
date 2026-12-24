import React, { useEffect, useRef, useState } from "react";
import { closeMenuOnOutsidePress } from "../../lib/menuDismiss";
import {
  Box,
  Check,
  Code2,
  Cpu,
  Database,
  Flame,
  Folder,
  Gamepad2,
  GitBranch,
  Globe,
  Layers,
  Rocket,
  Server,
  Shield,
  Sparkles,
  Terminal,
  Upload,
  X,
  Zap,
  Bot, Brain, CircuitBoard, Workflow, Network, Cloud, HardDrive, Container, Boxes, Plug,
  Cable, Wifi, Monitor, Laptop, Smartphone, Keyboard, Mouse, Headphones, Mic, Camera,
  Video, Image, Music, Palette, Paintbrush, PenTool, Compass, Map, MapPin, Navigation,
  Search, ScanEye, Bug, FlaskConical, Wrench, Hammer, Settings, SlidersHorizontal, Lock, KeyRound,
  Fingerprint, Eye, Heart, Star, Trophy, Flag, Target, FileCode, FileText, BookOpen,
} from "lucide-react";
import type { WorkspaceCliIconId, WorkspaceIconId } from "../../types/workspace";
import { CliToolIcon } from "../ui/CliToolIcon";
import { CRYPTO_ICONS } from "./cryptoIcons";
import { LINUX_DISTRO_ICONS } from "./linuxDistroIcons";
import { AnchoredPopover, Button, TextInput } from "../ui/kit";
import { t } from "../../lib/i18n";
import {
  customWorkspaceIconSrc,
  fileToCustomWorkspaceIcon,
  isCustomWorkspaceIcon,
  loadCustomWorkspaceIcons,
  removeCustomWorkspaceIcon,
  saveCustomWorkspaceIcon,
  subscribeCustomWorkspaceIcons,
  type CustomWorkspaceIconEntry,
} from "../../lib/customWorkspaceIcons";

type WorkspaceIcon = {
  id: WorkspaceIconId;
  label: string;
  icon: React.FC<{ className?: string; size?: number }>;
};

// Reuse Maquina's bundled brand SVGs (including their original fills and gradients).
const CLI_ICONS: { id: WorkspaceCliIconId; label: string }[] = [
  { id: "codex", label: "Codex" },
  { id: "claude", label: "Claude Code" },
  { id: "clawd", label: "Clawd" },
  { id: "pi", label: "Pi" },
  { id: "opencode", label: "OpenCode" },
  { id: "gemini", label: "Gemini CLI" },
  { id: "deepseek-harness", label: "DeepSeek Harness" },
  { id: "qwen", label: "Qwen Code" },
  { id: "copilot", label: "GitHub Copilot" },
  { id: "cursor", label: "Cursor" },
  { id: "cline", label: "Cline" },
  { id: "continue", label: "Continue" },
  { id: "kilo", label: "Kilo Code" },
  { id: "amp", label: "Amp" },
  { id: "crush", label: "Crush" },
  { id: "aider", label: "Aider" },
  { id: "goose", label: "Goose" },
  { id: "openhands", label: "OpenHands" },
  { id: "openclaw", label: "OpenClaw" },
  { id: "mistral", label: "Mistral Vibe" },
  { id: "kimi", label: "Kimi CLI" },
  { id: "kiro", label: "Kiro" },
  { id: "antigravity", label: "Antigravity" },
  { id: "grok", label: "Grok" },
  { id: "hermes", label: "Hermes" },
  { id: "nanobot", label: "Nanobot" },
  { id: "interpreter", label: "Open Interpreter" },
  { id: "ollama", label: "Ollama" },
  { id: "lmstudio", label: "LM Studio" },
  { id: "gh", label: "GitHub CLI" },
];

const TOOL_ICONS: WorkspaceIcon[] = CLI_ICONS.map(({ id, label }) => ({
  id: `cli-${id}`,
  label,
  icon: ({ className }) => <CliToolIcon id={id} className={className ?? "h-3.5 w-3.5"} />,
}));

/** Icons a space (and a terminal tab) can wear; shared by the top bar and the terminal view. */
export const WORKSPACE_ICONS: WorkspaceIcon[] = [
  { id: "layers", label: "Capas", icon: Layers },
  { id: "terminal", label: "Terminal", icon: Terminal },
  { id: "code", label: "Código", icon: Code2 },
  { id: "cpu", label: "CPU / IA", icon: Cpu },
  { id: "globe", label: "Web", icon: Globe },
  { id: "git", label: "Git", icon: GitBranch },
  { id: "database", label: "Base de Datos", icon: Database },
  { id: "server", label: "Servidor", icon: Server },
  { id: "flame", label: "Fuego", icon: Flame },
  { id: "zap", label: "Rayo", icon: Zap },
  { id: "rocket", label: "Cohete", icon: Rocket },
  { id: "sparkles", label: "IA / Magia", icon: Sparkles },
  { id: "box", label: "Paquete", icon: Box },
  { id: "shield", label: "Seguridad", icon: Shield },
  { id: "folder", label: "Proyecto", icon: Folder },
  { id: "gamepad", label: "Game Dev", icon: Gamepad2 },
  { id: "bot", label: "Robot", icon: Bot },
  { id: "brain", label: "Cerebro", icon: Brain },
  { id: "circuit-board", label: "Circuito", icon: CircuitBoard },
  { id: "workflow", label: "Flujo de trabajo", icon: Workflow },
  { id: "network", label: "Red", icon: Network },
  { id: "cloud", label: "Nube", icon: Cloud },
  { id: "hard-drive", label: "Disco", icon: HardDrive },
  { id: "container", label: "Contenedor", icon: Container },
  { id: "boxes", label: "Módulos", icon: Boxes },
  { id: "plug", label: "Conexión", icon: Plug },
  { id: "cable", label: "Cable", icon: Cable },
  { id: "wifi", label: "Wi-Fi", icon: Wifi },
  { id: "monitor", label: "Monitor", icon: Monitor },
  { id: "laptop", label: "Portátil", icon: Laptop },
  { id: "smartphone", label: "Móvil", icon: Smartphone },
  { id: "keyboard", label: "Teclado", icon: Keyboard },
  { id: "mouse", label: "Ratón", icon: Mouse },
  { id: "headphones", label: "Auriculares", icon: Headphones },
  { id: "mic", label: "Micrófono", icon: Mic },
  { id: "camera", label: "Cámara", icon: Camera },
  { id: "video", label: "Vídeo", icon: Video },
  { id: "image", label: "Imagen", icon: Image },
  { id: "music", label: "Música", icon: Music },
  { id: "palette", label: "Paleta", icon: Palette },
  { id: "paintbrush", label: "Pincel", icon: Paintbrush },
  { id: "pen-tool", label: "Diseño vectorial", icon: PenTool },
  { id: "compass", label: "Brújula", icon: Compass },
  { id: "map", label: "Mapa", icon: Map },
  { id: "map-pin", label: "Ubicación", icon: MapPin },
  { id: "navigation", label: "Navegación", icon: Navigation },
  { id: "search", label: "Búsqueda", icon: Search },
  { id: "scan-eye", label: "Visión", icon: ScanEye },
  { id: "bug", label: "Depuración", icon: Bug },
  { id: "flask", label: "Laboratorio", icon: FlaskConical },
  { id: "wrench", label: "Herramientas", icon: Wrench },
  { id: "hammer", label: "Construcción", icon: Hammer },
  { id: "settings", label: "Configuración", icon: Settings },
  { id: "sliders", label: "Ajustes", icon: SlidersHorizontal },
  { id: "lock", label: "Candado", icon: Lock },
  { id: "key", label: "Clave", icon: KeyRound },
  { id: "fingerprint", label: "Identidad", icon: Fingerprint },
  { id: "eye", label: "Vista", icon: Eye },
  { id: "heart", label: "Corazón", icon: Heart },
  { id: "star", label: "Estrella", icon: Star },
  { id: "trophy", label: "Trofeo", icon: Trophy },
  { id: "flag", label: "Bandera", icon: Flag },
  { id: "target", label: "Objetivo", icon: Target },
  { id: "file-code", label: "Archivo de código", icon: FileCode },
  { id: "file-text", label: "Documento", icon: FileText },
  { id: "book", label: "Documentación", icon: BookOpen },
  ...TOOL_ICONS,
  ...CRYPTO_ICONS,
  ...LINUX_DISTRO_ICONS,
];

export function renderWorkspaceIcon(
  iconId: WorkspaceIconId | undefined,
  className = "w-3.5 h-3.5",
  customFit: "contain" | "cover" = "contain"
) {
  const customSrc = customWorkspaceIconSrc(iconId);
  if (customSrc) {
    const isSvg = customSrc.startsWith("data:image/svg+xml");
    const fitClass = customFit === "cover" && !isSvg ? "object-cover" : "object-contain";
    const radiusClass = customFit === "cover" ? "" : "rounded-[3px]";
    return (
      <img
        src={customSrc}
        alt=""
        aria-hidden="true"
        draggable={false}
        className={`shrink-0 ${fitClass} ${radiusClass} ${className}`.trim()}
      />
    );
  }
  const found = WORKSPACE_ICONS.find((i) => i.id === iconId) || WORKSPACE_ICONS[0];
  const IconComp = found.icon;
  return <IconComp className={className} />;
}

export function IconPicker({ value, onPick }: { value: WorkspaceIconId; onPick: (id: WorkspaceIconId) => void }) {
  const [query, setQuery] = useState("");
  const [customIcons, setCustomIcons] = useState<CustomWorkspaceIconEntry[]>(() => loadCustomWorkspaceIcons());
  const [uploading, setUploading] = useState(false);
  const [draggingFile, setDraggingFile] = useState(false);
  const [error, setError] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    return subscribeCustomWorkspaceIcons(() => setCustomIcons(loadCustomWorkspaceIcons()));
  }, []);

  const handleFile = async (file: File) => {
    setError("");
    setUploading(true);
    try {
      const entry = await fileToCustomWorkspaceIcon(file);
      saveCustomWorkspaceIcon(entry);
      onPick(entry.id);
    } catch (err) {
      setError(t(err instanceof Error ? err.message : String(err)));
    } finally {
      setUploading(false);
    }
  };

  const normalize = (text: string) => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const needle = normalize(query.trim());
  const activeCustomSrc = customWorkspaceIconSrc(value);
  const allCustom =
    activeCustomSrc && !customIcons.some((item) => item.id === value)
      ? [{ id: value as CustomWorkspaceIconEntry["id"], name: "Icono personalizado", createdAt: 0 }, ...customIcons]
      : customIcons;
  const matchingCustom = allCustom.filter((item) => !needle || normalize(item.name).includes(needle));
  const matching = WORKSPACE_ICONS.filter(item => normalize(`${item.label} ${item.id}`).includes(needle));
  const groups = [
    { label: "Herramientas e IA", items: matching.filter(item => item.id.startsWith("cli-")) },
    { label: "Distros de Linux", items: matching.filter(item => item.id.startsWith("linux-")) },
    { label: "Criptomonedas", items: matching.filter(item => item.id.startsWith("crypto-")) },
    { label: "Iconos generales", items: matching.filter(item => !item.id.startsWith("cli-") && !item.id.startsWith("linux-") && !item.id.startsWith("crypto-")) },
  ];
  return (
    <div
      className={`space-y-2 rounded-lg transition-colors ${draggingFile ? "ring-1 ring-[var(--tint)] bg-[var(--tint-soft)] p-1 -m-1" : ""}`}
      onDragOver={(event) => {
        if (event.dataTransfer?.types.includes("Files")) {
          event.preventDefault();
          setDraggingFile(true);
        }
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDraggingFile(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        setDraggingFile(false);
        const file = event.dataTransfer?.files?.[0];
        if (file) void handleFile(file);
      }}
    >
      <div className="flex items-center gap-1.5">
        <TextInput
          value={query}
          onChange={event => setQuery(event.target.value)}
          placeholder="Buscar iconos…"
          aria-label="Buscar iconos"
          className="h-8 flex-1 min-w-0"
          onKeyDown={event => { if (event.key === "Enter") event.preventDefault(); }}
        />
        <button
          type="button"
          disabled={uploading}
          onClick={() => fileRef.current?.click()}
          title={t("Subir PNG, SVG, JPG, WebP, GIF o ICO")}
          aria-label={t("Subir icono personalizado")}
          className="h-8 px-2.5 rounded-md border border-neutral-800 bg-neutral-900/80 hover:bg-neutral-800 text-xs text-neutral-200 inline-flex items-center gap-1.5 shrink-0 cursor-pointer disabled:opacity-40"
        >
          <Upload className="w-3.5 h-3.5 shrink-0" />
          <span>{t(uploading ? "Cargando…" : "Subir icono")}</span>
        </button>
        <input
          ref={fileRef}
          type="file"
          accept="image/*,.svg,.ico"
          aria-label={t("Archivo de icono personalizado")}
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) void handleFile(file);
          }}
        />
      </div>
      {error && (
        <p role="alert" className="text-[11px] text-red-400">
          {error}
        </p>
      )}
      <div className="max-h-[min(15rem,35vh)] overflow-y-auto overscroll-contain space-y-2 pr-1" role="group" aria-label="Iconos disponibles">
        {matchingCustom.length > 0 && (
          <div role="group" aria-label={t("Iconos personalizados")}>
            <div className="mb-1 text-[10px] text-neutral-500">{t("Iconos personalizados")}</div>
            <div className="grid grid-cols-8 gap-1">
              {matchingCustom.map((item) => {
                const selected = value === item.id;
                const saved = customIcons.some((entry) => entry.id === item.id);
                const src = customWorkspaceIconSrc(item.id);
                if (!src) return null;
                return (
                  <div key={item.id} className="relative group">
                    <button
                      type="button"
                      onClick={() => onPick(item.id)}
                      title={item.name}
                      aria-label={item.name}
                      aria-pressed={selected}
                      className={`w-full h-8 rounded-md flex items-center justify-center overflow-hidden cursor-pointer ${
                        selected
                          ? "bg-neutral-800 text-white ring-1 ring-neutral-600"
                          : "text-neutral-400 hover:bg-neutral-900 hover:text-white"
                      }`}
                    >
                      <img
                        src={src}
                        alt=""
                        aria-hidden="true"
                        draggable={false}
                        className={`w-6 h-6 rounded-[4px] ${src.startsWith("data:image/svg+xml") ? "object-contain" : "object-cover"}`}
                      />
                    </button>
                    {saved && (
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          removeCustomWorkspaceIcon(item.id);
                        }}
                        title={t("Quitar icono {name}", { name: item.name })}
                        aria-label={t("Quitar icono {name}", { name: item.name })}
                        className="absolute -top-1 -right-1 h-3.5 w-3.5 rounded-full bg-neutral-900 border border-neutral-700 text-neutral-400 hover:text-white hover:bg-red-500 hover:border-red-500 flex items-center justify-center opacity-0 group-hover:opacity-100 focus-visible:opacity-100 cursor-pointer"
                      >
                        <X className="w-2.5 h-2.5" />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
        {groups.filter(group => group.items.length).map(group => (
          <div key={group.label} role="group" aria-label={group.label}>
            <div className="mb-1 text-[10px] text-neutral-500">{group.label}</div>
            <div className="grid grid-cols-8 gap-1">
              {group.items.map((item) => {
                const IconComp = item.icon;
                const selected = value === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onPick(item.id)}
                    title={item.label}
                    aria-label={item.label}
                    aria-pressed={selected}
                    className={`h-8 rounded-md flex items-center justify-center cursor-pointer ${
                      selected
                        ? "bg-neutral-800 text-white ring-1 ring-neutral-600"
                        : "text-neutral-400 hover:bg-neutral-900 hover:text-white"
                    }`}
                  >
                    <IconComp className="w-4 h-4" />
                  </button>
                );
              })}
            </div>
          </div>
        ))}
        {!matching.length && !matchingCustom.length && <p className="py-3 text-center text-xs text-neutral-500" role="status">Sin iconos para esta búsqueda</p>}
      </div>
    </div>
  );
}

/** "Renombrar y cambiar icono": the popover a space or tab opens from its right-click menu. Without `icon` or `allowAutoIcon`, only the name is edited. */
export function EditNameIconPopover({
  anchor,
  label,
  placeholder,
  name,
  icon,
  allowAutoIcon = false,
  autoIcon,
  onSave,
  onClose,
}: {
  anchor: DOMRect | null;
  label: string;
  placeholder: string;
  name: string;
  icon?: WorkspaceIconId;
  allowAutoIcon?: boolean;
  autoIcon?: WorkspaceIconId;
  onSave: (name: string, icon: WorkspaceIconId | undefined) => void;
  onClose: () => void;
}) {
  const [draftName, setDraftName] = useState(name);
  const [draftIcon, setDraftIcon] = useState<WorkspaceIconId | undefined>(icon);
  useEffect(() => { setDraftName(name); setDraftIcon(icon); }, [name, icon]);
  const showIconPicker = Boolean(draftIcon || allowAutoIcon);
  const previewIcon = draftIcon ?? autoIcon ?? "terminal";
  return (
    <AnchoredPopover
      anchor={anchor}
      label={label}
      placement={anchor && anchor.top > window.innerHeight / 2 ? "above" : "below"}
      onClose={onClose}
      onSubmit={(e) => {
        e.preventDefault();
        if (!draftName.trim()) return;
        onSave(draftName.trim(), draftIcon);
        onClose();
      }}
    >
      <div className="flex items-center gap-2">
        {showIconPicker && (
          <span className="w-8 h-8 rounded-md overflow-hidden bg-neutral-900 border border-neutral-800 flex items-center justify-center text-neutral-200 shrink-0">
            {isCustomWorkspaceIcon(previewIcon)
              ? renderWorkspaceIcon(previewIcon, "w-full h-full", "cover")
              : renderWorkspaceIcon(previewIcon, "w-6 h-6")}
          </span>
        )}
        <TextInput
          value={draftName}
          onChange={(e) => setDraftName(e.target.value)}
          placeholder={placeholder}
          aria-label={placeholder}
          maxLength={100}
          className="h-8"
          autoFocus
          onFocus={(e) => e.currentTarget.select()}
        />
      </div>

      {showIconPicker && (
        <div className="space-y-1.5">
          {allowAutoIcon && (
            <div className="flex items-center justify-between text-[11px] text-neutral-400">
              <span>{t(draftIcon ? "Icono personalizado" : "Icono automático según el agente")}</span>
              {draftIcon && (
                <button
                  type="button"
                  onClick={() => setDraftIcon(undefined)}
                  className="text-[11px] text-[var(--tint)] hover:underline cursor-pointer"
                >
                  {t("Usar automático")}
                </button>
              )}
            </div>
          )}
          <IconPicker value={previewIcon} onPick={setDraftIcon} />
        </div>
      )}

      <div className="flex items-center justify-between gap-2 pt-0.5">
        <span className="text-[11px] text-neutral-600 flex items-center gap-1.5">
          <span className="kbd">↵</span> guardar
        </span>
        <div className="flex items-center gap-1.5">
          <Button size="sm" variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button size="sm" type="submit" variant="primary" disabled={!draftName.trim()}>
            Guardar
          </Button>
        </div>
      </div>
    </AnchoredPopover>
  );
}

/** The small right-click menu of a space tab, at a fixed screen point; closes on outside press or Escape. */
export function TabContextMenu({ x, y, onClose, children }: { x: number; y: number; onClose: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x, y });
  // the menu measures itself and stays fully on screen, wherever the click was
  React.useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const w = el.offsetWidth, h = el.offsetHeight, gap = 6;
    const left = x + w + gap > window.innerWidth ? Math.max(gap, Math.min(x - w, window.innerWidth - w - gap)) : x;
    const top = y + h + gap > window.innerHeight ? Math.max(gap, Math.min(y - h, window.innerHeight - h - gap)) : y;
    setPos({ x: Math.max(gap, left), y: Math.max(gap, top) });
  }, [x, y]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    const stop = closeMenuOnOutsidePress(() => ref.current, onClose);
    return () => {
      stop();
      window.removeEventListener("keydown", onKey);
    };
  }, [onClose]);
  return (
    <div
      ref={ref}
      role="menu"
      onMouseDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
      style={{ left: pos.x, top: pos.y, maxHeight: "calc(100vh - 12px)", overflowY: "auto" }}
      className="surface-enter fixed z-[1200] min-w-48 w-max rounded-lg bg-neutral-950 border border-neutral-800 p-1 shadow-2xl text-xs select-none"
    >
      {children}
    </div>
  );
}

export function TabMenuItem({ icon, label, danger, disabled, checked, onClick }: { icon: React.ReactNode; label: string; danger?: boolean; disabled?: boolean; checked?: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      aria-checked={checked}
      onClick={onClick}
      className={`w-full flex items-center gap-2 h-7 px-2 rounded-md text-left ${
        disabled
          ? "opacity-40 cursor-not-allowed text-neutral-500"
          : danger
          ? "cursor-pointer text-red-400 hover:bg-red-500/10"
          : "cursor-pointer text-neutral-200 hover:bg-neutral-900"
      }`}
    >
      {icon}
      <span className="flex-1">{label}</span>
      {checked !== undefined && (
        <span className="w-3.5 h-3.5 flex items-center justify-center shrink-0">
          {checked ? <Check className="w-3.5 h-3.5 text-[var(--tint)]" /> : null}
        </span>
      )}
    </button>
  );
}
