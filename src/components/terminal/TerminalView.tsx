import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { ChevronDown, ChevronLeft, ChevronRight, Columns2, Rows2, Plus, X, Terminal, Maximize2, Minimize2, Keyboard, AlertCircle, Settings2, MoreHorizontal, Monitor, Pencil, FolderOpen, FolderPlus, GitBranch, GitFork, GripHorizontal, Globe, StickyNote, Server, Archive, ArchiveRestore, BellRing, Bot, ListChecks, Bell, Circle, Film, Radio, Shield, ShieldAlert, Sparkles, Compass, KeyRound, MessageSquareCode } from "lucide-react";
import { TerminalWidget } from "../widgets/TerminalWidget";
import { BrowserWidget } from "../widgets/BrowserWidget";
import { NotesSnippetsWidget } from "../widgets/NotesSnippetsWidget";
import { useWebServers } from "../widgets/useWebServers";
import { UsageRings } from "../bots/UsageRings";
import { TerminalSystemStats } from "./TerminalSystemStats";
import { Button, IconButton, Modal, TextInput } from "../ui/kit";
import { DirectoryPickerModal } from "../layout/DirectoryPickerModal";
import { useTerminalViewStore, activeTerminal, paneIds, type Workstation } from "../../store/useTerminalViewStore";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { useWorkspacesApartFromPlaces } from "../../store/workspacePlaces";
import { useSettingsStore } from "../../store/useSettingsStore";
import { useViewStore } from "../../store/useViewStore";
import { useCliToolsStore } from "../../store/useCliToolsStore";
import { useTerminalAgentStore, rollupAgentStatus, type TerminalAgentStatus } from "../../store/useTerminalAgentStore";
import { CLI_CATALOG, type CliToolDefinition } from "../../lib/cliTools";
import { identifyTerminalAgent } from "../../lib/terminalAgent";
import { detectPaneDropZone, directionalPane, layoutBounds, type PaneDropPosition, type SplitBounds } from "../../lib/terminalLayout";
import { sanitizeWorkspaceIconId } from "../../lib/customWorkspaceIcons";
import { t, useLanguage } from "../../lib/i18n";
import { SpinRing } from "../ui/SpinRing";
import { EditNameIconPopover, TabContextMenu, TabMenuItem, renderWorkspaceIcon } from "../layout/workspaceIcons";
import { formatCombo, getCombo, isShortcutCapturing, scopedShortcut, SHORTCUT_DEFS, type ShortcutId, type ShortcutOverrides } from "../../lib/shortcuts";
import { getGitRepoOverview, gitWorktreeAdd, gitWorktreeRemove, isTauriEnvironment, killPtySession, listWslDistros, writePtyData, ptyBackgroundStatus, type BackgroundStatus, type GitWorktreeItem } from "../../lib/tauriBridge";
import { TurnChip, openTurnReview } from "./TerminalTurns";
import { agentsNeedingAttention, revealNextAgentNeedingAttention } from "../../lib/terminalFocus";
import { launchTerminalAgent } from "../../lib/terminalLaunch";
import { pushAppToast } from "../../lib/toast";
import "./terminalView.css";
import { TerminalSidebar } from "./TerminalSidebar";
import { TerminalSidebarDock, TerminalSidebarReveal } from "./TerminalSidebarDock";
import { AgentCenter } from "./extras/AgentCenter";
import { TerminalPilotLayer, openSpaceEnv } from "./pilot/TerminalPilotLayer";
import { PortChips } from "./pilot/PortChips";
import { ProjectTools } from "./extras/ProjectTools";
import { RecordingsDialog, WatchersDialog } from "./extras/TerminalToolsDialogs";
import { extrasFor, runAgentQueues } from "../../lib/terminalExtras/controller";
import { saveRecording } from "../../lib/terminalExtras/recordings";
import { useTerminalExtrasStore, useTerminalPrefsStore } from "../../store/useTerminalExtrasStore";
import "./extras/projectTools.css";
import { TerminalNavigationReveal, TerminalNavigator } from "./TerminalNavigator";
import { TerminalVoiceButton } from "../voice/TerminalVoiceButton";
import { terminalBreadcrumbs } from "../../lib/terminalBreadcrumbs";
import { workspaceKind } from "../../lib/workspaceKinds";
import { IS_LINUX } from "../../lib/platform";
import { AGENT_MOODS, CliAgentIcon, hasCliAgentMark } from "../ui/CliToolIcon";
import { AgentChatPane } from "./agentChat/AgentChatPane";
import { AppErrorBoundary } from "../layout/AppErrorBoundary";
import { waitForAgent } from "../../lib/agentPilot/waitForAgent";
import { useAgentChatStore } from "../../store/useAgentChatStore";
import { sshShell, useSshStore, type SshConnection } from "../../store/useSshStore";
import { SshManager } from "../layout/SshManager";
import { buildTerminalResumeCommand, normalizeIdeAgentId, supportsIdeChat } from "../../lib/agentChatCatalog";
import { PaneContextMenu } from "./PaneContextMenu";
import { TerminalLaunchpad } from "./TerminalLaunchpad";

/** Linux/Omarchy: the Windows profiles make no sense there; "powershell" opens the user's own shell ($SHELL) */
const LINUX_PROFILES = [{ shell: "powershell", label: "Mi shell ($SHELL)" }, { shell: "/usr/bin/bash", label: "Bash" }];

const AGENT_SHORT_NAMES: Record<string, string> = {
  claude: "Claude", codex: "Codex", gemini: "Gemini", opencode: "OpenCode", pi: "Pi",
  antigravity: "Antigravity", mistral: "Mistral", aider: "Aider", qwen: "Qwen",
  copilot: "Copilot", continue: "Continue", cline: "Cline", kilo: "Kilo", amp: "Amp",
  crush: "Crush", openclaw: "OpenClaw", openhands: "OpenHands", kimi: "Kimi",
  hermes: "Hermes", nanobot: "Nanobot", interpreter: "Interpreter", goose: "Goose",
  cursor: "Cursor", kiro: "Kiro", "deepseek-harness": "DeepSeek", ollama: "Ollama",
};
const agentTabName = (tool: { id: string; name: string }) =>
  AGENT_SHORT_NAMES[tool.id] ?? tool.name.replace(/\s+(?:Code|CLI|Agent|Harness)$/i, "").trim();

/** An agent's mark on its tab, pane and menu entry (animates by status on live tabs and panes). */
const AgentSvgMark: React.FC<{ id?: string; icon: string; status?: TerminalAgentStatus; className?: string }> = ({ id, icon, status, className = "w-[13px] h-[13px]" }) => (
  <CliAgentIcon id={id ?? ""} icon={icon} mood={status ? AGENT_MOODS[status] : undefined} className={className} />
);

function TabStatusIndicator({ status }: { status?: TerminalAgentStatus }) {
  if (!status || status === "idle") return null;
  if (status === "working") {
    return (
      <SpinRing size={11} className="terminal-tab-spinner" label={t("Trabajando")} />
    );
  }
  return (
    <span
      className={`terminal-tab-dot is-${status}`}
      title={t(status === "blocked" ? "Te necesita" : "Terminó")}
      aria-label={t(status === "blocked" ? "Te necesita" : "Terminó")}
    />
  );
}

const shellName = (shell?: string) => shell?.startsWith("wsl:") ? `WSL · ${shell.slice(4)}` : shell === "cmd" ? "CMD" : shell === "git-bash" ? "Git Bash" : shell === "wsl" ? "WSL" : shell?.startsWith("ssh:") ? "SSH" : "PowerShell";
const focusTerminal = (id: string) => requestAnimationFrame(() => {
  const host = document.querySelector<HTMLElement>(`[data-terminal-pane="${CSS.escape(id)}"]`);
  host?.querySelector<HTMLElement>(".ac-textarea, .xterm-helper-textarea")?.focus({ preventScroll: true });
});
/** Whether a pane of the terminal view still exists: a browser pane closes its native page only once it is gone */
const paneExists = (id: string) => useTerminalViewStore.getState().stations.some((station) => paneIds(station.layout).includes(id));
/** Browser and notepad panes hold no shell: closing them needs no confirmation */
const isPassivePane = (id: string) => useTerminalViewStore.getState().stations.some((station) =>
  layoutBounds(station.layout).panes.some(({ pane }) => pane.node.id === id && (pane.node.type === "browser" || pane.node.type === "notes")));

/** The dev servers running on this machine, in the "new tab" menu: one click opens them in a browser tab */
function LocalServerItems({ disabled, onOpen }: { disabled: boolean; onOpen: (url: string) => void }) {
  const ownPort = /^(localhost|127\.0\.0\.1)$/.test(window.location.hostname) ? window.location.port : "";
  const servers = useWebServers().filter((server) => String(server.port) !== ownPort);
  return <>{servers.slice(0, 8).map((server) => {
    const url = `http://localhost:${server.port}`;
    return <button type="button" key={server.port} role="menuitem" className="terminal-menu-subitem" disabled={disabled} title={url} onClick={() => onOpen(url)}>
      <Server size={13} /><span>{(server.title || server.name.replace(/\.exe$/i, "")).slice(0, 28)}</span><code className="terminal-menu-cmd">:{server.port}</code>
    </button>;
  })}</>;
}

const shortcutTitle = (label: string, id: ShortcutId, overrides: ShortcutOverrides) => {
  const combo = formatCombo(getCombo(id, overrides));
  return combo ? `${t(label)} (${combo})` : t(label);
};

function Divider({ bounds, stationId, host }: { bounds: SplitBounds; stationId: string; host: React.RefObject<HTMLDivElement | null> }) {
  const resize = useTerminalViewStore((s) => s.resize);
  const { split, x, y, width, height } = bounds;
  const horizontal = split.direction === "horizontal";
  const position = horizontal ? x + width * split.ratio : y + height * split.ratio;
  return <div className={`terminal-divider ${horizontal ? "is-horizontal" : "is-vertical"}`} role="separator" tabIndex={0}
    aria-label={t("Redimensionar paneles")} aria-orientation={horizontal ? "vertical" : "horizontal"} aria-valuenow={Math.round(split.ratio * 100)} aria-valuemin={12} aria-valuemax={88}
    style={horizontal ? { left: `${position * 100}%`, top: `${y * 100}%`, height: `${height * 100}%` } : { top: `${position * 100}%`, left: `${x * 100}%`, width: `${width * 100}%` }}
    onDoubleClick={() => resize(stationId, split.id, .5)}
    onKeyDown={(event) => {
      const negative = horizontal ? "ArrowLeft" : "ArrowUp", positive = horizontal ? "ArrowRight" : "ArrowDown";
      if (event.key !== negative && event.key !== positive && event.key !== "Home") return;
      event.preventDefault(); event.stopPropagation();
      resize(stationId, split.id, event.key === "Home" ? .5 : split.ratio + (event.key === positive ? .025 : -.025));
    }}
    onPointerDown={(event) => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); }}
    onPointerMove={(event) => {
      if (!event.currentTarget.hasPointerCapture(event.pointerId) || !host.current) return;
      const rect = host.current.getBoundingClientRect();
      const size = horizontal ? rect.width * width : rect.height * height;
      if (size <= 0) return;
      const start = horizontal ? rect.left + rect.width * x : rect.top + rect.height * y;
      resize(stationId, split.id, ((horizontal ? event.clientX : event.clientY) - start) / size);
    }}
    onPointerUp={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); }} />;
}

function resolveAgentTool(
  node: { id: string; config: { initCommand?: string; ideAgentId?: string } } | undefined,
  tools: CliToolDefinition[],
  sessionId?: string
): CliToolDefinition | undefined {
  const initProgram = node?.config.initCommand ? identifyTerminalAgent(node.config.initCommand) : undefined;
  const initBin = node?.config.initCommand?.trim().split(/\s+/)[0]?.split(/[\\/]/).pop()?.replace(/\.(?:exe|cmd|bat|ps1)$/i, "").toLowerCase();
  const cmd = node?.config.ideAgentId || sessionId || initProgram?.id || initBin;
  return cmd ? tools.find((tool) => tool.command.toLowerCase() === cmd || tool.id.toLowerCase() === cmd) : undefined;
}

