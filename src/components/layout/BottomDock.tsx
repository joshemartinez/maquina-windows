import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Keyboard,
  Smartphone,
  Bot,
  FolderOpen,
  GitBranch,
  Globe,
  LayoutGrid,
  Mic,
  NotebookPen,
  Pencil,
  Plus,
  Server,
  SlidersHorizontal,
  SquareTerminal,
  Terminal,
  Users,
  Workflow,
} from "lucide-react";
import { useTeamStore } from "../../store/useTeamStore";
import Dock, { APP_DOCK_STYLE, type DockItemData, type DockMenuItem } from "../dock/Dock";
import { WidgetType } from "../../types/workspace";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { useSshStore } from "../../store/useSshStore";
import { useVoiceDockItem } from "../voice/useVoiceDockItem";
import { listWslDistros } from "../../lib/tauriBridge";
import { openShellTerminal } from "../../lib/launchAgents";
import { AnchoredPopover } from "../ui/kit";
import { AgentLauncher } from "./AgentLauncher";
import { WidgetGallery } from "./WidgetGallery";
import { SshManager, connectSsh } from "./SshManager";
import { formatCombo, getCombo, SHORTCUT_DEFS } from "../../lib/shortcuts";
import { useSettingsStore } from "../../store/useSettingsStore";
import { t } from "../../lib/i18n";
import { useAppImageDock } from "./AppImageDock";
import { AndroidAppsIcon } from "../widgets/AndroidAppsIcon";
import { TuxIcon } from "../widgets/TuxIcon";

/** Each tool gets the glyph that says what it launches. */
const TOOLS: {
  type: WidgetType;
  label: string;
  shortcut: string;
  icon: React.ElementType;
}[] = [
  { type: "terminal", label: "Terminal PTY", shortcut: "Alt+T", icon: SquareTerminal },
  { type: "files", label: "Archivos", shortcut: "Alt+E", icon: FolderOpen },
  { type: "browser", label: "Localhost / Web", shortcut: "Alt+B", icon: Globe },
  { type: "git", label: "Git y Worktrees", shortcut: "Alt+G", icon: GitBranch },
  { type: "ai-agent", label: "Agente IA", shortcut: "Alt+A", icon: Bot },
  { type: "flowchart", label: "Diagrama de flujo", shortcut: "Alt+D", icon: Workflow },
  { type: "notes", label: "Bloc de notas", shortcut: "Alt+N", icon: NotebookPen },
  { type: "macropad", label: "Macro Pad", shortcut: "Alt+M", icon: Keyboard },
  { type: "airplay", label: "Duplicar pantalla", shortcut: "Alt+P", icon: Smartphone },
  { type: "android", label: "Android APK", shortcut: "Alt+K", icon: AndroidAppsIcon },
];

/** Every colour comes from the active theme, so the dock follows palette and light/dark changes. */
/** The dock and its menus follow the active theme (see APP_DOCK_STYLE in Dock.tsx) */
export const DOCK_STYLE = APP_DOCK_STYLE;

const ORDER_KEY = "maquina_dock_order_v1";
const HIDDEN_KEY = "maquina_dock_hidden_v1";

/** What can be shown or hidden in the dock, in the order the customiser lists it */
const CATALOG: { id: string; label: string; icon: React.ElementType }[] = [
  ...TOOLS.map((t) => ({ id: t.type as string, label: t.label, icon: t.icon })),
  { id: "widgets", label: "Widgets: reloj, tareas, cuotas…", icon: LayoutGrid },
  { id: "team", label: "Equipo de agentes", icon: Users },
  { id: "voice", label: "Micrófono (dictado por voz)", icon: Mic },
];

/** Nothing is hidden at first */
const DEFAULT_HIDDEN: string[] = [];