/** The panes of one tab. Kept from redrawing with the rest of the view: every open tab stays mounted, and the bars
 *  around them change all the time while agents work. */
const StationPanels = React.memo(function StationPanels({ station, root, active, agents, onClose }: { station: Workstation; root: string; active: boolean; agents: CliToolDefinition[]; onClose: (id: string) => void }) {
  useLanguage((s) => s.lang);
  const overrides = useSettingsStore((s) => s.shortcutOverrides);
  const customCliTools = useSettingsStore((s) => s.customCliTools);
  const agentSessions = useTerminalAgentStore((s) => s.sessions);
  const allTools = [...CLI_CATALOG, ...customCliTools];
  const host = useRef<HTMLDivElement>(null);
  // Solo las acciones (referencias estables): el panel reacciona a su station por props, no al
  // store entero — así enfocar o escribir en un panel no re-renderiza los demás paneles/estaciones.
  const state = useTerminalViewStore(
    useShallow((s) => ({
      focus: s.focus,
      split: s.split,
      maximize: s.maximize,
      swapPanes: s.swapPanes,
      movePane: s.movePane,
      updateConfig: s.updateConfig,
      updateTitle: s.updateTitle,
      renamePane: s.renamePane,
    }))
  );
  const { panes, splits } = layoutBounds(station.layout);
  const [paneMenu, setPaneMenu] = useState<{ id: string; x: number; y: number; rect: DOMRect } | null>(null);
  const [renamingPane, setRenamingPane] = useState<{ id: string; rect: DOMRect } | null>(null);
  const [draggedPaneId, setDraggedPaneId] = useState<string | null>(null);
  const [dragDropTarget, setDragDropTarget] = useState<{ paneId: string; position: PaneDropPosition } | null>(null);
  const isDraggingPaneRef = useRef(false);

  const handlePaneMouseDown = (e: React.MouseEvent<HTMLElement>, paneId: string) => {
    if (e.button !== 0 || panes.length <= 1 || station.maximizedPaneId) return;
    const target = e.target as HTMLElement;
    if (target.closest(".terminal-pane-actions, .terminal-turn-chip")) return;

    const startX = e.clientX;
    const startY = e.clientY;
    let moved = false;
    let currentTarget: { paneId: string; position: PaneDropPosition } | null = null;

    const onMouseMove = (moveEvent: MouseEvent) => {
      if (!moved && (Math.abs(moveEvent.clientX - startX) > 6 || Math.abs(moveEvent.clientY - startY) > 6)) {
        moved = true;
        isDraggingPaneRef.current = true;
        setDraggedPaneId(paneId);
      }
      if (!moved) return;

      const paneElements = Array.from(host.current?.querySelectorAll<HTMLElement>("[data-terminal-pane]") ?? []);
      let nextTarget: { paneId: string; position: PaneDropPosition } | null = null;
      for (const el of paneElements) {
        const id = el.getAttribute("data-terminal-pane");
        if (!id || id === paneId) continue;
        const rect = el.getBoundingClientRect();
        if (
          rect.width > 0 &&
          rect.height > 0 &&
          moveEvent.clientX >= rect.left &&
          moveEvent.clientX <= rect.right &&
          moveEvent.clientY >= rect.top &&
          moveEvent.clientY <= rect.bottom
        ) {
          const rx = (moveEvent.clientX - rect.left) / rect.width;
          const ry = (moveEvent.clientY - rect.top) / rect.height;
          nextTarget = { paneId: id, position: detectPaneDropZone(rx, ry) };
          break;
        }
      }
      currentTarget = nextTarget;
      setDragDropTarget(nextTarget);
    };

    const onMouseUp = () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
      if (moved && currentTarget && currentTarget.paneId !== paneId) {
        state.movePane(station.id, paneId, currentTarget.paneId, currentTarget.position);
        focusTerminal(paneId);
      }
      if (moved) {
        setTimeout(() => {
          isDraggingPaneRef.current = false;
          setDraggedPaneId(null);
          setDragDropTarget(null);
        }, 50);
      } else {
        isDraggingPaneRef.current = false;
        setDraggedPaneId(null);
        setDragDropTarget(null);
      }
    };

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
  };

  const openPaneMenu = (paneId: string, event: React.MouseEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
    state.focus(station.id, paneId);
    const rect = event.currentTarget.getBoundingClientRect();
    setPaneMenu({
      id: paneId,
      x: Math.min(event.clientX, window.innerWidth - 240),
      y: Math.min(event.clientY, window.innerHeight - 200),
      rect,
    });
  };
  const paneLabel = (node: { id: string; title: string; config: { shell?: string; initCommand?: string; terminalCustomTitle?: boolean } }) => {
    if (node.config.terminalCustomTitle && node.title !== "Terminal") return node.title;
    const tool = resolveAgentTool(node, allTools, agentSessions[node.id]?.id);
    if (tool) return agentTabName(tool);
    return node.title !== "Terminal" && !/(?:^|[\\/])(?:powershell|pwsh|cmd|bash|wsl|conhost)(?:\.exe)?\s*$/i.test(node.title.trim()) ? node.title : shellName(node.config.shell);
  };
  useEffect(() => { if (active) focusTerminal(station.activePaneId); }, [active, station.activePaneId, station.maximizedPaneId]);
  return <div ref={host} className={`terminal-station${draggedPaneId ? " is-dragging-panes" : ""}`} hidden={!active} role="tabpanel" id={`tabpanel-${station.id}`} aria-labelledby={`tab-${station.id}`}>
    {panes.map(({ pane, x, y, width, height }, index) => {
      const node = pane.node, focused = node.id === station.activePaneId, maximized = node.id === station.maximizedPaneId;
      const paneAgent = resolveAgentTool(node, allTools, agentSessions[node.id]?.id);
      const isDragging = node.id === draggedPaneId;
      const dropZone = dragDropTarget?.paneId === node.id ? dragDropTarget.position : null;
      const canDrag = panes.length > 1 && !maximized;
      const isAdminPane = Boolean(node.config.admin);
      return <section key={node.id} data-terminal-pane={node.id} className={`terminal-pane ${focused ? "is-focused" : ""} ${panes.length === 1 || maximized ? "is-single" : ""} ${isAdminPane ? "is-admin" : ""} ${isDragging ? "is-pane-dragging" : ""} ${dropZone ? "is-pane-drag-over" : ""}`}
        hidden={!!station.maximizedPaneId && !maximized}
        style={maximized ? { inset: 0 } : { left: `${x * 100}%`, top: `${y * 100}%`, width: `${width * 100}%`, height: `${height * 100}%` }}
        onPointerDownCapture={() => state.focus(station.id, node.id)} onFocusCapture={() => state.focus(station.id, node.id)}>
        {(() => {
          const browser = node.type === "browser";
          const notes = node.type === "notes";
          const agentChat = node.type === "agent-chat";
          const passive = browser || notes;
          const paneHeader = <div className={`terminal-pane-header ${canDrag ? "is-draggable" : ""}`} title={canDrag ? t("Arrastra para mover de lugar · Doble clic para maximizar") : undefined} onMouseDown={(e) => handlePaneMouseDown(e, node.id)} onDoubleClick={() => state.maximize(station.id, node.id)}>
          <div className="terminal-pane-label"><span className="terminal-pane-number">{String(index + 1).padStart(2, "0")}</span>{browser ? <Globe size={12} /> : notes ? <StickyNote size={12} /> : paneAgent?.icon ? <AgentSvgMark id={paneAgent.id} icon={paneAgent.icon} status={agentSessions[node.id]?.status ?? "idle"} className="w-3 h-3" /> : agentChat ? <MessageSquareCode size={12} /> : <Terminal size={12} />}{isAdminPane && <span className="terminal-admin-pill" title={t("Terminal de administrador")}><Shield size={10} /><span>{t("Admin")}</span></span>}{!passive && <TabStatusIndicator status={agentSessions[node.id]?.status} />}{!passive && !agentChat && <TurnChip paneIds={[node.id]} />}{!passive && !agentChat && <PortChips paneId={node.id} />}</div>
          {canDrag && (
            <button
              type="button"
              className="terminal-pane-drag-handle"
              aria-label={t("Mover terminal")}
              title=""
              onDoubleClick={(e) => e.stopPropagation()}
              onClick={(e) => e.stopPropagation()}
            >
              <GripHorizontal size={13} aria-hidden="true" />
            </button>
          )}
          <div className="terminal-pane-actions">
            <IconButton disabled={panes.length >= 16} title={shortcutTitle("Dividir a la derecha", "terminalSplitRight", overrides)} aria-label={t("Dividir a la derecha")} onClick={() => state.split(node.id, "horizontal")}><Columns2 size={13} /></IconButton>
            <IconButton disabled={panes.length >= 16} title={shortcutTitle("Dividir hacia abajo", "terminalSplitDown", overrides)} aria-label={t("Dividir hacia abajo")} onClick={() => state.split(node.id, "vertical")}><Rows2 size={13} /></IconButton>
            <IconButton title={shortcutTitle(maximized ? "Restaurar panel" : "Maximizar panel", "terminalMaximize", overrides)} aria-label={t(maximized ? "Restaurar panel" : "Maximizar panel")} onClick={() => state.maximize(station.id, node.id)}>{maximized ? <Minimize2 size={13} /> : <Maximize2 size={13} />}</IconButton>
            <IconButton title={shortcutTitle("Cerrar panel", "terminalClosePane", overrides)} aria-label={t("Cerrar panel")} onClick={() => onClose(node.id)}><X size={13} /></IconButton>
          </div>
        </div>;
          if (browser) {
            return <div className="terminal-browser-pane">
                <div className="terminal-controls" onContextMenu={(event) => openPaneMenu(node.id, event)}>{paneHeader}</div>
                <div className="terminal-browser-body">
                  <BrowserWidget node={node} onConfigChange={state.updateConfig} isAlive={paneExists} autoFocus={active && focused}
                    onOpenElsewhere={(url) => state.split(node.id, "horizontal", "browser", url)} />
                </div>
              </div>;
          }
          if (notes) {
            return <div className="terminal-notes-pane" onContextMenu={(event) => {
                if (!(event.target as HTMLElement).closest("input, textarea, [contenteditable]")) openPaneMenu(node.id, event);
              }}>
                <div className="terminal-controls" onContextMenu={(event) => openPaneMenu(node.id, event)}>{paneHeader}</div>
                <div className="terminal-notes-body">
                  <NotesSnippetsWidget node={node} onConfigChange={state.updateConfig} />
                </div>
              </div>;
          }
          if (agentChat) {
            const onContextMenu = (event: React.MouseEvent<HTMLElement>) => openPaneMenu(node.id, event);
            return <AppErrorBoundary showPanel panel={{
              name: "ide", id: node.id, active: active && (!station.maximizedPaneId || maximized),
              header: <div className="terminal-controls" onContextMenu={onContextMenu}>{paneHeader}</div>,
            }}>
              <AgentChatPane
                node={node}
                workspaceRoot={station.root ?? root}
                active={active && focused}
                paneHeader={paneHeader}
                onContextMenu={onContextMenu}
                onContinueInTerminal={(command, targetAgentId, targetCwd, typeAfter) => {
                  const tool = allTools.find((item) => item.id === targetAgentId || item.command === targetAgentId);
                  const paneId = `ide-term-${targetAgentId}-${Date.now().toString(36)}`;
                  void launchTerminalAgent({
                    workspaceId: station.workspaceId,
                    agentId: targetAgentId,
                    command,
                    cwd: targetCwd,
                    name: tool ? agentTabName(tool) : targetAgentId,
                    mode: "terminal",
                    paneId,
                  }).then(async () => {
                    if (!typeAfter) return;
                    // a terminal-only command typed in the IDE chat: type it once the agent has drawn its screen
                    if (!(await waitForAgent(paneId, command, targetAgentId, 60_000))) {
                      pushAppToast({ title: t("No pude escribir el comando"), body: t("Escríbelo tú en la terminal: {cmd}", { cmd: typeAfter }), tone: "info" });
                      return;
                    }
                    await writePtyData(paneId, typeAfter);
                    await new Promise((resolve) => setTimeout(resolve, 250));
                    await writePtyData(paneId, "\r");
                  });
                }}
              />
            </AppErrorBoundary>;
          }
          return <TerminalWidget node={node} workspaceRoot={station.root ?? root} onConfigChange={state.updateConfig} onTitleChange={state.updateTitle} presentation="terminal" inputActive={active && focused} onContextMenu={(event) => openPaneMenu(node.id, event)} paneHeader={paneHeader} />;
        })()}
        {dropZone && (node.type === "browser"
          // The native page is drawn over the app: only layers marked data-native-overlay get a hole cut for them. The
          // guide is drawn as four thin dashed edges, so only those strips are cut and the page stays visible inside.
          // Keyed by zone: moving to another half mounts it again, which makes the page re-cut its holes at once.
          ? <div key={dropZone} className={`terminal-drop-preview is-${dropZone} is-over-native`} aria-hidden="true">
              {(["top", "right", "bottom", "left"] as const).map((edge) => <i key={edge} className={`terminal-drop-edge is-${edge}`} data-native-overlay="" />)}
            </div>
          : <div className={`terminal-drop-preview is-${dropZone}`} aria-hidden="true" />)}
      </section>;
    })}
    {!station.maximizedPaneId && splits.map((bounds) => <Divider key={bounds.split.id} bounds={bounds} stationId={station.id} host={host} />)}
    {paneMenu && (() => {
      const menuPane = panes.find(({ pane }) => pane.node.id === paneMenu.id)?.pane.node;
      if (!menuPane) return null;
      const menuAgent = resolveAgentTool(menuPane, allTools, agentSessions[menuPane.id]?.id);
      const menuIndex = panes.findIndex(({ pane }) => pane.node.id === menuPane.id);
      const paneCwd = menuPane.config.cwd || station.root || root;
      const kind = menuPane.type === "browser" || menuPane.type === "notes" || menuPane.type === "agent-chat" ? menuPane.type : "terminal";
      return <PaneContextMenu
        x={paneMenu.x}
        y={paneMenu.y}
        onClose={() => setPaneMenu(null)}
        kind={kind}
        title={`${String(menuIndex + 1).padStart(2, "0")} · ${paneLabel(menuPane)}`}
        icon={kind === "browser" ? <Globe size={13} /> : kind === "notes" ? <StickyNote size={13} /> : menuAgent?.icon ? <AgentSvgMark id={menuAgent.id} icon={menuAgent.icon} className="w-3.5 h-3.5" /> : kind === "agent-chat" ? <MessageSquareCode size={13} /> : <Terminal size={13} />}
        full={panes.length >= 16}
        zoomed={station.maximizedPaneId === menuPane.id}
        others={panes.filter(({ pane }) => pane.node.id !== menuPane.id).map(({ pane }) => ({ id: pane.node.id, label: paneLabel(pane.node) }))}
        agents={agents}
        agentName={agentTabName}
        canOpenIde={kind === "terminal" && !!menuAgent && supportsIdeChat(menuAgent.id)}
        sendRightClicks={Boolean(menuPane.config.sendRightClicksToPane)}
        onNewPane={(paneKind, direction) => state.split(menuPane.id, direction, paneKind)}
        onAgent={(tool, mode) => mode === "ide"
          ? state.split(menuPane.id, "horizontal", "agent-chat", undefined, { cwd: paneCwd, ideAgentId: normalizeIdeAgentId(tool.id), lastAgent: normalizeIdeAgentId(tool.id) })
          : state.split(menuPane.id, "horizontal", "terminal", undefined, { cwd: paneCwd, shell: useSettingsStore.getState().terminalDefaultShell, admin: undefined, initCommand: tool.command, lastAgent: tool.id })}
        onOpenIde={() => {
          if (!menuAgent) return;
          void launchTerminalAgent({ workspaceId: station.workspaceId, agentId: menuAgent.id, command: menuAgent.command, cwd: paneCwd, name: agentTabName(menuAgent), mode: "ide" });
        }}
        onContinueInTerminal={() => {
          const sess = useAgentChatStore.getState().sessions[menuPane.id];
          const aid = sess?.agentId || menuPane.config.ideAgentId || "claude";
          const eff = sess?.options.find((o) => o.category === "thought_level")?.currentValue;
          const cmd = buildTerminalResumeCommand(aid, sess?.sessionId, sess?.currentModel, eff);
          const tool = allTools.find((item) => item.id === aid || item.command === aid);
          void launchTerminalAgent({ workspaceId: station.workspaceId, agentId: aid, command: cmd, cwd: paneCwd, name: tool ? agentTabName(tool) : aid, mode: "terminal" });
        }}
        onReviewChanges={() => openTurnReview(menuPane.id)}
        onRename={() => {
          const rect = document.querySelector(`[data-terminal-pane="${CSS.escape(menuPane.id)}"] .terminal-pane-header`)?.getBoundingClientRect() ?? paneMenu.rect;
          setRenamingPane({ id: menuPane.id, rect });
        }}
        onZoom={() => state.maximize(station.id, menuPane.id)}
        onSwap={(otherId) => state.swapPanes(station.id, menuPane.id, otherId)}
        onToggleRightClicks={() => state.updateConfig(menuPane.id, { sendRightClicksToPane: !menuPane.config.sendRightClicksToPane })}
        onClosePane={() => onClose(menuPane.id)}
      />;
    })()}
    {renamingPane && (() => {
      const pane = panes.find(({ pane }) => pane.node.id === renamingPane.id)?.pane.node;
      return pane ? <EditNameIconPopover anchor={renamingPane.rect} label={t("Nombre de la terminal")} placeholder={t("Nombre de la terminal")} name={paneLabel(pane)}
        onSave={(name) => state.renamePane(pane.id, name)} onClose={() => { setRenamingPane(null); focusTerminal(pane.id); }} /> : null;
    })()}
  </div>;
});