function loadHidden(): string[] {
  try {
    const stored = localStorage.getItem(HIDDEN_KEY);
    if (stored === null) return DEFAULT_HIDDEN;
    const raw = JSON.parse(stored || "[]");
    return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

/** The list that adds things to the dock or takes them away */
const DockCustomizer: React.FC<{ anchor: DOMRect; hidden: string[]; linuxApps: boolean; onChange: (hidden: string[]) => void; onClose: () => void }> = ({ anchor, hidden, linuxApps, onChange, onClose }) => (
  <AnchoredPopover anchor={anchor} label="Personalizar el dock" onClose={onClose} width={300} placement="above" ignoreEl={document.querySelector<HTMLElement>('.dock-item[data-id="customize"]')}>
    <div data-dock-keep="">
    <p className="mb-2 text-[11px] text-neutral-500">Elige qué botones quieres en el dock. Los atajos de teclado siguen funcionando.</p>
    <ul className="space-y-0.5">
      {(linuxApps ? [...CATALOG, { id: "linux-apps", label: t("Apps de Linux"), icon: TuxIcon }] : CATALOG).map((entry) => {
        const on = !hidden.includes(entry.id);
        const Icon = entry.icon;
        return (
          <li key={entry.id}>
            <button
              type="button"
              role="switch"
              aria-checked={on}
              onClick={() => onChange(on ? [...hidden, entry.id] : hidden.filter((id) => id !== entry.id))}
              className="flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left hover:bg-neutral-900 cursor-pointer"
            >
              <Icon className={`h-4 w-4 shrink-0 ${on ? "text-neutral-200" : "text-neutral-600"}`} strokeWidth={1.7} />
              <span className={`min-w-0 flex-1 truncate text-xs ${on ? "text-neutral-100" : "text-neutral-500"}`}>{entry.label}</span>
<span aria-hidden data-on={on} className="ios-switch ios-switch--sm"><span className="ios-switch-knob" /></span>
            </button>
          </li>
        );
      })}
    </ul>
    {hidden.length > 0 && (
      <button type="button" onClick={() => onChange([])} className="mt-2 w-full rounded-md border border-neutral-800 py-1.5 text-[11px] text-neutral-300 hover:bg-neutral-900 cursor-pointer">
        Mostrar todos
      </button>
    )}
    </div>
  </AnchoredPopover>
);

function loadOrder(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(ORDER_KEY) || "[]");
    return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

/**
 * The icons in the order the user left them. Separators keep their place; only the icons trade slots. An icon the saved
 * order has never seen (a new tool) goes right after the one that precedes it by default.
 */
function arrange(base: DockItemData[], saved: string[]): DockItemData[] {
  const slots = base.flatMap((item, i) => (item.separator ? [] : [i]));
  const byId = new Map(slots.map((i) => [base[i].id ?? base[i].label ?? String(i), base[i]]));
  const defaults = slots.map((i) => base[i].id ?? base[i].label ?? String(i));
  const order = saved.filter((id) => byId.has(id));
  defaults.forEach((id, k) => {
    if (order.includes(id)) return;
    const before = k > 0 ? order.indexOf(defaults[k - 1]) : -1;
    order.splice(before + 1, 0, id);
  });
  const out = base.slice();
  slots.forEach((slot, k) => {
    out[slot] = byId.get(order[k]) as DockItemData;
  });
  return out;
}

export const BottomDock: React.FC = () => {
  const rootRef = useRef<HTMLDivElement>(null);
  const { launcher: linuxLauncher, pinnedItems: appImages, popover: linuxPopover } = useAppImageDock(rootRef);
  const addNode = useWorkspaceStore((s) => s.addNode);
  const voiceItem = useVoiceDockItem();
  const shortcutOverrides = useSettingsStore((s) => s.shortcutOverrides);
  const [launcherAnchor, setLauncherAnchor] = useState<DOMRect | null>(null);
  const [galleryAnchor, setGalleryAnchor] = useState<DOMRect | null>(null);
  const [ssh, setSsh] = useState<{ anchor: DOMRect; adding: boolean } | null>(null);
  const [distros, setDistros] = useState<string[]>([]);
  const connections = useSshStore((s) => s.connections);
  const [savedOrder, setSavedOrder] = useState<string[]>(loadOrder);
  const [hidden, setHidden] = useState<string[]>(loadHidden);
  const [customAnchor, setCustomAnchor] = useState<DOMRect | null>(null);
  const [rearranging, setRearranging] = useState(false);
  const teamWaiting = useTeamStore((s) => s.requests.length);
  const teamWorking = useTeamStore((s) => s.agents.some((a) => a.status === "working"));

  const changeHidden = (next: string[]) => {
    setHidden(next);
    try {
      localStorage.setItem(HIDDEN_KEY, JSON.stringify(next));
    } catch {
      // the choice is only kept for this session
    }
  };

  useEffect(() => {
    let alive = true;
    void listWslDistros().then((list) => alive && setDistros(list));
    return () => {
      alive = false;
    };
  }, []);

  // The tools are plain launchers: no "open" dot and no count of how many windows exist.
  // Only the terminal (its launch menu) and the microphone (its own menu) react to right click.
  const items = useMemo<DockItemData[]>(() => {
    // Menu rows get no rectangle, so the panels that follow them hang from the terminal button itself
    const terminalRect = () =>
      document.querySelector<HTMLElement>('.dock-item[aria-label^="Terminal PTY"]')?.getBoundingClientRect() ??
      new DOMRect(window.innerWidth / 2 - 15, window.innerHeight - 50, 30, 30);

    const wslRow: DockMenuItem =
      distros.length === 0
        ? { label: "WSL (no detectado)", icon: <Terminal className="w-[1em] h-[1em]" strokeWidth={1.7} />, disabled: true }
        : distros.length === 1
        ? {
            label: "WSL",
            icon: <Terminal className="w-[1em] h-[1em]" strokeWidth={1.7} />,
            onClick: () => openShellTerminal(`WSL · ${distros[0]}`, `wsl:${distros[0]}`),
          }
        : {
            label: "WSL",
            icon: <Terminal className="w-[1em] h-[1em]" strokeWidth={1.7} />,
            items: distros.map((d) => ({ label: d, onClick: () => openShellTerminal(`WSL · ${d}`, `wsl:${d}`) })),
          };

    const sshRow: DockMenuItem = {
      label: "SSH",
      icon: <Server className="w-[1em] h-[1em]" strokeWidth={1.7} />,
      items: [
        ...connections.map<DockMenuItem>((c) => ({ label: c.name, onClick: () => connectSsh(c) })),
        ...(connections.length ? [{ separator: true } as DockMenuItem] : []),
        { label: "Añadir conexión…", icon: <Plus className="w-[1em] h-[1em]" />, onClick: () => setSsh({ anchor: terminalRect(), adding: true }) },
        ...(connections.length
          ? [{ label: "Administrar conexiones…", icon: <Pencil className="w-[1em] h-[1em]" />, onClick: () => setSsh({ anchor: terminalRect(), adding: false }) }]
          : []),
      ],
    };

    const terminalMenu: DockMenuItem[] = [
      {
        label: "Agentes y terminales…",
        icon: <SquareTerminal className="w-[1em] h-[1em]" strokeWidth={1.7} />,
        onClick: () => setLauncherAnchor(terminalRect()),
      },
      { separator: true },
      wslRow,
      sshRow,
    ];

    const tools = TOOLS.map<DockItemData>((tool) => {
      const Icon = tool.icon;
      return {
        id: tool.type,
        label: `${tool.label} (${formatCombo(getCombo(SHORTCUT_DEFS.find((d) => d.widget === tool.type)?.id ?? "newTerminal", shortcutOverrides))})`,
        icon: <Icon className="w-[1em] h-[1em]" strokeWidth={1.7} />,
        onClick: () => addNode(tool.type),
        menu: tool.type === "terminal" ? terminalMenu : undefined,
      };
    });
    const widgets: DockItemData = {
      id: "widgets",
      label: "Widgets: reloj, calendario, cuotas, tareas…",
      icon: <LayoutGrid className="w-[1em] h-[1em]" strokeWidth={1.7} />,
      onClick: () => setGalleryAnchor(document.querySelector<HTMLElement>('.dock-item[data-id="widgets"]')?.getBoundingClientRect() ?? terminalRect()),
    };
    const teamItem: DockItemData = {
      id: "team",
      label: teamWaiting ? `Equipo de agentes: ${teamWaiting} ${teamWaiting === 1 ? "petición" : "peticiones"} esperando` : "Equipo de agentes",
      icon: <Users className="w-[1em] h-[1em]" strokeWidth={1.7} />,
      active: teamWorking,
      badge: teamWaiting ? String(teamWaiting) : undefined,
      onClick: () => {
        useTeamStore.getState().setOpen(true);
      },
    };
    const launchers = [...tools, widgets, teamItem, ...(linuxLauncher ? [linuxLauncher, ...appImages] : [])]
      .filter((item) => !hidden.includes(item.id ?? ""));
    const mic = hidden.includes("voice") ? [] : [{ ...voiceItem, id: "voice" }];
    return [...launchers, ...(launchers.length && mic.length ? [{ separator: true } as DockItemData] : []), ...mic];
  }, [addNode, voiceItem, shortcutOverrides, distros, connections, hidden, teamWaiting, teamWorking, linuxLauncher, appImages]);

  // while the dock wobbles (hold an icon) a still button at the end opens the list of what the dock shows
  const customizeItem: DockItemData = useMemo(
    () => ({
      id: "customize",
      label: "Añadir o quitar botones del dock",
      fixed: true,
      icon: <SlidersHorizontal className="w-[1em] h-[1em]" strokeWidth={1.7} />,
      onClick: () => setCustomAnchor((open) => (open ? null : document.querySelector<HTMLElement>('.dock-item[data-id="customize"]')?.getBoundingClientRect() ?? new DOMRect(window.innerWidth / 2, window.innerHeight - 50, 30, 30))),
    }),
    []
  );
  const shown = useMemo(
    () => [...arrange(items, savedOrder), ...(rearranging || items.length === 0 ? [...(items.length ? [{ separator: true } as DockItemData] : []), customizeItem] : [])],
    [items, savedOrder, customizeItem, rearranging]
  );

  /** `from` and `to` are positions in `shown`: the icon that moved and the one it now sits on */
  const reorder = (from: number, to: number) => {
    if (shown[from]?.id === "customize" || shown[to]?.id === "customize") return;
    const slots = shown.flatMap((item, i) => (item.separator ? [] : [i]));
    const ids = slots.filter((i) => shown[i].id !== "customize").map((i) => shown[i].id ?? shown[i].label ?? String(i));
    const a = slots.indexOf(from);
    const b = slots.indexOf(to);
    if (a < 0 || b < 0 || a === b) return;
    const [moved] = ids.splice(a, 1);
    ids.splice(b, 0, moved);
    setSavedOrder(ids);
    try {
      localStorage.setItem(ORDER_KEY, JSON.stringify(ids));
    } catch {
      // the order is a convenience
    }
  };

  return (
    <div ref={rootRef} className="fixed inset-x-0 bottom-0 h-0 z-40 pointer-events-none">
      <Dock
        items={shown}
        onReorder={reorder}
        onEditingChange={(editing) => {
          setRearranging(editing);
          if (!editing) setCustomAnchor(null);
        }}
        baseItemSize={30}
        magnification={46}
        distance={120}
        panelHeight={44}
        gap={6}
        roundness={0.6}
        tiles={false}
        bounce
        badgeColor="#ff3b30"
        accentColor="var(--tint)"
        className="dock--minimal pointer-events-auto"
        style={DOCK_STYLE}
      />
      {customAnchor && <DockCustomizer anchor={customAnchor} hidden={hidden} linuxApps={!!linuxLauncher} onChange={changeHidden} onClose={() => setCustomAnchor(null)} />}
      {galleryAnchor && <WidgetGallery anchor={galleryAnchor} onClose={() => setGalleryAnchor(null)} />}
      {launcherAnchor && <AgentLauncher anchor={launcherAnchor} onClose={() => setLauncherAnchor(null)} />}
      {ssh && <SshManager anchor={ssh.anchor} adding={ssh.adding} onClose={() => setSsh(null)} />}
      {linuxPopover}
    </div>
  );
};