type CloseTarget = { kind: "pane" | "tab"; id: string; ids: string[]; label: string };
export function TerminalView() {
  const state = useTerminalViewStore();
  const appView = useViewStore((s) => s.view);
  const workspaces = useWorkspacesApartFromPlaces();
  const workspaceId = useWorkspaceStore((s) => s.activeWorkspaceId);
  const detachedWorkspaceIds = useWorkspaceStore((s) => s.detachedWorkspaceIds);
  const detachedId = new URLSearchParams(window.location.search).get("workspace");
  // Espacios workspaces never own terminal tabs
  const workspace = workspaces.find((space) => space.id === workspaceId && workspaceKind(space) === "terminal");
  const root = workspace?.rootPath ?? "";
  const spaceStations = state.stations.filter((station) => station.workspaceId === workspaceId);
  // parked tabs keep running but leave the tab bar until one of their agents needs the user
  const stations = spaceStations.filter((station) => !station.parked);
  const parkedStations = spaceStations.filter((station) => station.parked);
  const renderedStations = state.stations.filter((station) => station.workspaceId && (detachedId ? station.workspaceId === detachedId : !detachedWorkspaceIds.includes(station.workspaceId)));
  const defaultShell = useSettingsStore((s) => s.terminalDefaultShell);
  const wallpaperUrl = useSettingsStore((s) => s.wallpaperUrl);
  const terminalOpacity = useSettingsStore((s) => s.terminalOpacity);
  const overrides = useSettingsStore((s) => s.shortcutOverrides);
  const openSettings = useSettingsStore((s) => s.openSettings);
  const customCliTools = useSettingsStore((s) => s.customCliTools);
  const showSystemWidget = useSettingsStore((s) => s.showCpuWidget || s.showRamWidget || s.showGpuWidget);
  const showAiUsageWidget = useSettingsStore((s) => s.showAiUsageWidget);
  const cliStatuses = useCliToolsStore((s) => s.statuses);
  const cliDetecting = useCliToolsStore((s) => s.detecting);
  const agentSessions = useTerminalAgentStore((s) => s.sessions);
  const sshConnections = useSshStore((s) => s.connections);
  const [sshManager, setSshManager] = useState<{ anchor: DOMRect; adding: boolean } | null>(null);
  const [profilesOpen, setProfilesOpen] = useState(false), [shellsExpanded, setShellsExpanded] = useState(false), [terminalLaunchOpen, setTerminalLaunchOpen] = useState(false), [launchAsAdmin, setLaunchAsAdmin] = useState(false), [distros, setDistros] = useState<string[]>([]);
  const [creatingSpace, setCreatingSpace] = useState(false), [spaceName, setSpaceName] = useState(""), [spacePath, setSpacePath] = useState("");
  const [creatingWorktree, setCreatingWorktree] = useState(false), [wtBranch, setWtBranch] = useState(""), [wtAsSpace, setWtAsSpace] = useState(false), [wtBusy, setWtBusy] = useState(false), [wtError, setWtError] = useState("");
  const [openingWorktree, setOpeningWorktree] = useState(false), [worktreeList, setWorktreeList] = useState<GitWorktreeItem[]>([]), [wtCustomPath, setWtCustomPath] = useState(""), [wtLoading, setWtLoading] = useState(false);
  const [pickingFolder, setPickingFolder] = useState<"space" | "worktree" | null>(null);
  const [tabMenu, setTabMenu] = useState<{ id: string; x: number; y: number; rect: DOMRect } | null>(null);
  const [editingTab, setEditingTab] = useState<{ id: string; rect: DOMRect } | null>(null);
  const renameId = editingTab?.id ?? null;
  const [closing, setClosing] = useState<CloseTarget | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [skipCloseConfirm, setSkipCloseConfirm] = useState(false);
  const [status, setStatus] = useState<BackgroundStatus | null>(null), [helpOpen, setHelpOpen] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [draggedTab, setDraggedTab] = useState<string | null>(null);
  const isDraggingTabRef = useRef(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  // the agents' control center, project tasks/recipes/layouts, watchers and recordings
  const [agentCenterOpen, setAgentCenterOpen] = useState(false);
  const [projectOpen, setProjectOpen] = useState(false);
  const [watchersFor, setWatchersFor] = useState<{ paneId: string; name: string } | null>(null);
  const [recordingsOpen, setRecordingsOpen] = useState<{ path?: string } | null>(null);
  const broadcast = useTerminalExtrasStore((s) => s.broadcast);
  const extrasPanes = useTerminalExtrasStore((s) => s.panes);
  const recordingPanes = Object.keys(extrasPanes).filter((id) => extrasPanes[id].recording);
  const sensitive = useTerminalPrefsStore((s) => s.sensitive);
  useEffect(() => runAgentQueues(), []);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [review, setReview] = useState<{ stationId: string; turnId?: string; nonce: number } | null>(null);
  const [openRequest, setOpenRequest] = useState<{ stationId: string; path: string; line?: number; column?: number; nonce: number } | null>(null);
  const [parkedMenu, setParkedMenu] = useState<{ x: number; y: number } | null>(null);
  const [worktreePerAgent, setWorktreePerAgent] = useState(() => { try { return localStorage.getItem("maquina_terminal_agent_worktree_v1") === "true"; } catch { return false; } });
  /** Agent whose Modo IDE / Modo Terminal choice is unfolded in the «+» menu */
  const [agentModeFor, setAgentModeFor] = useState<string | null>(null);
  useEffect(() => { if (!profilesOpen) setAgentModeFor(null); }, [profilesOpen]);
  const [removeWorktree, setRemoveWorktree] = useState(false);
  const actionsRef = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null), profileMenuRef = useRef<HTMLDivElement>(null), view = useRef<HTMLDivElement>(null), tabList = useRef<HTMLDivElement>(null);
  const [profileMenuShift, setProfileMenuShift] = useState(0);
  const current = activeTerminal(state, workspaceId);

  const handleTabMouseDown = (
    e: React.MouseEvent<HTMLElement>,
    stationId: string,
    initialIdx: number
  ) => {
    if (e.button !== 0 || renameId) return;
    const target = e.target as HTMLElement;
    if (target.closest(".terminal-tab-close")) return;

    const startX = e.clientX;
    const startY = e.clientY;
    let currentIdx = initialIdx;
    let moved = false;

    const onMouseMove = (moveEvent: MouseEvent) => {
      if (!moved && (Math.abs(moveEvent.clientX - startX) > 4 || Math.abs(moveEvent.clientY - startY) > 4)) {
        moved = true;
        isDraggingTabRef.current = true;
        setDraggedTab(stationId);
      }
      if (!moved) return;

      const tabElements = Array.from(
        tabList.current?.querySelectorAll<HTMLElement>("[data-terminal-tab-index]") ?? []
      );
      for (let i = 0; i < tabElements.length; i++) {
        if (i === currentIdx) continue;
        const rect = tabElements[i].getBoundingClientRect();
        const midX = rect.left + rect.width / 2;

        if ((i < currentIdx && moveEvent.clientX < midX) || (i > currentIdx && moveEvent.clientX > midX)) {
          const currentTabs = useTerminalViewStore.getState().stations.filter((s) => s.workspaceId === workspaceId && !s.parked);
          const source = currentTabs[currentIdx];
          const targetStation = currentTabs[i];
          if (source && targetStation) {
            useTerminalViewStore.getState().reorder(source.id, targetStation.id);
            currentIdx = i;
          }
          break;
        }
      }
    };

    const onMouseUp = () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
      if (moved) {
        setTimeout(() => {
          isDraggingTabRef.current = false;
          setDraggedTab(null);
        }, 30);
      } else {
        isDraggingTabRef.current = false;
      }
    };

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
  };
  const currentPane = current ? layoutBounds(current.layout).panes.find((p) => p.pane.node.id === current.activePaneId)?.pane : undefined;
  const cwd = currentPane?.node.config.cwd || root;
  const pathParts = terminalBreadcrumbs(cwd);
  const allAgentTools = [...CLI_CATALOG.filter((tool) => tool.id !== "gh" && tool.id !== "lmstudio"), ...customCliTools];
  const detectedAgents = allAgentTools.filter((tool) => cliStatuses[tool.id]?.installed);
  const offeredAgents = detectedAgents.length > 0 || isTauriEnvironment()
    ? detectedAgents
    : allAgentTools.filter((tool) => ["claude", "codex", "pi", "opencode", "gemini"].includes(tool.id));
  // the same list while it holds the same agents
  const lastAgents = useRef(offeredAgents);
  if (lastAgents.current.length !== offeredAgents.length || lastAgents.current.some((tool, i) => tool !== offeredAgents[i])) lastAgents.current = offeredAgents;
  const installedAgents = lastAgents.current;
  const stopRecording = async (paneId: string) => {
    const recording = extrasFor(paneId)?.stopRecording();
    if (!recording) return;
    try {
      const path = await saveRecording(recording);
      pushAppToast({ title: t("Grabación guardada"), body: path, tone: "done" });
      setRecordingsOpen({ path });
    } catch (err) {
      pushAppToast({ title: t("No se pudo guardar la grabación"), body: String(err).replace(/^Error:\s*/, ""), tone: "error" });
    }
  };
  const terminalAction = (action: "search" | "tools" | "cwd", anchor?: DOMRect, path?: string) => {
    if (current) window.dispatchEvent(new CustomEvent("maquina-terminal-action", { detail: { id: current.activePaneId, action, anchor, path } }));
    setActionsOpen(false);
  };
  useEffect(() => {
    if (Object.keys(useCliToolsStore.getState().statuses).length === 0 && !useCliToolsStore.getState().detecting) {
      void useCliToolsStore.getState().detect();
    }
  }, []);
  useEffect(() => {
    if (profilesOpen && Object.keys(cliStatuses).length === 0 && !cliDetecting) {
      void useCliToolsStore.getState().detect();
    }
    // Only probe when the menu opens, avoiding a retry loop if detection returns empty or fails.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profilesOpen]);
  useEffect(() => {
    const sync = (event: StorageEvent) => { if (event.key === "maquina_terminal_workstations_v1") void useTerminalViewStore.persist.rehydrate(); };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);
  useEffect(() => {
    if (!actionsOpen) return;
    const close = (event: PointerEvent) => { if (!actionsRef.current?.contains(event.target as Node)) setActionsOpen(false); };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [actionsOpen]);
  useEffect(() => {
    let alive = true;
    void listWslDistros().then((list) => { if (alive) setDistros(list); }).catch(() => {});
    const refresh = () => { void ptyBackgroundStatus().then((value) => { if (alive) setStatus(value); }).catch(() => {}); };
    refresh(); const timer = setInterval(refresh, 10000);
    return () => { alive = false; clearInterval(timer); };
  }, []);
  useEffect(() => {
    if (!profilesOpen) return;
    const dismiss = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (!menu.current?.contains(target) && !target?.closest?.(".terminal-platform")) setProfilesOpen(false);
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [profilesOpen]);
  useEffect(() => {
    if (!profilesOpen) {
      setTerminalLaunchOpen(false);
      setShellsExpanded(false);
      setLaunchAsAdmin(false);
    }
  }, [profilesOpen]);
  useLayoutEffect(() => {
    if (!profilesOpen || !menu.current || !profileMenuRef.current) { setProfileMenuShift(0); return; }
    const clamp = () => {
      if (!menu.current || !profileMenuRef.current) return;
      const anchor = menu.current.getBoundingClientRect();
      const width = profileMenuRef.current.offsetWidth || 282;
      const overflowRight = anchor.left + width - (window.innerWidth - 10);
      const minShift = -(anchor.left - 8);
      setProfileMenuShift(overflowRight > 0 ? Math.max(minShift, -overflowRight) : 0);
    };
    clamp();
    window.addEventListener("resize", clamp);
    return () => window.removeEventListener("resize", clamp);
  }, [profilesOpen, stations.length]);
  useEffect(() => {
    if (workspace && !detachedId) state.claimLegacy(workspace.id);
    setProfilesOpen(false); setActionsOpen(false); setEditingTab(null); setTabMenu(null); setDraggedTab(null);
  }, [workspaceId, state.claimLegacy]);
  useEffect(() => { document.getElementById(`tab-${current?.id}`)?.scrollIntoView({ block: "nearest", inline: "nearest" }); }, [current?.id]);
  // a pane's turn chip (or its menu) opens the Changes panel of the right sidebar on that pane's tab
  useEffect(() => {
    const onReview = (event: Event) => {
      const { paneId, turnId } = (event as CustomEvent<{ paneId: string; turnId?: string }>).detail ?? {};
      const target = useTerminalViewStore.getState().stations.find((station) => paneIds(station.layout).includes(paneId));
      if (!target) return;
      useTerminalViewStore.getState().select(target.id);
      setSidebarOpen(true);
      setReview({ stationId: target.id, turnId, nonce: Date.now() });
    };
    window.addEventListener("maquina-terminal-review", onReview);
    return () => window.removeEventListener("maquina-terminal-review", onReview);
  }, []);
  // a Ctrl+click on a file path in a terminal (or any other request) opens it in that tab's project panel
  useEffect(() => {
    const onOpen = (event: Event) => {
      const { path, line, column, paneId } = (event as CustomEvent<{ path: string; line?: number; column?: number; paneId?: string }>).detail ?? {};
      if (!path) return;
      const stations = useTerminalViewStore.getState().stations;
      const target = (paneId && stations.find((station) => paneIds(station.layout).includes(paneId))) || stations.find((station) => station.id === useTerminalViewStore.getState().activeByWorkspace[useWorkspaceStore.getState().activeWorkspaceId]) || stations[0];
      if (!target) return;
      useTerminalViewStore.getState().select(target.id);
      setSidebarOpen(true);
      setOpenRequest({ stationId: target.id, path, line, column, nonce: Date.now() });
    };
    window.addEventListener("maquina-workbench-open", onOpen);
    return () => window.removeEventListener("maquina-workbench-open", onOpen);
  }, []);
  // a link clicked in a terminal opens in a new browser tab of that terminal's space, next to it
  useEffect(() => {
    const onOpenUrl = (event: Event) => {
      const { url, paneId } = (event as CustomEvent<{ url?: string; paneId?: string }>).detail ?? {};
      if (!url) return;
      const stations = useTerminalViewStore.getState().stations;
      const owner = paneId ? stations.find((station) => paneIds(station.layout).includes(paneId)) : undefined;
      const workspaceId = owner?.workspaceId || useWorkspaceStore.getState().activeWorkspaceId;
      if (!workspaceId) return;
      event.preventDefault();
      useTerminalViewStore.getState().add(workspaceId, { ...(owner?.root ? { cwd: owner.root } : {}), url }, { kind: "browser" });
    };
    window.addEventListener("maquina-terminal-open-url", onOpenUrl);
    return () => window.removeEventListener("maquina-terminal-open-url", onOpenUrl);
  }, []);
  // a parked tab comes back as soon as one of its agents finishes or asks for something
  useEffect(() => {
    for (const station of state.stations) {
      if (!station.parked) continue;
      const status = rollupAgentStatus(paneIds(station.layout), agentSessions);
      if (status === "blocked" || status === "done") state.unpark(station.id);
    }
  }, [agentSessions, state.stations, state.unpark]);
  const parkTab = (station: Workstation) => {
    // what was already seen does not bring it straight back
    paneIds(station.layout).forEach((id) => useTerminalAgentStore.getState().markSeen(id));
    state.park(station.id);
  };
  useEffect(() => {
    for (const station of state.stations) for (const { pane } of layoutBounds(station.layout).panes) {
      const stationRoot = station.root || workspaces.find((space) => space.id === station.workspaceId)?.rootPath;
      if (!pane.node.config.cwd && stationRoot) state.updateConfig(pane.node.id, { cwd: stationRoot });
    }
  }, [workspaces, state.stations, state.updateConfig]);
  const add = (shell: string = defaultShell, admin = false) => {
    if (workspace) state.add(workspaceId, { shell, cwd: currentPane?.node.config.cwd || root, ...(admin ? { admin: true } : {}) });
    setProfilesOpen(false);
  };
  /** A browser tab: internet, or one of the local dev servers */
  const addSsh = (connection: SshConnection) => {
    if (workspace) state.add(workspaceId, { shell: sshShell(connection), cwd: currentPane?.node.config.cwd || root }, { name: connection.name });
    setProfilesOpen(false); setShellsExpanded(false);
  };
  const addBrowser = (url?: string) => {
    if (workspace) state.add(workspaceId, { cwd: currentPane?.node.config.cwd || root, ...(url ? { url } : {}) }, { kind: "browser" });
    setProfilesOpen(false); setShellsExpanded(false);
  };
  /** A notepad tab: markdown notes and checklists alongside terminals */
  const addNotes = () => {
    if (workspace) state.add(workspaceId, { cwd: currentPane?.node.config.cwd || root }, { kind: "notes" });
    setProfilesOpen(false); setShellsExpanded(false);
  };
  const launchAgentIn = (tool: CliToolDefinition, mode: "ide" | "terminal") => {
    if (!workspace) return;
    setProfilesOpen(false);
    setShellsExpanded(false);
    setAgentModeFor(null);
    void launchTerminalAgent({
      workspaceId,
      agentId: tool.id,
      command: tool.command,
      cwd: currentPane?.node.config.cwd || root,
      name: agentTabName(tool),
      mode,
      worktree: worktreePerAgent,
    }).catch((err) => {
      pushAppToast({ title: t("No se pudo crear el worktree del agente"), body: String(err).replace(/^Error:\s*/, ""), tone: "error" });
    });
  };
  /** Agents with a structured chat unfold Modo IDE / Modo Terminal right in the menu; the rest open in the terminal */
  const launchAgent = (tool: CliToolDefinition) => {
    if (!workspace) return;
    if (supportsIdeChat(tool.id) || supportsIdeChat(tool.command)) setAgentModeFor((open) => (open === tool.id ? null : tool.id));
    else launchAgentIn(tool, "terminal");
  };
  const toggleWorktreePerAgent = () => {
    const next = !worktreePerAgent;
    setWorktreePerAgent(next);
    try { localStorage.setItem("maquina_terminal_agent_worktree_v1", String(next)); } catch { /* the choice still holds for this session */ }
  };
  const openCreateSpace = () => {
    setProfilesOpen(false); setShellsExpanded(false);
    setSpaceName(""); setSpacePath(cwd || root); setCreatingSpace(true);
  };
  const openCreateWorktree = () => {
    setProfilesOpen(false); setShellsExpanded(false);
    setWtBranch(""); setWtError(""); setWtBusy(false); setCreatingWorktree(true);
  };
  const openPickWorktree = () => {
    setProfilesOpen(false); setShellsExpanded(false);
    const repoPath = cwd || root;
    setWtCustomPath(""); setWtError(""); setWorktreeList([]); setOpeningWorktree(true);
    if (!repoPath) return;
    setWtLoading(true);
    void getGitRepoOverview(repoPath)
      .then((overview) => setWorktreeList(overview.is_repo ? overview.worktrees : []))
      .catch((err) => setWtError(String(err).replace(/^Error:\s*/, "")))
      .finally(() => setWtLoading(false));
  };
  const openWorktreeTarget = (targetPath: string, branchName?: string, asSpace = wtAsSpace) => {
    const cleanPath = targetPath.trim();
    if (!cleanPath) return;
    const cleanBranch = branchName?.trim() || "";
    const label = cleanBranch || cleanPath.split(/[\\/]/).filter(Boolean).pop() || "Worktree";
    const config = { cwd: cleanPath, shell: defaultShell, ...(cleanBranch ? { worktreeBranch: cleanBranch } : {}) };
    if (asSpace || !workspace) {
      useWorkspaceStore.getState().createWorkspace(label, cleanPath, "terminal", { empty: true, kind: "terminal" });
      const id = useWorkspaceStore.getState().activeWorkspaceId;
      useTerminalViewStore.getState().add(id, config, { name: label, icon: "git" });
    } else {
      state.add(workspaceId, config, { name: label, icon: "git" });
    }
  };
  /** Asks first unless the user turned the question off («No volver a preguntar» or Ajustes → Terminal) */
  const askOrClose = (target: CloseTarget) => {
    setRemoveWorktree(false); setSkipCloseConfirm(false); setError("");
    if (useSettingsStore.getState().confirmCloseTerminalSession) { setClosing(target); return; }
    void closeSessions(target, []).then((failure) => {
      if (failure) pushAppToast({ title: t("No se pudo cerrar la sesión"), body: failure, tone: "error" });
    });
  };
  const requestPaneClose = (id: string) => {
    if (isPassivePane(id)) { state.closePane(id); return; }
    askOrClose({ kind: "pane", id, ids: [id], label: "Cerrar panel" });
  };
  const latestPaneClose = useRef(requestPaneClose);
  latestPaneClose.current = requestPaneClose;
  const closePaneFromPanel = useCallback((id: string) => latestPaneClose.current(id), []);
  const requestTabClose = (station: Workstation) => {
    const ids = paneIds(station.layout).filter((id) => !isPassivePane(id));
    if (!ids.length) { state.remove(station.id); return; }
    askOrClose({ kind: "tab", id: station.id, ids, label: station.name });
  };
  /** Worktrees Maquina created for the panes being closed, which no other open pane still uses */
  const closingWorktrees = (() => {
    if (!closing) return [];
    const nodes = state.stations.flatMap((station) => layoutBounds(station.layout).panes.map(({ pane }) => pane.node));
    const doomed = nodes.filter((node) => closing.ids.includes(node.id) && node.config.worktreeRepo && node.config.worktreeBranch && node.config.cwd);
    const unique = new Map(doomed.map((node) => [node.config.cwd!, node.config]));
    return [...unique.values()].filter((config) => !nodes.some((node) => !closing.ids.includes(node.id) && node.config.cwd === config.cwd));
  })();
  const startRename = (station: Workstation) => {
    const rect = document.getElementById(`tab-${station.id}`)?.getBoundingClientRect();
    if (rect) setEditingTab({ id: station.id, rect });
  };
  /** Ends the sessions, then removes the tab or pane; returns the failure text when a session would not close */
  const closeSessions = async (target: CloseTarget, worktrees: typeof closingWorktrees): Promise<string | null> => {
    const current = useTerminalViewStore.getState();
    const allNodes = current.stations.flatMap((station) => layoutBounds(station.layout).panes.map(({ pane }) => pane.node));
    const nodeTypeById = new Map(allNodes.map((n) => [n.id, n.type]));
    const result = await Promise.allSettled(
      target.ids.map((id) =>
        nodeTypeById.get(id) === "agent-chat"
          ? useAgentChatStore.getState().closeSession(id)
          : killPtySession(id),
      ),
    );
    const failed = result.find((value): value is PromiseRejectedResult => value.status === "rejected");
    if (failed) return String(failed.reason);
    // the widget unmounts before the PTY's exit event arrives, so the agent (and its island entry) ends here
    target.ids.forEach((id) => useTerminalAgentStore.getState().end(id));
    if (target.kind === "tab") current.remove(target.id); else current.closePane(target.id);
    // the shell is gone, so git can delete its folder; a branch with work that was never merged is kept
    for (const config of worktrees) {
      void gitWorktreeRemove(config.worktreeRepo!, config.cwd!, config.worktreeBranch!, false)
        .then((note) => pushAppToast({ title: t("Worktree eliminado"), body: note, tone: "done" }))
        .catch((err) => pushAppToast({ title: t("No se pudo eliminar el worktree"), body: `${String(err).replace(/^Error:\s*/, "")} · ${config.cwd}`, tone: "error" }));
    }
    return null;
  };
  const confirmClose = async () => {
    if (!closing || busy) return;
    setBusy(true); setError("");
    const failure = await closeSessions(closing, removeWorktree ? closingWorktrees : []);
    setBusy(false);
    if (failure) { setError(`${t("No se pudo cerrar la sesión")}: ${failure}`); return; }
    if (skipCloseConfirm) useSettingsStore.getState().updatePreferences({ confirmCloseTerminalSession: false });
    setClosing(null);
  };
  const onKey = (event: React.KeyboardEvent) => {
    if (isShortcutCapturing() || event.nativeEvent.isComposing || closing || helpOpen || renameId) return;
    const target = event.target instanceof HTMLElement ? event.target : null;
    // the IDE chat's message box is the agent's prompt, like a shell's: chords (Ctrl/Alt, F-keys) still reach the terminal
    const chatChord = !!target?.closest(".ac-textarea") && (event.ctrlKey || event.altKey || event.metaKey || /^F\d{1,2}$/.test(event.key));
    const typing = !!target?.closest("input:not(.xterm-helper-textarea), textarea:not(.xterm-helper-textarea), select, [contenteditable='true'], [contenteditable='']");
    if (typing && !chatChord) return;
    const action = scopedShortcut(event.nativeEvent, overrides, ["terminal"]);
    let handled = true;
    if (action === "terminalNewTab") add();
    else if (action === "terminalClosePane" && current) requestPaneClose(current.activePaneId);
    else if ((action === "terminalNextTab" || action === "terminalPreviousTab") && current) {
      const index = stations.findIndex((w) => w.id === current.id), next = (index + (action === "terminalPreviousTab" ? -1 : 1) + stations.length) % stations.length;
      state.select(stations[next].id);
    } else if ((action === "terminalReorderLeft" || action === "terminalReorderRight") && current) {
      const index = stations.findIndex((w) => w.id === current.id);
      if (index >= 0) {
        const next = stations[(index + (action === "terminalReorderRight" ? 1 : -1) + stations.length) % stations.length];
        if (next) state.reorder(current.id, next.id);
      }
    } else if ((action === "terminalSplitRight" || action === "terminalSplitDown") && current) state.split(current.activePaneId, action === "terminalSplitRight" ? "horizontal" : "vertical");
    else if (action === "terminalMaximize" && current) state.maximize(current.id, current.activePaneId);
    else if (action === "terminalRenameTab" && current) startRename(current);
    else if (action === "terminalNextAttention") {
      if (!revealNextAgentNeedingAttention(current?.activePaneId)) pushAppToast({ title: t("Ningún agente te necesita ahora"), tone: "info", ms: 2500 });
    } else if (action === "terminalParkTab" && current) parkTab(current);
    else if (action === "terminalAgentCenter") setAgentCenterOpen(true);
    else if (action === "terminalProjectTools") setProjectOpen(true);
    else if (action === "terminalGuide") setGuideOpen(true);
    else if (action?.startsWith("terminalFocus") && current) {
      const direction = action.slice("terminalFocus".length).toLowerCase() as "left" | "right" | "up" | "down";
      const target = directionalPane(current.layout, current.activePaneId, direction);
      if (target) { if (current.maximizedPaneId) state.maximize(current.id, current.activePaneId); state.focus(current.id, target); }
    } else if (event.key === "Escape" && profilesOpen) setProfilesOpen(false);
    else handled = false;
    if (handled) { event.preventDefault(); event.stopPropagation(); }
  };
  const profiles = IS_LINUX ? LINUX_PROFILES : [{ shell: "powershell", label: "Windows PowerShell" }, { shell: "pwsh", label: "PowerShell 7" }, { shell: "cmd", label: "CMD" }, { shell: "git-bash", label: "Git Bash" }, { shell: "wsl", label: "WSL" }, ...distros.map((name) => ({ shell: `wsl:${name}`, label: `WSL · ${name}` }))];
  return <div className="terminal-shell"><TerminalNavigator /><div ref={view} className={`terminal-workbench${wallpaperUrl ? " has-wallpaper" : ""}`} onKeyDownCapture={onKey}>
    <div className="terminal-tabs-bar">
      <TerminalNavigationReveal />
      <div
        ref={tabList}
        role="tablist"
        aria-label={t("Sesiones de terminal")}
        className="terminal-tabs"
        onWheel={(event) => {
          const el = event.currentTarget;
          if (el.scrollWidth > el.clientWidth) {
            el.scrollLeft += event.deltaY || event.deltaX;
          }
        }}
      >
        {stations.map((station, idx) => {
          const stationPaneIds = paneIds(station.layout);
          const stationPanes = layoutBounds(station.layout).panes;
          const activePaneNode = stationPanes.find((p) => p.pane.node.id === station.activePaneId)?.pane.node;
          const hasAdminPane = stationPanes.some((p) => Boolean(p.pane.node.config.admin));
          const fallbackAgentSession = stationPaneIds.map((pid) => agentSessions[pid]?.id).find(Boolean);
          const tabAgent = resolveAgentTool(activePaneNode, allAgentTools, agentSessions[station.activePaneId]?.id ?? fallbackAgentSession);
          const tabLabel = tabAgent && /^Terminal(?: \d+)?$/.test(station.name) ? agentTabName(tabAgent) : station.name;
          const tabStatus = rollupAgentStatus(stationPaneIds, agentSessions);
          const isCurrent = station.id === current?.id;
          const isDragging = draggedTab === station.id;

          return (
            <div
              key={station.id}
              data-terminal-tab-index={idx}
              data-terminal-tab-id={station.id}
              className={`terminal-tab ${isCurrent ? "is-active" : ""} ${isDragging ? "is-dragging" : ""}`}
              onMouseDown={(e) => handleTabMouseDown(e, station.id, idx)}
              onDoubleClick={(e) => {
                e.stopPropagation();
                setEditingTab({ id: station.id, rect: e.currentTarget.getBoundingClientRect() });
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                event.stopPropagation();
                const rect = event.currentTarget.getBoundingClientRect();
                setTabMenu({
                  id: station.id,
                  x: Math.min(rect.left, window.innerWidth - 200),
                  y: rect.bottom + 6,
                  rect,
                });
              }}
            >
              <div
                role="tab"
                id={`tab-${station.id}`}
                aria-label={tabLabel}
                aria-selected={isCurrent}
                aria-controls={`tabpanel-${station.id}`}
                tabIndex={isCurrent ? 0 : -1}
                className="terminal-tab-select"
                title={`${tabLabel} · ${t("Arrastra para reorganizar · Clic derecho para opciones")}`}
                onClick={() => {
                  if (isDraggingTabRef.current) return;
                  useTerminalAgentStore.getState().markSeen(station.activePaneId);
                  state.select(station.id);
                  focusTerminal(station.activePaneId);
                }}
                onContextMenu={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  const rect = event.currentTarget.getBoundingClientRect();
                  setTabMenu({
                    id: station.id,
                    x: Math.min(rect.left, window.innerWidth - 200),
                    y: rect.bottom + 6,
                    rect,
                  });
                }}
                onKeyDown={(event) => {
                  if (isShortcutCapturing()) return;
                  const action = scopedShortcut(event.nativeEvent, overrides, ["terminalTab"]);
                  if (action === "terminalReorderLeft" || action === "terminalReorderRight") {
                    event.preventDefault();
                    event.stopPropagation();
                    const index = stations.indexOf(station);
                    const next = stations[(index + (action === "terminalReorderRight" ? 1 : -1) + stations.length) % stations.length];
                    if (next) state.reorder(station.id, next.id);
                  } else if (
                    !event.shiftKey &&
                    !event.ctrlKey &&
                    !event.altKey &&
                    !event.metaKey &&
                    (event.key === "ArrowLeft" || event.key === "ArrowRight")
                  ) {
                    event.preventDefault();
                    const index = stations.indexOf(station);
                    const next = stations[(index + (event.key === "ArrowRight" ? 1 : -1) + stations.length) % stations.length];
                    if (next) {
                      state.select(next.id);
                      document.getElementById(`tab-${next.id}`)?.focus();
                    }
                  }
                }}
              >
                {station.icon?.startsWith("cli-") && hasCliAgentMark(station.icon.slice(4)) ? (
                  <CliAgentIcon id={station.icon.slice(4)} mood={AGENT_MOODS[tabStatus ?? "idle"]} className="w-[17px] h-[17px] shrink-0" />
                ) : station.icon ? (
                  renderWorkspaceIcon(station.icon, "w-[17px] h-[17px] shrink-0")
                ) : tabAgent?.icon ? (
                  <AgentSvgMark id={tabAgent.id} icon={tabAgent.icon} status={tabStatus ?? "idle"} className="w-[17px] h-[17px] shrink-0" />
                ) : (
                  renderWorkspaceIcon(station.icon ?? "terminal", "w-[17px] h-[17px] shrink-0")
                )}
                <span className="terminal-tab-title">{tabLabel}</span>
                {hasAdminPane && <span className="terminal-admin-badge" title={t("Terminal de administrador")}><Shield size={11} /></span>}
                <TabStatusIndicator status={tabStatus} />
                <TurnChip paneIds={stationPaneIds} />
                {stationPaneIds.length > 1 && <span className="terminal-tab-count">{stationPaneIds.length}</span>}
              </div>
              <button
                type="button"
                className="terminal-tab-close"
                aria-label={`${t("Cerrar pestaña")}: ${tabLabel}`}
                title={t("Cerrar pestaña")}
                onClick={(e) => {
                  e.stopPropagation();
                  requestTabClose(station);
                }}
              >
                <X size={15} />
              </button>
            </div>
          );
        })}
      </div>
      {parkedStations.length > 0 && <button type="button" className="terminal-parked-button" aria-haspopup="menu" aria-expanded={!!parkedMenu}
        title={t("Pestañas aparcadas: siguen funcionando y vuelven cuando un agente te necesita")}
        onClick={(event) => { const rect = event.currentTarget.getBoundingClientRect(); setParkedMenu(parkedMenu ? null : { x: Math.min(rect.left, window.innerWidth - 240), y: rect.bottom + 6 }); }}>
        <Archive size={12} /><span>{parkedStations.length}</span>
      </button>}
      <div className="terminal-new-controls" ref={menu}>
        <button type="button" className="terminal-add-session" title={shortcutTitle("Nueva terminal", "terminalNewTab", overrides)} aria-label={t("Nueva terminal")} aria-haspopup="menu" aria-expanded={profilesOpen} onClick={() => { setProfilesOpen((open) => !open); setActionsOpen(false); setParkedMenu(null); }}><Plus size={13} /></button>
        {profilesOpen && <div ref={profileMenuRef} style={profileMenuShift ? { left: profileMenuShift } : undefined} className="terminal-profile-menu" role="menu" aria-label={t("Nueva sesión")} onKeyDown={(event) => {
          if (event.key === "Escape") { setProfilesOpen(false); event.stopPropagation(); }
          // 1 / 2 pick the mode of the agent unfolded in the menu
          const unfolded = agentModeFor ? installedAgents.find((tool) => tool.id === agentModeFor) : undefined;
          if (unfolded && (event.key === "1" || event.key === "2")) { event.preventDefault(); launchAgentIn(unfolded, event.key === "1" ? "ide" : "terminal"); return; }
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault(); const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=menuitem]:not(:disabled), [role=menuitemcheckbox]:not(:disabled)")); const at = items.indexOf(document.activeElement as HTMLButtonElement); items[(at + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
          }
        }}>
          <div className="terminal-menu-heading">{t("Terminal")}</div>
          <button type="button" role="menuitem" disabled={!workspace} aria-expanded={terminalLaunchOpen} onClick={() => setTerminalLaunchOpen((open) => !open)}>
            <Terminal size={14} /><span>{t("Abrir terminal")}</span><kbd className="terminal-menu-kbd">{formatCombo(getCombo("terminalNewTab", overrides))}</kbd><ChevronRight size={12} className={terminalLaunchOpen ? "rotate-90 transition-transform" : "transition-transform"} />
          </button>
          {terminalLaunchOpen && <div className="terminal-menu-launch-panel">
            <button type="button" role="menuitemcheckbox" aria-checked={launchAsAdmin} className="terminal-menu-toggle terminal-menu-subitem" disabled={!workspace}
              title={t("Solicita permisos de administrador (UAC) al abrir la terminal")} onClick={() => setLaunchAsAdmin((v) => !v)}
              onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); add(defaultShell, launchAsAdmin); } }}>
              <Shield size={13} className={launchAsAdmin ? "terminal-admin-icon" : undefined} /><span>{t("Como administrador")}</span><i className="terminal-menu-switch" aria-hidden="true" />
            </button>
            <button type="button" role="menuitem" className={`terminal-menu-launch-confirm${launchAsAdmin ? " is-admin" : ""}`} disabled={!workspace} autoFocus onClick={() => add(defaultShell, launchAsAdmin)}>
              {launchAsAdmin ? <Shield size={13} /> : <Terminal size={13} />}<span>{t(launchAsAdmin ? "Abrir como administrador" : "Abrir")}</span>
            </button>
          </div>}
          <button type="button" role="menuitem" disabled={!workspace} aria-expanded={shellsExpanded} onClick={() => setShellsExpanded(!shellsExpanded)}><Monitor size={14} /><span>{t("Elegir shell")}</span><ChevronRight size={12} className={shellsExpanded ? "rotate-90 transition-transform" : "transition-transform"} /></button>
          {shellsExpanded && profiles.map(({ shell, label }) => <button type="button" key={shell} role="menuitem" className="terminal-menu-subitem" disabled={!workspace} onClick={() => add(shell, launchAsAdmin)}><Terminal size={13} /><span>{label}</span>{launchAsAdmin ? <Shield size={11} className="terminal-admin-icon" /> : <Plus size={12} />}</button>)}
          <div className="terminal-menu-divider" />
          <div className="terminal-menu-heading">SSH</div>
          {sshConnections.map((connection) => <button type="button" key={connection.id} role="menuitem" disabled={!workspace} title={`${connection.user ? `${connection.user}@` : ""}${connection.host}${connection.port ? `:${connection.port}` : ""}`} onClick={() => addSsh(connection)}><Server size={14} /><span>{connection.name}</span></button>)}
          <button type="button" role="menuitem" onClick={(event) => { const anchor = event.currentTarget.getBoundingClientRect(); setProfilesOpen(false); setSshManager({ anchor, adding: true }); }}><Plus size={14} /><span>{t("Añadir conexión SSH…")}</span></button>
          {sshConnections.length > 0 && <button type="button" role="menuitem" onClick={(event) => { const anchor = event.currentTarget.getBoundingClientRect(); setProfilesOpen(false); setSshManager({ anchor, adding: false }); }}><Pencil size={14} /><span>{t("Administrar conexiones…")}</span></button>}
          <div className="terminal-menu-divider" />
          <div className="terminal-menu-heading">{t("Lanzar agente")}</div>
          <button type="button" role="menuitemcheckbox" aria-checked={worktreePerAgent} className="terminal-menu-toggle" disabled={!workspace}
            title={t("Cada agente trabaja en su propia rama y carpeta, así no se pisan los cambios")} onClick={toggleWorktreePerAgent}>
            <GitFork size={14} /><span>{t("En su propio worktree")}</span><i className="terminal-menu-switch" aria-hidden="true" />
          </button>
          {installedAgents.map((tool) => <React.Fragment key={tool.id}>
            <button type="button" role="menuitem" disabled={!workspace} aria-expanded={agentModeFor === tool.id ? true : undefined} onClick={() => launchAgent(tool)}>
              <i className="terminal-menu-agent-tile" aria-hidden="true">{tool.icon ? <AgentSvgMark id={tool.id} icon={tool.icon} className="w-[14px] h-[14px]" /> : <Terminal size={14} />}</i>
              <span>{agentTabName(tool)}</span>
              <code className="terminal-menu-cmd">{tool.command}</code>
            </button>
            {agentModeFor === tool.id && <div className="terminal-menu-launch-panel terminal-menu-mode-panel" role="group" aria-label={t("¿Cómo abrir {agent}?", { agent: agentTabName(tool) })}>
              <button type="button" role="menuitem" className="terminal-menu-subitem terminal-menu-mode" autoFocus onClick={() => launchAgentIn(tool, "ide")}
                title={t("Chat estructurado: cambia de modelo y de razonamiento en vivo, aprueba permisos dentro del chat y revisa los archivos modificados.")}>
                <MessageSquareCode size={13} /><span>{t("Modo IDE")}</span><kbd className="terminal-menu-kbd">1</kbd>
              </button>
              <button type="button" role="menuitem" className="terminal-menu-subitem terminal-menu-mode" onClick={() => launchAgentIn(tool, "terminal")}
                title={t("La terminal interactiva de siempre, con todos los comandos del agente.")}>
                <Terminal size={13} /><span>{t("Modo Terminal")}</span><kbd className="terminal-menu-kbd">2</kbd>
              </button>
            </div>}
          </React.Fragment>)}
          {installedAgents.length === 0 && (cliDetecting
            ? <div className="terminal-menu-empty">{t("Detectando agentes instalados…")}</div>
            : <button type="button" role="menuitem" onClick={() => { setProfilesOpen(false); openSettings("agents"); }}><Settings2 size={14} /><span>{t("Instalar o gestionar agentes…")}</span></button>
          )}
          <div className="terminal-menu-divider" />
          <div className="terminal-menu-heading">{t("Navegador")}</div>
          <button type="button" role="menuitem" disabled={!workspace} onClick={() => addBrowser()}><Globe size={14} /><span>{t("Abrir navegador")}</span></button>
          <LocalServerItems disabled={!workspace} onOpen={addBrowser} />
          <div className="terminal-menu-divider" />
          <div className="terminal-menu-heading">{t("Notas")}</div>
          <button type="button" role="menuitem" disabled={!workspace} onClick={() => addNotes()}><StickyNote size={14} /><span>{t("Abrir bloc de notas")}</span></button>
          <div className="terminal-menu-divider" />
          <div className="terminal-menu-heading">{t("Espacios y worktrees")}</div>
          <button type="button" role="menuitem" onClick={openCreateSpace}><FolderPlus size={14} /><span>{t("Nuevo espacio")}</span></button>
          <button type="button" role="menuitem" disabled={!workspace} onClick={openCreateWorktree}><GitFork size={14} /><span>{t("Nuevo worktree")}</span></button>
          <button type="button" role="menuitem" disabled={!workspace} onClick={openPickWorktree}><GitBranch size={14} /><span>{t("Abrir un worktree")}</span></button>
        </div>}
      </div>
      <div className="terminal-tabs-spacer" />
      <div className="terminal-top-actions" ref={actionsRef}>
        <TerminalVoiceButton />
        <IconButton title={`${t("¿Qué puedo hacer aquí?")} (${formatCombo(getCombo("terminalGuide", overrides))})`} aria-label={t("¿Qué puedo hacer aquí?")} onClick={() => setGuideOpen(true)}><Compass size={14} /></IconButton>
        <IconButton title={`${t("Centro de agentes")} (${formatCombo(getCombo("terminalAgentCenter", overrides))})`} aria-label={t("Centro de agentes")} onClick={() => setAgentCenterOpen(true)} className="terminal-agents-button">
          <Bot size={14} />{Object.values(agentSessions).some((a) => a.status === "blocked") && <span className="terminal-agents-alert" />}
        </IconButton>
        <IconButton title={`${t("Tareas, recetas y diseños")} (${formatCombo(getCombo("terminalProjectTools", overrides))})`} aria-label={t("Tareas, recetas y diseños")} disabled={!workspace} onClick={() => setProjectOpen(true)}><ListChecks size={14} /></IconButton>
        <IconButton title="Opciones de terminal" aria-label={t("Opciones de terminal")} aria-expanded={actionsOpen} onClick={() => { setActionsOpen((open) => !open); setProfilesOpen(false); setParkedMenu(null); }}><MoreHorizontal size={14} /></IconButton>
        {actionsOpen && <div className="terminal-actions-menu" role="menu" onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); setActionsOpen(false); } }}>
          <button role="menuitem" disabled={!current} onClick={() => { if (current) state.split(current.activePaneId, "horizontal"); setActionsOpen(false); }}><Columns2 size={13} />{t("Dividir a la derecha")}<kbd>{formatCombo(getCombo("terminalSplitRight", overrides))}</kbd></button>
          <button role="menuitem" disabled={!current} onClick={() => { if (current) state.split(current.activePaneId, "vertical"); setActionsOpen(false); }}><Rows2 size={13} />{t("Dividir hacia abajo")}<kbd>{formatCombo(getCombo("terminalSplitDown", overrides))}</kbd></button>
          <button role="menuitem" disabled={!current} onClick={() => { if (current) state.split(current.activePaneId, "horizontal", "browser"); setActionsOpen(false); }}><Globe size={13} />{t("Abrir navegador a la derecha")}</button>
          <button role="menuitem" disabled={!current} onClick={() => { if (current) state.split(current.activePaneId, "horizontal", "notes"); setActionsOpen(false); }}><StickyNote size={13} />{t("Abrir bloc de notas a la derecha")}</button>
          <button role="menuitem" disabled={!current} onClick={() => terminalAction("tools")}><Settings2 size={13} />{t("Herramientas de terminal")}</button>
          <button role="menuitem" onClick={() => { setActionsOpen(false); openSettings("terminalAi"); }}><Sparkles size={13} />{t("AI Doctor…")}</button>
          <button role="menuitem" disabled={!agentsNeedingAttention().length} onClick={() => { revealNextAgentNeedingAttention(current?.activePaneId); setActionsOpen(false); }}><BellRing size={13} />{t("Ir al siguiente agente que te necesita")}<kbd>{formatCombo(getCombo("terminalNextAttention", overrides))}</kbd></button>
          <button role="menuitem" disabled={!current} onClick={() => { if (current) parkTab(current); setActionsOpen(false); }}><Archive size={13} />{t("Aparcar pestaña")}<kbd>{formatCombo(getCombo("terminalParkTab", overrides))}</kbd></button>
          <button role="menuitem" onClick={() => { setHelpOpen(true); setActionsOpen(false); }}><Keyboard size={13} />{t("Atajos de terminal")}</button>
          <button role="menuitem" disabled={!workspace} onClick={() => { if (workspace) openSpaceEnv(workspace.id); setActionsOpen(false); }}><KeyRound size={13} />{t("Variables de entorno del espacio")}</button>
          <div className="terminal-menu-heading">{t("Esta terminal")}</div>
          <button role="menuitem" disabled={!current} onClick={() => { if (current) setWatchersFor({ paneId: current.activePaneId, name: currentPane?.node.title ?? current.name }); setActionsOpen(false); }}><Bell size={13} />{t("Avisarme cuando aparezca…")}</button>
          {current && recordingPanes.includes(current.activePaneId)
            ? <button role="menuitem" onClick={() => { void stopRecording(current.activePaneId); setActionsOpen(false); }}><Circle size={13} fill="currentColor" className="terminal-recording-icon" />{t("Detener la grabación y guardar")}</button>
            : <button role="menuitem" disabled={!current || !extrasFor(current.activePaneId)} onClick={() => { if (current) extrasFor(current.activePaneId)?.startRecording(currentPane?.node.title ?? current.name); setActionsOpen(false); }}><Circle size={13} />{t("Grabar esta terminal")}</button>}
          <button role="menuitem" onClick={() => { setRecordingsOpen({}); setActionsOpen(false); }}><Film size={13} />{t("Grabaciones…")}</button>
          <button role="menuitem" disabled={!current} aria-checked={!!(current && broadcast[current.id])} onClick={() => { if (current) useTerminalExtrasStore.getState().toggleBroadcast(current.id); setActionsOpen(false); }}><Radio size={13} />{t(current && broadcast[current.id] ? "Dejar de escribir en todos los paneles" : "Escribir en todos los paneles de la pestaña")}</button>
          <button role="menuitem" disabled={!workspace} onClick={() => { if (workspace) useTerminalPrefsStore.getState().setSensitive(workspace.id, !sensitive[workspace.id]); setActionsOpen(false); }}><ShieldAlert size={13} />{t(workspace && sensitive[workspace.id] ? "Quitar la marca de espacio sensible" : "Marcar el espacio como sensible (producción)")}</button>
        </div>}
      </div>
      {!sidebarOpen && <TerminalSidebarReveal onOpen={() => setSidebarOpen(true)} />}
    </div>
    <div className="terminal-main">
    <div className={`terminal-content${workspace && sensitive[workspace.id] ? " is-sensitive" : ""}`}
      data-widget-glass={wallpaperUrl ? "true" : undefined}
      style={wallpaperUrl ? {
        "--terminal-box-bg": `color-mix(in srgb, var(--terminal-own-background, var(--background)) ${Math.round(terminalOpacity * 100)}%, transparent)`,
        backgroundColor: "var(--terminal-box-bg)",
        "--node-alpha": `${Math.round(terminalOpacity * 100)}%`,
      } as React.CSSProperties : undefined}>
      {workspace && sensitive[workspace.id] && <span className="terminal-sensitive-badge"><ShieldAlert size={11} />{t("ESPACIO SENSIBLE")}</span>}
      {current && broadcast[current.id] && <span className="terminal-broadcast-badge"><Radio size={11} />{t("Escribiendo en todos los paneles")}</span>}
      {current && recordingPanes.includes(current.activePaneId) && <span className="terminal-broadcast-badge" style={{ right: broadcast[current.id] ? 230 : 10 }}><span className="terminal-recording-dot" />{t("Grabando")}</span>}
      {renderedStations.map((station) => <StationPanels key={station.id} station={station} root={workspaces.find((space) => space.id === station.workspaceId)?.rootPath || station.root || ""} active={appView === "terminal" && station.id === current?.id} agents={installedAgents} onClose={closePaneFromPanel} />)}
      {!current && <TerminalLaunchpad workspace={workspace} root={root} defaultShell={defaultShell} profiles={profiles}
        agents={installedAgents} detectingAgents={cliDetecting} agentName={agentTabName}
        asAdmin={launchAsAdmin} onToggleAdmin={() => setLaunchAsAdmin((v) => !v)}
        worktreePerAgent={worktreePerAgent} onToggleWorktree={toggleWorktreePerAgent}
        shortcuts={{ terminal: formatCombo(getCombo("terminalNewTab", overrides)), agents: formatCombo(getCombo("terminalAgentCenter", overrides)), tools: formatCombo(getCombo("terminalProjectTools", overrides)), guide: formatCombo(getCombo("terminalGuide", overrides)) }}
        onTerminal={(shell) => add(shell ?? defaultShell, launchAsAdmin)} onAgent={launchAgentIn} onBrowser={addBrowser} onNotes={addNotes}
        onNewSpace={openCreateSpace} onNewWorktree={openCreateWorktree} onPickWorktree={openPickWorktree}
        onProjectTools={() => setProjectOpen(true)} onAgentCenter={() => setAgentCenterOpen(true)} onGuide={() => setGuideOpen(true)}
        onManageAgents={() => openSettings("agents")} onMoreAgents={() => setProfilesOpen(true)} />}
    </div>
    </div>
    <footer className="terminal-statusbar">
      <button className="terminal-platform" title={!isTauriEnvironment() ? t("Vista previa") : status?.connected ? t("Sesiones persistentes") : t("Sesiones locales")} onClick={() => setProfilesOpen(!profilesOpen)}><Monitor size={14} /><span>{currentPane?.node.config.shell?.startsWith("wsl") ? "WSL" : "Windows"}</span></button>
      <nav className="terminal-breadcrumbs" aria-label={t("Ruta")}>
        {pathParts.map((part, index) => <React.Fragment key={part.path}>
          {index > 0 && <ChevronRight size={12} aria-hidden="true" />}
          <button className={index === pathParts.length - 1 ? "is-current" : undefined} title={part.path} aria-current={index === pathParts.length - 1 ? "location" : undefined} aria-haspopup="dialog" onClick={(event) => terminalAction("cwd", event.currentTarget.getBoundingClientRect(), part.path)}>{part.label}</button>
        </React.Fragment>)}
        <button className="terminal-path-dropdown" aria-label={t("Elegir otra carpeta")} title={cwd || t("Directorio predeterminado")} aria-haspopup="dialog" onClick={(event) => terminalAction("cwd", event.currentTarget.getBoundingClientRect(), cwd)}><ChevronDown size={12} /></button>
      </nav>
      {(showSystemWidget || showAiUsageWidget) && (
        <div className="terminal-status-right">
          {showSystemWidget && <TerminalSystemStats active={appView === "terminal"} />}
          {showSystemWidget && showAiUsageWidget && <span className="terminal-status-sep" aria-hidden="true" />}
          {showAiUsageWidget && <UsageRings className="terminal-usage shrink-0" />}
        </div>
      )}
    </footer>
    {tabMenu && (() => {
      const target = stations.find((station) => station.id === tabMenu.id);
      if (!target) return null;
      const targetIdx = stations.indexOf(target);
      return <TabContextMenu x={tabMenu.x} y={tabMenu.y} onClose={() => setTabMenu(null)}>
        <TabMenuItem icon={<Pencil className="w-3.5 h-3.5 text-neutral-500" />} label={t("Renombrar y cambiar icono")} onClick={() => { setEditingTab({ id: target.id, rect: tabMenu.rect }); setTabMenu(null); }} />
        {stations.length > 1 && (
          <>
            <TabMenuItem
              icon={<ChevronLeft className="w-3.5 h-3.5 text-neutral-400" />}
              label={t("Mover a la izquierda")}
              disabled={targetIdx <= 0}
              onClick={() => {
                if (targetIdx > 0) {
                  state.reorder(target.id, stations[targetIdx - 1].id);
                }
                setTabMenu(null);
              }}
            />
            <TabMenuItem
              icon={<ChevronRight className="w-3.5 h-3.5 text-neutral-400" />}
              label={t("Mover a la derecha")}
              disabled={targetIdx >= stations.length - 1}
              onClick={() => {
                if (targetIdx < stations.length - 1) {
                  state.reorder(target.id, stations[targetIdx + 1].id);
                }
                setTabMenu(null);
              }}
            />
          </>
        )}
        <TabMenuItem icon={<Archive className="w-3.5 h-3.5 text-neutral-500" />} label={t("Aparcar pestaña")} onClick={() => { parkTab(target); setTabMenu(null); }} />
        <TabMenuItem danger icon={<X className="w-3.5 h-3.5" />} label={t("Cerrar pestaña")} onClick={() => { requestTabClose(target); setTabMenu(null); }} />
      </TabContextMenu>;
    })()}
    {parkedMenu && <TabContextMenu x={parkedMenu.x} y={parkedMenu.y} onClose={() => setParkedMenu(null)}>
      {parkedStations.map((station) => {
        const status = rollupAgentStatus(paneIds(station.layout), agentSessions);
        return <TabMenuItem key={station.id} icon={<ArchiveRestore className="w-3.5 h-3.5 text-neutral-500" />} label={`${station.name}${status === "working" ? ` · ${t("Trabajando")}` : ""}`}
          onClick={() => { state.select(station.id); focusTerminal(station.activePaneId); setParkedMenu(null); }} />;
      })}
    </TabContextMenu>}
    {editingTab && (() => {
      const target = stations.find((station) => station.id === editingTab.id);
      if (!target) return null;
      const targetPaneIds = paneIds(target.layout);
      const targetActivePane = layoutBounds(target.layout).panes.find((p) => p.pane.node.id === target.activePaneId)?.pane.node;
      const targetSession = agentSessions[target.activePaneId]?.id ?? targetPaneIds.map((pid) => agentSessions[pid]?.id).find(Boolean);
      const targetAgent = resolveAgentTool(targetActivePane, allAgentTools, targetSession);
      const autoIcon = targetAgent
        ? sanitizeWorkspaceIconId(targetAgent.id === "claude" ? "cli-clawd" : `cli-${targetAgent.id}`)
        : "terminal";
      return <EditNameIconPopover
        anchor={editingTab.rect}
        label={t("Nombre de la pestaña")}
        placeholder={t("Nombre de la pestaña")}
        name={target.name}
        icon={target.icon}
        allowAutoIcon
        autoIcon={autoIcon}
        onSave={(name, icon) => state.renameTab(target.id, name, icon ?? null)}
        onClose={() => { setEditingTab(null); focusTerminal(target.activePaneId); }}
      />;
    })()}
    {closing && <Modal title={t("Cerrar sesión de terminal")} onClose={() => { if (!busy) { setClosing(null); setError(""); } }} footer={<><Button disabled={busy} onClick={() => { setClosing(null); setError(""); }}>{t("Cancelar")}</Button><Button variant="danger" disabled={busy} onClick={() => void confirmClose()}>{t(busy ? "Cerrando…" : "Terminar sesión")}</Button></>}>
      <p className="text-sm text-neutral-200">{closing.kind === "tab" ? t("Se terminarán todas las sesiones de esta pestaña.") : t("Se terminará el proceso de este panel.")}</p><p className="text-xs text-neutral-400">{t("Para conservar tus procesos, cambia de pestaña o cierra la ventana de la aplicación.")}</p>
      {closing.kind === "tab" && <p className="text-xs font-mono text-neutral-400">{closing.label} · {closing.ids.length} {t("paneles")}</p>}
      {closingWorktrees.length > 0 && <label className="flex items-start gap-2 text-xs text-neutral-300 cursor-pointer select-none pt-1">
        <input type="checkbox" checked={removeWorktree} onChange={(event) => setRemoveWorktree(event.target.checked)} className="mt-0.5 rounded border-neutral-700" />
        <span>{t("Eliminar también su worktree ({branch}). La rama se conserva si tiene trabajo sin fusionar.", { branch: closingWorktrees.map((config) => config.worktreeBranch).join(", ") })}</span>
      </label>}
      <label className="flex items-center gap-2 text-xs text-neutral-300 cursor-pointer select-none pt-1">
        <input type="checkbox" checked={skipCloseConfirm} onChange={(event) => setSkipCloseConfirm(event.target.checked)} className="rounded border-neutral-700" />
        <span>{t("No volver a preguntar")}</span>
      </label>
      {error && <div role="alert" className="terminal-error"><AlertCircle size={15} /><span>{error}</span></div>}
    </Modal>}
    {helpOpen && <Modal title={t("Atajos de terminal")} onClose={() => setHelpOpen(false)} footer={<Button onClick={() => { setHelpOpen(false); openSettings("shortcuts"); }}>{t("Modificar atajos")}</Button>}><div className="terminal-shortcuts">{SHORTCUT_DEFS.filter((def) => def.group === "Terminal").map((def) => <div key={def.id}><span>{t(def.label)}</span><kbd>{formatCombo(getCombo(def.id, overrides)) || t("Sin asignar")}</kbd></div>)}</div></Modal>}
    {creatingSpace && <Modal title={t("Nuevo espacio")} onClose={() => { setCreatingSpace(false); setPickingFolder(null); }} onSubmit={(event) => {
      event.preventDefault();
      if (!spaceName.trim() || !spacePath.trim()) return;
      useWorkspaceStore.getState().createWorkspace(spaceName.trim(), spacePath.trim(), "terminal", { empty: true, kind: "terminal" });
      const id = useWorkspaceStore.getState().activeWorkspaceId;
      useTerminalViewStore.getState().add(id, { cwd: spacePath.trim(), shell: defaultShell });
      setCreatingSpace(false);
    }} footer={<><Button onClick={() => setCreatingSpace(false)}>{t("Cancelar")}</Button><Button variant="primary" type="submit" disabled={!spaceName.trim() || !spacePath.trim()}>{t("Crear espacio")}</Button></>}>
      <label className="terminal-nav-field"><span>{t("Nombre del espacio")}</span><TextInput autoFocus value={spaceName} onChange={(event) => setSpaceName(event.target.value)} placeholder={t("Nombre del espacio")} /></label>
      <label className="terminal-nav-field"><span>{t("Carpeta del proyecto")}</span><div className="flex gap-2"><TextInput value={spacePath} onChange={(event) => setSpacePath(event.target.value)} placeholder="D:\\proyecto" /><Button type="button" aria-label={t("Elegir carpeta")} onClick={() => setPickingFolder("space")}><FolderOpen size={15} /></Button></div></label>
    </Modal>}
    {creatingWorktree && <Modal title={t("Nuevo worktree")} onClose={() => { if (!wtBusy) setCreatingWorktree(false); }} onSubmit={async (event) => {
      event.preventDefault();
      const repoPath = cwd || root;
      if (!wtBranch.trim() || !repoPath || wtBusy) return;
      setWtBusy(true); setWtError("");
      try {
        const wtPath = await gitWorktreeAdd(repoPath, wtBranch.trim());
        openWorktreeTarget(wtPath, wtBranch.trim(), wtAsSpace);
        setCreatingWorktree(false);
      } catch (err) {
        setWtError(String(err).replace(/^Error:\s*/, ""));
      } finally {
        setWtBusy(false);
      }
    }} footer={<><Button disabled={wtBusy} onClick={() => setCreatingWorktree(false)}>{t("Cancelar")}</Button><Button variant="primary" type="submit" disabled={!wtBranch.trim() || wtBusy}>{t(wtBusy ? "Creando worktree…" : "Crear y abrir")}</Button></>}>
      <label className="terminal-nav-field"><span>{t("Nombre de la rama")}</span><TextInput autoFocus value={wtBranch} onChange={(event) => setWtBranch(event.target.value)} placeholder="feat/nueva-rama" /></label>
      <p className="text-xs text-neutral-400 font-mono truncate" title={cwd || root}>{t("Repositorio")}: {cwd || root}</p>
      <label className="flex items-center gap-2 text-xs text-neutral-300 cursor-pointer select-none pt-1">
        <input type="checkbox" checked={wtAsSpace} onChange={(event) => setWtAsSpace(event.target.checked)} className="rounded border-neutral-700" />
        <span>{t("Abrir como un nuevo espacio")}</span>
      </label>
      {wtError && <div role="alert" className="terminal-error"><AlertCircle size={15} /><span>{wtError}</span></div>}
    </Modal>}
    {openingWorktree && <Modal title={t("Abrir un worktree")} onClose={() => { setOpeningWorktree(false); setPickingFolder(null); }} onSubmit={(event) => {
      event.preventDefault();
      if (!wtCustomPath.trim()) return;
      openWorktreeTarget(wtCustomPath.trim(), undefined, wtAsSpace);
      setOpeningWorktree(false);
    }} footer={<><Button onClick={() => setOpeningWorktree(false)}>{t("Cerrar")}</Button>{wtCustomPath.trim() && <Button variant="primary" type="submit">{t("Abrir carpeta")}</Button>}</>}>
      <div className="space-y-2">
        <span className="block text-xs text-neutral-400">{t("Worktrees del repositorio actual")}</span>
        {wtLoading && <p className="text-xs text-neutral-500">{t("Cargando worktrees…")}</p>}
        {!wtLoading && worktreeList.length === 0 && <p className="text-xs text-neutral-500">{t("No se encontraron worktrees activos en este repositorio.")}</p>}
        {!wtLoading && worktreeList.length > 0 && <div className="max-h-48 overflow-y-auto space-y-1 pr-1">
          {worktreeList.map((wt) => (
            <button key={wt.path} type="button" onClick={() => { openWorktreeTarget(wt.path, wt.branch, wtAsSpace); setOpeningWorktree(false); }}
              className="w-full flex items-center gap-2.5 rounded-lg border border-neutral-800 px-3 py-2 text-left hover:bg-neutral-900 cursor-pointer">
              <GitBranch size={14} className="shrink-0 text-neutral-400" />
              <div className="min-w-0 flex-1">
                <div className="text-xs font-medium text-neutral-100 truncate">{wt.branch || "HEAD"}</div>
                <div className="text-[11px] font-mono text-neutral-400 truncate">{wt.path}</div>
              </div>
              <span className="text-[10px] font-mono text-neutral-500 shrink-0">{wt.head}</span>
            </button>
          ))}
        </div>}
      </div>
      <label className="terminal-nav-field pt-2">
        <span>{t("O elegir carpeta de un worktree")}</span>
        <div className="flex gap-2">
          <TextInput value={wtCustomPath} onChange={(event) => setWtCustomPath(event.target.value)} placeholder="D:\\proyecto.worktrees\\rama" />
          <Button type="button" aria-label={t("Elegir carpeta")} onClick={() => setPickingFolder("worktree")}><FolderOpen size={15} /></Button>
        </div>
      </label>
      <label className="flex items-center gap-2 text-xs text-neutral-300 cursor-pointer select-none pt-1">
        <input type="checkbox" checked={wtAsSpace} onChange={(event) => setWtAsSpace(event.target.checked)} className="rounded border-neutral-700" />
        <span>{t("Abrir como un nuevo espacio")}</span>
      </label>
      {wtError && <div role="alert" className="terminal-error"><AlertCircle size={15} /><span>{wtError}</span></div>}
    </Modal>}
    {agentCenterOpen && <AgentCenter onClose={() => setAgentCenterOpen(false)} />}
    {sshManager && <SshManager anchor={sshManager.anchor} adding={sshManager.adding} placement="below" onClose={() => setSshManager(null)} onPick={addSsh} />}
    <TerminalPilotLayer activePaneId={current?.activePaneId} workspaceId={workspace?.id} guideOpen={guideOpen} onGuideClose={() => setGuideOpen(false)} openAgentCenter={() => setAgentCenterOpen(true)} openProjectTools={() => setProjectOpen(true)} openSearch={() => terminalAction("search")} />
    {projectOpen && workspace && <ProjectTools workspaceId={workspace.id} station={current} cwd={cwd || root} onClose={() => setProjectOpen(false)} />}
    {watchersFor && <WatchersDialog paneId={watchersFor.paneId} paneName={watchersFor.name} onClose={() => setWatchersFor(null)} />}
    {recordingsOpen && <RecordingsDialog open={recordingsOpen.path} onClose={() => setRecordingsOpen(null)} />}
    <DirectoryPickerModal open={pickingFolder !== null} initialPath={pickingFolder === "space" ? spacePath : (wtCustomPath || cwd || root)} onSelect={(value) => {
      if (pickingFolder === "space") setSpacePath(value);
      else setWtCustomPath(value);
      setPickingFolder(null);
    }} onClose={() => setPickingFolder(null)} />
  </div><TerminalSidebarDock open={sidebarOpen} onToggle={() => setSidebarOpen((open) => !open)}>
    {renderedStations.map((station) => <TerminalSidebar key={station.id} id={station.id} cwd={station.id === current?.id ? cwd : undefined} workspaceId={station.workspaceId} hidden={station.id !== current?.id} open={sidebarOpen} root={workspaces.find((space) => space.id === station.workspaceId)?.rootPath || station.root || ""} paneIds={paneIds(station.layout)} review={review?.stationId === station.id ? review : undefined} openRequest={openRequest?.stationId === station.id ? openRequest : undefined} />)}
  </TerminalSidebarDock></div>;
}

