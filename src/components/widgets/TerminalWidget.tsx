import { useTerminalCommandsStore } from "../../store/useTerminalCommandsStore";
import { useTerminalAgentStore } from "../../store/useTerminalAgentStore";
import { extractShellPromptCommand, identifyTerminalAgent, recoverTerminalAgent, titleWords } from "../../lib/terminalAgent";
import { CLI_CATALOG } from "../../lib/cliTools";
import { planRestart } from "../../lib/terminalResume";
import React, { useEffect, useMemo, useRef, useState } from "react";
import type { Terminal } from "@xterm/xterm";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { createTerminalRuntime, type TerminalRuntime } from "../../lib/terminalRuntime";
import { requestOpenFile } from "../../lib/workbench/terminalFileLinks";
import { TerminalExtras } from "../../lib/terminalExtras/controller";
import { TerminalExtrasLayer } from "../terminal/extras/TerminalExtrasLayer";
import { terminalPaneCwd } from "../../lib/useTerminalTurnTracker";
import { terminalEnvFor } from "../../lib/agentPilot/envRuntime";
import { TerminalOutputSearch } from "../../lib/terminalSearch";
import { createTerminalWheelHandler } from "../../lib/terminalWheel";
import { consumePendingAdminPrompt, markPendingAdminPrompt } from "../../lib/terminalLayout";
import { replayAfter, TerminalBoundary } from "../../lib/terminalCheckpoint";
import { loadTerminalCheckpoint, saveTerminalCheckpoint, removeTerminalCheckpoint } from "../../lib/terminalCheckpointDb";
import { registerTerminalCheckpoint } from "../../lib/terminalCheckpointLifecycle";
import { t } from "../../lib/i18n";
import { clearLineKeys, stripTerminalControl, terminalTextForAi } from "../../lib/terminalText";
import { defaultChatConfig } from "../../lib/aiProviders";
import { ShellIntegrationController, integrationCommand, parseOsc7Cwd, type ShellIntegrationState } from "../../lib/terminalShellIntegration";
import { CommandComposer } from "../terminal/CommandComposer";
import { quoteTerminalPath } from "../../lib/terminalPath";
import { firstWord, readPromptInput, recordTerminalCommand, suggestCompletion } from "../../lib/terminalSuggest";
import { formatCombo, getCombo, isShortcutCapturing, scopedShortcut, type ShortcutId } from "../../lib/shortcuts";
import { attachGpuRenderer } from "../../lib/terminalGpu";
import { useEffectiveTerminalFontFamily } from "../../lib/terminalFontFaceSync";
import { createActivityNotifier } from "../../lib/notify";
import {
  Terminal as TerminalIcon,
  RotateCcw,
  Trash2,
  Search,
  Sparkles,
  FolderOpen,
  Play,
  Pencil,
  Check,
  Ellipsis,
  Keyboard,
} from "lucide-react";
import { WorkspaceNode } from "../../types/workspace";
import {
  isTauriEnvironment,
  killPtySession,
  listWslDistros,
  onPtyExit,
  onPtyHostChange,
  onPtyOutput,
  resyncPtySession,
  openExternalUrl,
  resizePtySession,
  spawnPtySession,
  sshSecretGet,
  writePtyData,
  savePastedImage,
} from "../../lib/tauriBridge";
import { pathForShell, readClipboardImage } from "../../lib/terminalPaste";
import { useRecorderStore } from "../../store/useRecorderStore";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { useSettingsStore } from "../../store/useSettingsStore";
import { buildXtermTheme } from "../../themes/applyTheme";
import { Button, Modal, Divider, MiniSelect, Toolbar, ToolButton, type SelectOption } from "../ui/kit";
import { DirectoryPickerModal } from "../layout/DirectoryPickerModal";
import { SshManager } from "../layout/SshManager";
import { sshShell, useSshStore } from "../../store/useSshStore";

const NEW_SSH = "__new_ssh__";

interface Props {
  node: WorkspaceNode;
  workspaceRoot: string;
  onConfigChange?: (id: string, patch: Partial<import("../../types/workspace").WidgetConfig>) => void;
  onTitleChange?: (id: string, title: string) => void;
  presentation?: "widget" | "terminal";
  inputActive?: boolean;
  paneHeader?: React.ReactNode;
  onContextMenu?: (event: React.MouseEvent<HTMLElement>) => void;
}

/** The solid colour seen behind `element` (the first painted background up its ancestors), or null when what is
 *  behind it is a picture, a gradient or see-through. */
function opaqueBackdrop(element: HTMLElement): string | null {
  const probe = document.createElement("canvas").getContext("2d");
  if (!probe) return null;
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.backgroundImage !== "none") return null;
    // the canvas normalises any colour syntax: "#rrggbb" when opaque, "rgba(…, a)" otherwise
    probe.fillStyle = "#000000";
    probe.fillStyle = style.backgroundColor;
    const color = String(probe.fillStyle);
    if (color.startsWith("#")) return color;
    if (!/,\s*0\)$/.test(color)) return null;
  }
  return null;
}

export const TerminalWidget: React.FC<Props> = ({ node, workspaceRoot, onConfigChange, onTitleChange, presentation = "widget", inputActive = true, paneHeader, onContextMenu }) => {
  const latestNode = useRef(node);
  latestNode.current = node;
  const containerRef = useRef<HTMLDivElement>(null);
  // History suggestion drawn faded after the cursor; → accepts it (see lib/terminalSuggest)
  const ghostTextRef = useRef("");
  const [ghost, setGhost] = useState<{ text: string; left: number; top: number; width: number; height: number } | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<TerminalRuntime["fit"] | null>(null);
  const checkpointBeforeSwitch = useRef<Promise<void>>(Promise.resolve());
  /** After a restart: the agent the user had open here, which can be reopened on its last conversation */
  const [resumeOffer, setResumeOffer] = useState<{ agentId: string; command: string } | null>(null);
  const outputSearchRef = useRef<TerminalOutputSearch | null>(null);

  const terminalDefaultShell = useSettingsStore((s) => s.terminalDefaultShell);
  const shortcutOverrides = useSettingsStore((s) => s.shortcutOverrides);
  const shortcutTitle = (label: string, id: ShortcutId) => {
    const combo = formatCombo(getCombo(id, shortcutOverrides));
    return combo ? `${t(label)} (${combo})` : t(label);
  };
  const terminalFontSize = useSettingsStore((s) => s.terminalFontSize);
  const effectiveFontSize = Math.max(9, node.config.terminalFontSize ?? terminalFontSize);
  const layoutMode = useWorkspaceStore(
    (s) =>
      s.workspaces.find((w) => w.id === s.activeWorkspaceId)?.layoutMode ??
      "canvas"
  );
  const tilingPreset = useWorkspaceStore(
    (s) =>
      s.workspaces.find((w) => w.id === s.activeWorkspaceId)?.tilingPreset ??
      "grid-2x2"
  );
  const fitAndSyncPtyRef = useRef<(force?: boolean) => void>(() => {});
  const terminalFontFamily = useEffectiveTerminalFontFamily();
  const terminalFontWeight = useSettingsStore((s) => s.terminalFontWeight);
  const terminalCursorBlink = useSettingsStore((s) => s.terminalCursorBlink);
  const terminalCursorStyle = useSettingsStore((s) => s.terminalCursorStyle);
  const terminalLetterSpacing = useSettingsStore(
    (s) => s.terminalLetterSpacing
  );
  const terminalScrollback = useSettingsStore((s) => s.terminalScrollback);
  const themeId = useSettingsStore((s) => s.themeId);
  const themePref = useSettingsStore((s) => s.themePref);
  const customThemes = useSettingsStore((s) => s.customThemes);
  const widgetOpacity = useSettingsStore((s) => s.widgetOpacity);
  const hasWallpaper = useSettingsStore((s) => Boolean(s.wallpaperUrl));
  const effectiveAlpha = node.opacity ?? widgetOpacity;

  const [shell, setShell] = useState<string>(node.config.shell || terminalDefaultShell || "powershell");
  const isAdmin = Boolean(node.config.admin);
  const adminPromptRef = useRef(false);
  const [distros, setDistros] = useState<string[]>([]);
  const sshConnections = useSshStore((s) => s.connections);
  const [sshAnchor, setSshAnchor] = useState<DOMRect | null>(null);

  // Local shells, WSL distros and saved SSH connections, each under its own heading
  const shellOptions = useMemo<SelectOption[]>(() => {
    const list: SelectOption[] = [
      { value: "powershell", label: "PowerShell", group: "Local" },
      { value: "pwsh", label: "PowerShell 7", group: "Local" },
      { value: "cmd", label: "CMD", group: "Local" },
      { value: "git-bash", label: "Git Bash", group: "Local" },
      { value: "wsl", label: "Predeterminada", triggerLabel: "WSL", group: "WSL" },
      ...distros.map((d) => ({ value: `wsl:${d}`, label: d, triggerLabel: `WSL · ${d}`, group: "WSL" })),
    ];
    if (shell.startsWith("wsl:") && !distros.includes(shell.slice(4))) {
      list.push({ value: shell, label: shell.slice(4), triggerLabel: `WSL · ${shell.slice(4)}`, group: "WSL" });
    }
    for (const c of sshConnections) {
      list.push({ value: sshShell(c), label: c.name, text: c.name, triggerLabel: `SSH · ${c.name}`, title: `${c.user ? `${c.user}@` : ""}${c.host}`, group: "SSH" });
    }
    if (shell.startsWith("ssh:") && !sshConnections.some((c) => sshShell(c) === shell)) {
      list.push({ value: shell, label: shell.slice(4), triggerLabel: `SSH · ${shell.slice(4)}`, group: "SSH" });
    }
    list.push({
      value: NEW_SSH,
      label: (
        <span className="inline-flex items-center gap-1.5 text-neutral-400">
          <Pencil className="w-3 h-3" />
          Gestionar conexiones…
        </span>
      ),
      text: "Gestionar conexiones",
      group: "SSH",
    });
    return list;
  }, [distros, sshConnections, shell]);
  const shellWrapRef = useRef<HTMLSpanElement>(null);
  const [cwd, setCwd] = useState<string>(node.config.cwd || workspaceRoot);
  const [sessionState, setSessionState] = useState<"starting" | "running" | "exited" | "error">("starting");
  const [sessionError, setSessionError] = useState("");
  const [pendingPaste, setPendingPaste] = useState<string | null>(null);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [zoomFeedback, setZoomFeedback] = useState<{ fontSize: number } | null>(null);
  useEffect(() => {
    if (!zoomFeedback) return;
    const timer = setTimeout(() => setZoomFeedback(null), 1500);
    return () => clearTimeout(timer);
  }, [zoomFeedback]);
  const toolsRef = useRef<HTMLDivElement>(null);
  const [integration, setIntegration] = useState<ShellIntegrationState>({ phase: "direct", integrated: false, blocks: [] });
  const [showBlocks, setShowBlocks] = useState(false);
  const [composerDraft, setComposerDraft] = useState<{ command: string; nonce: number }>();
  const integrationRef = useRef<ShellIntegrationController | null>(null);
  // command blocks, Ctrl+R, completions, the guard, watchers, recording (see lib/terminalExtras)
  const extrasRef = useRef<TerminalExtras | null>(null);
  const [extras, setExtras] = useState<TerminalExtras | null>(null);
  const blockMarkerRef = useRef<ReturnType<Terminal["registerMarker"]>>(undefined);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchFound, setSearchFound] = useState<boolean | null>(null);
  const [searchPosition, setSearchPosition] = useState({ index: -1, count: 0 });
  const searchInputRef = useRef<HTMLInputElement>(null);
  const openOutputSearch = () => {
    if (presentation === "terminal") { window.dispatchEvent(new CustomEvent("maquina-terminal-search-focus")); return; }
    setSearchOpen(true);
    setSearchFound(null);
    requestAnimationFrame(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
      // the output changed since the last search: look again instead of showing the old "Sin coincidencias"
      const previous = searchInputRef.current?.value ?? "";
      if (previous) searchOutput(previous, false, true);
    });
  };
  const searchOutput = (query: string, previous = false, incremental = false) => {
    outputSearchRef.current?.search(query, previous, incremental);
    if (!query) setSearchFound(null);
  };
  const closeOutputSearch = () => {
    outputSearchRef.current?.search("");
    setSearchOpen(false);
    setSearchFound(null);
    termRef.current?.clearSelection();
    termRef.current?.focus();
  };
  const [restartKey, setRestartKey] = useState(0);
  const [isFileDragOver, setIsFileDragOver] = useState(false);
  const [cwdPickerOpen, setCwdPickerOpen] = useState(false);
  const [cwdAnchor, setCwdAnchor] = useState<DOMRect | null>(null);
  const [cwdPickerPath, setCwdPickerPath] = useState<string | null>(null);
  const cwdBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const term = termRef.current;
    if (!term || sessionState !== "running" || useTerminalAgentStore.getState().sessions[ node.id]) return;
    const recovered = recoverTerminalAgent(term.buffer, node.config.initCommand, node.title);
    if (recovered) useTerminalAgentStore.getState().observe(node.id, recovered.id);
  }, [node.id, sessionState, node.config.initCommand, node.title]);

  const workspaceUpdateNodeConfig = useWorkspaceStore((s) => s.updateNodeConfig);
  const updateNodeConfig = onConfigChange ?? workspaceUpdateNodeConfig;
  const appendTerminalBuffer = useWorkspaceStore((s) => s.appendTerminalBuffer);
  const dispatchedCommand = useWorkspaceStore((s) => s.dispatchedCommand);
  const dispatchedTerminalInput = useWorkspaceStore(
    (s) => s.dispatchedTerminalInput
  );
  const addNode = useWorkspaceStore((s) => s.addNode);
  const addConnection = useWorkspaceStore((s) => s.addConnection);

  // The PTY id is the node id: the shell lives in Rust and survives this widget being unmounted (layout
  // switch, workspace switch). It is only ended explicitly: closing the node, restarting or changing shell.
  const ptyId = node.id;
  useEffect(() => {
    if (!onConfigChange) return;
    let sawAgent = false;
    const sync = (agentId: string | undefined) => {
      if (agentId) {
        sawAgent = true;
        const patch: Partial<WorkspaceNode["config"]> = {};
        if (latestNode.current.config.lastAgent !== agentId) patch.lastAgent = agentId;
        const initAgent = latestNode.current.config.initCommand
          ? identifyTerminalAgent(latestNode.current.config.initCommand)?.id
          : undefined;
        // Another agent took over this terminal: drop the stale initial launch command so the old icon never returns
        if (initAgent && initAgent !== agentId) patch.initCommand = undefined;
        if (Object.keys(patch).length > 0) onConfigChange(node.id, patch);
      } else if (sawAgent && latestNode.current.config.lastAgent) {
        // the agent quit while this pane was open; a fresh shell after a restart has not run one yet, so it keeps
        // the agent to offer resuming it
        sawAgent = false;
        onConfigChange(node.id, { lastAgent: undefined });
      }
    };
    sync(useTerminalAgentStore.getState().sessions[ptyId]?.id);
    return useTerminalAgentStore.subscribe((state, prev) => {
      if (state.sessions[ptyId] !== prev.sessions[ptyId]) sync(state.sessions[ptyId]?.id);
    });
  }, [ptyId]);
  useEffect(() => {
    const action = (event: Event) => {
      const { id, action, anchor, path, query, previous, incremental } = (event as CustomEvent<{ id: string; action: string; anchor?: DOMRect; path?: string; query?: string; previous?: boolean; incremental?: boolean }>).detail ?? {};
      if (id !== ptyId) return;
      if (action === "search") openOutputSearch();
      if (action === "search-query") searchOutput(query ?? "", previous, incremental);
      if (action === "search-close") closeOutputSearch();
      if (action === "tools") setToolsOpen((value) => !value);
      if (action === "cwd") { setCwdPickerPath(path ?? null); setCwdAnchor(anchor ?? null); setCwdPickerOpen(true); }
    };
    window.addEventListener("maquina-terminal-action", action);
    return () => window.removeEventListener("maquina-terminal-action", action);
  }, [ptyId]);
  const inputActiveRef = useRef(inputActive);
  inputActiveRef.current = inputActive;
  useEffect(() => {
    if (!inputActive) {
      setCwdPickerOpen(false);
      setToolsOpen(false);
      setSshAnchor(null);
      return;
    }
    const markIfVisible = () => {
      if (inputActiveRef.current && !document.hidden && document.hasFocus()) {
        useTerminalAgentStore.getState().markSeen(ptyId);
      }
    };
    markIfVisible();
    window.addEventListener("focus", markIfVisible);
    document.addEventListener("visibilitychange", markIfVisible);
    return () => {
      window.removeEventListener("focus", markIfVisible);
      document.removeEventListener("visibilitychange", markIfVisible);
    };
  }, [inputActive, ptyId]);
  useEffect(() => {
    const el = containerRef.current;
    if (!el || presentation !== "terminal") return;
    const suppressRightMouse = (e: MouseEvent) => {
      if (e.button === 2 && (!latestNode.current.config.sendRightClicksToPane || e.shiftKey)) {
        e.stopPropagation();
      }
    };
    el.addEventListener("mousedown", suppressRightMouse, true);
    el.addEventListener("mouseup", suppressRightMouse, true);
    return () => {
      el.removeEventListener("mousedown", suppressRightMouse, true);
      el.removeEventListener("mouseup", suppressRightMouse, true);
    };
  }, [presentation]);

  useEffect(() => {
    if (!toolsOpen) return;
    const close = (event: PointerEvent) => { if (!toolsRef.current?.contains(event.target as Node)) setToolsOpen(false); };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [toolsOpen]);

  // Commands/inputs dispatched before this widget mounted must not be replayed on (re)mount
  // (nonces are time based: one younger than 2s was meant for this just-created terminal, so it is kept)
  const staleNonce = (nonce: number | undefined) =>
    nonce !== undefined && Date.now() - nonce > 2000 ? nonce : 0;
  const handledCommandNonce = useRef<number>(
    staleNonce(useWorkspaceStore.getState().dispatchedCommand?.nonce)
  );
  const handledInputNonce = useRef<number>(
    staleNonce(useWorkspaceStore.getState().dispatchedTerminalInput?.nonce)
  );

  const sendToPty = (data: string) => {
    useRecorderStore.getState().input(node.id, data);
    writePtyData(ptyId, data).catch((error) => {
      // typing into a session that already ended: say so in words, not with the backend's "PTY session … not found"
      if (/not found/i.test(String(error))) {
        setSessionState("exited");
        useTerminalAgentStore.getState().end(ptyId);
        setSessionError(t("La sesión terminó. Pulsa ↻ para iniciar una nueva."));
      } else setSessionError(String(error));
    });
  };

  const releaseGpuRef = useRef<(() => void) | null>(null);
  const terminalRenderer = useSettingsStore((s) => s.terminalRenderer);

  const copySelection = () => {
    const term = termRef.current;
    const text = term?.getSelection();
    if (!term || !text) return;
    navigator.clipboard.writeText(text).catch(() => {});
    term.clearSelection();
  };

  /** A picture on the clipboard becomes a file whose path is pasted, which is how agent CLIs take images. */
  const pasteImage = async (image: Blob): Promise<boolean> => {
    const shellNow = latestNode.current.config.shell || shell;
    if (pathForShell("C:\\x", shellNow) === null) return false;
    try {
      const saved = await savePastedImage(new Uint8Array(await image.arrayBuffer()));
      const text = pathForShell(saved, shellNow);
      if (text) termRef.current?.paste(text);
      return true;
    } catch (error) {
      setSessionError(`${t("No se pudo pegar la imagen")}: ${String(error).replace(/^Error:\s*/, "")}`);
      return true;
    }
  };

  const pasteFromClipboard = () => {
    void (async () => {
      const image = await readClipboardImage();
      if (image && await pasteImage(image)) return;
      pasteText();
    })();
  };

  const pasteText = () => {
    navigator.clipboard
      .readText()
      .then((text) => {
        // paste() applies bracketed paste when the shell asked for it, so multi-line pastes do not run line by line
        if (/[\r\n]/.test(text) && !termRef.current?.modes.bracketedPasteMode) setPendingPaste(text);
        else if (text) termRef.current?.paste(text);
      })
      .catch(() => {});
  };

  // Switching the renderer in Settings applies to terminals that are already open
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    if (terminalRenderer === "dom") {
      releaseGpuRef.current?.();
      releaseGpuRef.current = null;
    } else if (!releaseGpuRef.current) {
      releaseGpuRef.current = attachGpuRenderer(term);
    }
  }, [terminalRenderer]);

  useEffect(() => {
    if (!containerRef.current) return;
    let cancelled = false;
    let teardown: (() => void) | undefined;
    const mount = async () => {

    const currentTheme = useSettingsStore.getState().getActiveTheme();
    const currentMode = useSettingsStore.getState().getResolvedMode();

    const options = {
      cursorBlink: terminalCursorBlink,
      cursorStyle: terminalCursorStyle,
      fontSize: effectiveFontSize,
      fontFamily: terminalFontFamily,
      fontWeight: terminalFontWeight,
      letterSpacing: terminalLetterSpacing,
      lineHeight: 1.24,
      scrollback: terminalScrollback,
      allowProposedApi: true,
      allowTransparency: true,
      theme: buildXtermTheme(currentTheme, currentMode, effectiveAlpha),
      // Light palettes keep a pale "white" (#cfcfcf) that shells use for arguments: unreadable on white. xterm can
      // darken any color below this contrast against the background. Wallpapers need the same protection in dark mode.
      minimumContrastRatio: currentMode === "light" || hasWallpaper ? 4.5 : 1,
    };
    // web links open in Maquina's own browser: a browser tab in Terminal mode, a browser window on a board. Other
    // schemes (mailto:…) and a Terminal mode that is not there to take the tab still go to the system.
    const openUrl = (uri: string) => {
      const external = () => { void openExternalUrl(uri).catch(() => {}); };
      if (!/^https?:\/\//i.test(uri)) { external(); return; }
      if (presentation === "terminal") {
        const taken = !window.dispatchEvent(new CustomEvent("maquina-terminal-open-url", { cancelable: true, detail: { url: uri, paneId: node.id } }));
        if (!taken) external();
        return;
      }
      useWorkspaceStore.getState().addNode("browser", { config: { url: uri } });
    };
    if (cancelled || !containerRef.current) return;
    const runtime = createTerminalRuntime(options, openUrl);
    try {
      runtime.open(containerRef.current);
    } catch (error) {
      runtime.dispose();
      throw error;
    }
    const { term, fit: fitAddon, serialize: serializeAddon } = runtime;
    term.attachCustomWheelEventHandler(createTerminalWheelHandler(term));
    termRef.current = term;
    fitAddonRef.current = fitAddon;
    outputSearchRef.current = new TerminalOutputSearch(term, (index, count) => {
      setSearchFound(count > 0);
      setSearchPosition({ index, count });
      if (presentation === "terminal") window.dispatchEvent(new CustomEvent("maquina-terminal-search-result", { detail: { id: ptyId, found: count > 0, index, count } }));
    });
    if (useSettingsStore.getState().terminalRenderer !== "dom") {
      releaseGpuRef.current = attachGpuRenderer(term);
    }

    // Read live overrides without recreating the emulator or its PTY.
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== "keydown" || ev.isComposing) return true;
      if (isShortcutCapturing()) return false;
      if (extrasRef.current?.handleKey(ev) === false) return false;
      if (ev.key === "ArrowRight" && !ev.altKey && !ev.metaKey && !ev.shiftKey && ghostTextRef.current) {
        ev.preventDefault();
        const accepted = ev.ctrlKey ? firstWord(ghostTextRef.current) : ghostTextRef.current;
        ghostTextRef.current = "";
        term.input(accepted, true);
        return false;
      }
      const action = scopedShortcut(ev, useSettingsStore.getState().shortcutOverrides, ["terminalInput"]);
      const key = ev.key.toLowerCase();
      if (action === "terminalNewline") {
        ev.preventDefault();
        term.input("\x1b[13;2u", true);
        return false;
      }
      if (action === "terminalSearch") { ev.preventDefault(); openOutputSearch(); return false; }
      if (action === "terminalCopy" || (ev.ctrlKey && !ev.altKey && !ev.metaKey && !ev.shiftKey && key === "c" && term.hasSelection())) {
        ev.preventDefault();
        copySelection();
        return false;
      }
      if (action === "terminalPaste" || (ev.ctrlKey && !ev.altKey && !ev.metaKey && !ev.shiftKey && key === "v")) {
        ev.preventDefault();
        pasteFromClipboard();
        return false;
      }
      if (action === "terminalFontReset") {
        ev.preventDefault();
        updateNodeConfig(node.id, { terminalFontSize: undefined });
        return false;
      }
      if (action === "terminalFontIn") {
        ev.preventDefault();
        const cur =
          useWorkspaceStore
            .getState()
            .getActiveWorkspace()
            .nodes.find((n) => n.id === node.id)?.config.terminalFontSize ??
          latestNode.current.config.terminalFontSize ??
          useSettingsStore.getState().terminalFontSize;
        const next = Math.max(9, cur + 1);
        updateNodeConfig(node.id, { terminalFontSize: next });
        return false;
      }
      if (action === "terminalFontOut") {
        ev.preventDefault();
        const cur =
          useWorkspaceStore
            .getState()
            .getActiveWorkspace()
            .nodes.find((n) => n.id === node.id)?.config.terminalFontSize ??
          latestNode.current.config.terminalFontSize ??
          useSettingsStore.getState().terminalFontSize;
        const next = Math.max(9, cur - 1);
        updateNodeConfig(node.id, { terminalFontSize: next });
        return false;
      }
      return true;
    });

    let disposed = false;
    let ptySpawned = false;
    let restoring = true;
    let suppressTerminalReplies = true;
    let generation = "";
    let parsedOffset = 0;
    let checkpointTimer: ReturnType<typeof setTimeout> | null = null;
    const shellController = new ShellIntegrationController();
    integrationRef.current = shellController;
    const syncIntegration = () => { if (!disposed) setIntegration({ ...shellController.state, blocks: [...shellController.state.blocks] }); };
    // The shell reports its folder after every command (OSC 7): Git and the path bar follow `cd`
    let reportedCwd = node.config.cwd;
    const cwdDisposable = term.parser.registerOscHandler(7, (data) => {
      const next = parseOsc7Cwd(data);
      if (next && !disposed && next !== reportedCwd) {
        reportedCwd = next;
        setCwd(next);
        updateNodeConfig(node.id, { cwd: next });
      }
      return true;
    });
    // `src/app.ts:12` in the output opens that file in the project panel with Ctrl+click
    const removeFileLinks = runtime.installFileLinks(() => reportedCwd || terminalPaneCwd(node.id), (path, line, column) => requestOpenFile(path, line, column, node.id));
    // Where the shell's prompt ends (OSC 133;B): what follows on that line is the command being typed
    let promptStart: { marker: ReturnType<Terminal["registerMarker"]>; x: number } | null = null;
    let initCommandPending = Boolean(node.config.initCommand);
    let typedInput = "";
    // a command that runs long ends with a notice on the dynamic island (OSC 133;C starts it, 133;D ends it)
    let command: { since: number; text: string } | null = null;
    const clearPromptStart = () => { promptStart?.marker.dispose(); promptStart = null; };
    let ghostFrame = 0;
    const updateGhost = () => {
      ghostFrame = 0;
      if (disposed) return;
      const hide = () => { if (ghostTextRef.current) { ghostTextRef.current = ""; setGhost(null); } };
      const buffer = term.buffer.active;
      if (!promptStart || buffer.viewportY !== buffer.baseY) return hide();
      const input = readPromptInput(term, promptStart.marker, promptStart.x);
      if (!input || input.after.trim() || input.shellSuggests) return hide();
      const text = suggestCompletion(input.before) || extrasRef.current?.contextGhost(input.before) || "";
      const screen = containerRef.current?.querySelector<HTMLElement>(".xterm-screen");
      const wrap = containerRef.current?.parentElement; // the widget root, which the ghost is positioned in
      if (!text || !screen || !wrap || !term.cols || !term.rows) return hide();
      const cellW = screen.clientWidth / term.cols;
      const cellH = screen.clientHeight / term.rows;
      const wrapRect = wrap.getBoundingClientRect();
      const screenRect = screen.getBoundingClientRect();
      const scale = wrap.offsetWidth ? wrapRect.width / wrap.offsetWidth : 1; // the board may be zoomed
      const left = (screenRect.left - wrapRect.left) / scale + buffer.cursorX * cellW;
      const top = (screenRect.top - wrapRect.top) / scale + buffer.cursorY * cellH;
      const width = Math.max(0, screen.clientWidth - buffer.cursorX * cellW);
      ghostTextRef.current = text;
      setGhost((prev) => prev && prev.text === text && prev.left === left && prev.top === top && prev.width === width && prev.height === cellH
        ? prev : { text, left, top, width, height: cellH });
    };
    const scheduleGhost = () => { if (!ghostFrame) ghostFrame = requestAnimationFrame(updateGhost); };
    const ghostDisposables = [term.onWriteParsed(scheduleGhost), term.onCursorMove(scheduleGhost), term.onScroll(scheduleGhost), term.onResize(scheduleGhost)];
    const oscDisposable = term.parser.registerOscHandler(133, (data) => {
      if (!restoring && data.startsWith("C")) {
        const pending = shellController.state.blocks.find((item) => item.finishedAt === undefined);
        command = { since: Date.now(), text: (pending?.command || typedInput).trim().slice(0, 200) };
        useTerminalCommandsStore.getState().started(ptyId);
      } else if (!restoring && data.startsWith("D") && command) {
        const code = data.split(";")[1];
        useTerminalCommandsStore.getState().finished({ paneId: ptyId, command: command.text, durationMs: Date.now() - command.since, exitCode: code && /^-?\d+$/.test(code) ? Number(code) : null });
        command = null;
      }
      const clearEndedAgent = () => {
        useTerminalAgentStore.getState().end(ptyId);
        // Once the initial agent exits back to the shell prompt, stop falling back to its launch icon or title
        if (latestNode.current.config.initCommand && identifyTerminalAgent(latestNode.current.config.initCommand)) {
          onConfigChange?.(ptyId, { initCommand: undefined });
        }
        if (latestNode.current.title && identifyTerminalAgent(latestNode.current.title, true)) {
          onTitleChange?.(ptyId, "Terminal");
        }
      };
      if (data.startsWith("B")) {
        if (!restoring) {
          if (initCommandPending && latestNode.current.config.initCommand) {
            initCommandPending = false;
            useTerminalAgentStore.getState().observe(ptyId, latestNode.current.config.initCommand);
          } else {
            clearEndedAgent();
          }
        }
        typedInput = "";
        clearPromptStart();
        promptStart = { marker: term.registerMarker(0), x: term.buffer.active.cursorX };
      } else if (data.startsWith("A") || data.startsWith("C") || data.startsWith("D")) clearPromptStart();
      // back at a prompt (also while replaying the history): nothing runs in this pane any more
      if (data.startsWith("A") || data.startsWith("B") || data.startsWith("D")) useTerminalCommandsStore.getState().stopped(ptyId);
      if (data.startsWith("D") && blockMarkerRef.current && !blockMarkerRef.current.isDisposed) {
        const block = shellController.state.blocks.find((item) => item.finishedAt === undefined);
        if (block) {
          const lines: string[] = [];
          const buffer = term.buffer.active;
          const end = buffer.baseY + buffer.cursorY;
          for (let line = Math.max(0, blockMarkerRef.current.line); line <= end; line++) lines.push(buffer.getLine(line)?.translateToString(true) ?? "");
          block.output = lines.join("\n").slice(-65536);
        }
        blockMarkerRef.current.dispose();
        blockMarkerRef.current = undefined;
      }
      if (!shellController.consumeOSC(data)) return false;
      syncIntegration();
      return true;
    });
    syncIntegration();
    // after the widget's own OSC 133 handler: xterm asks the newest handler first, and this one never claims the mark
    const paneExtras = new TerminalExtras({ term, paneId: node.id, shell, cwd: () => reportedCwd || terminalPaneCwd(node.id), refreshGhost: () => scheduleGhost(), isRestoring: () => restoring });
    extrasRef.current = paneExtras;
    setExtras(paneExtras);

    const boundary = new TerminalBoundary();
    // Serializing the screen blocks the UI thread for a time that grows with the history (300–600 ms with
    // 50 000 lines). Periodic checkpoints are spaced by their measured cost so they never take more than ~2.5 %
    // of the thread; the host's replay journal covers whatever happens between two of them.
    let checkpointCost = 0;
    let lastCheckpointAt = 0;
    const persistCheckpoint = () => {
      if (!generation || restoring || !boundary.safe) return Promise.resolve();
      const started = performance.now();
      const checkpoint = { id: ptyId, generation, shell, offset: parsedOffset, cols: term.cols, rows: term.rows,
        viewport: term.buffer.active.viewportY, ansi: serializeAddon.serialize(), savedAt: Date.now(), integration: structuredClone(shellController.state) };
      checkpointCost = performance.now() - started;
      lastCheckpointAt = Date.now();
      return saveTerminalCheckpoint(checkpoint).catch(() => setSessionError(t("No se pudo guardar la pantalla de esta terminal")));
    };
    const unregisterCheckpoint = registerTerminalCheckpoint(ptyId, () => new Promise<void>((resolve) => {
      term.write("", () => { void persistCheckpoint().then(resolve); });
    }));
    const scheduleCheckpoint = () => {
      if (checkpointTimer) return;
      const interval = Math.min(30_000, Math.max(750, checkpointCost * 40));
      const delay = Math.max(750, lastCheckpointAt + interval - Date.now());
      checkpointTimer = setTimeout(() => { checkpointTimer = null; term.write("", () => { void persistCheckpoint(); }); }, delay);
    };
    // when the shell's last output was parsed: a resize waits for the repaint it triggers (see resizeCurtain)
    let outputParsedAt = 0;
    const writeOutput = (data: string, end: number) => {
      extrasRef.current?.output(data);
      term.write(data, () => { outputParsedAt = performance.now(); boundary.feed(data); parsedOffset = end; if (!disposed) scheduleCheckpoint(); });
    };
    const parseReplay = async (data: string, end?: number) => {
      let offset = end === undefined ? 0 : end - new TextEncoder().encode(data).length;
      for (let start = 0; start < data.length && !disposed;) {
        let next = Math.min(data.length, start + 16384);
        if (next < data.length && /[\uD800-\uDBFF]/.test(data[next - 1])) next--;
        const piece = data.slice(start, next);
        offset += new TextEncoder().encode(piece).length;
        await new Promise<void>((resolve) => term.write(piece, () => {
          if (end !== undefined) { boundary.feed(piece); parsedOffset = offset; }
          resolve();
        }));
        start = next;
      }
      if (end !== undefined && !data) parsedOffset = end;
    };
    const scrollDisposable = term.onScroll(scheduleCheckpoint);
    const notifier = createActivityNotifier(
      () => useWorkspaceStore.getState().getActiveWorkspace().nodes.find((n) => n.id === node.id)?.title ?? latestNode.current.title,
      () => useSettingsStore.getState().notifyTerminals && useSettingsStore.getState().agentNotifications,
      {
        paneId: ptyId,
        isLooking: () => Boolean(inputActiveRef.current) && !document.hidden && document.hasFocus(),
        isSoundEnabled: () => useSettingsStore.getState().agentNotificationSound,
        getContextLabel: () => {
          const ws =
            useWorkspaceStore.getState().workspaces.find((w) => w.rootPath === workspaceRoot) ??
            useWorkspaceStore.getState().getActiveWorkspace();
          return ws?.name ? `${ws.name} · ${latestNode.current.title}` : latestNode.current.title;
        },
        getTailText: () => {
          const buf = term.buffer.active;
          const end = buf.baseY + buf.cursorY;
          const lines: string[] = [];
          for (let row = Math.max(0, end - 8); row <= end; row++) {
            const line = buf.getLine(row)?.translateToString(true)?.trim();
            if (line) lines.push(line);
          }
          return lines.join("\n");
        },
      }
    );
    const titleDisposable = term.onTitleChange((title) => {
      // agents animate a glyph in front of their title several times per second. A pane with a known agent shows the
      // agent's name, never that glyph, so only new words are worth rebuilding the tabs for
      const agent = useTerminalAgentStore.getState().sessions[ptyId]?.id;
      const sameWords = titleWords(title.slice(0, 100)) === titleWords(latestNode.current.title);
      if (!sameWords || !agent || !CLI_CATALOG.some((tool) => tool.id === agent || tool.command === agent)) onTitleChange?.(ptyId, title.slice(0, 120));
      if (!disposed) {
        useTerminalAgentStore.getState().observe(ptyId, title, true);
        notifier.onTitle(title);
      }
    });
    const osc7501Disposable = term.parser.registerOscHandler(7501, (data) => {
      if (!disposed) notifier.onOsc7501(data);
      return true;
    });
    const checkpointOnHide = () => { if (document.visibilityState === "hidden") term.write("", persistCheckpoint); };
    document.addEventListener("visibilitychange", checkpointOnHide);
    let lastCols = 0;
    let lastRows = 0;
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    const terminalSidebars = presentation === "terminal"
      ? Array.from(containerRef.current.closest(".terminal-shell")?.querySelectorAll(":scope > :is(.terminal-navigator, .terminal-sidebar-dock)") ?? [])
      : [];

    const scheduleFit = () => {
      if (resizeTimer !== null) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        resizeTimer = null;
        fitAndSyncPty();
      }, 32);
    };

    const fitAndSyncPty = (force = false) => {
      if (disposed || restoring || !fitAddonRef.current || !termRef.current || !containerRef.current) return;
      if (containerRef.current.clientWidth < 20 || containerRef.current.clientHeight < 20) return;
      // A pause between animation frames can outlast the resize debounce. Fit the renderer and PTY only at the final width.
      if (terminalSidebars.some((sidebar) => sidebar.hasAttribute("data-resizing") || sidebar.getAnimations().some((animation) =>
        "transitionProperty" in animation && (animation.transitionProperty === "width" || animation.transitionProperty === "flex-basis")
      ))) {
        scheduleFit();
        return;
      }
      const fitAddon = fitAddonRef.current;
      const proposed = "proposeDimensions" in fitAddon ? (fitAddon as { proposeDimensions(): { cols: number; rows: number } | undefined }).proposeDimensions() : undefined;
      if (!curtain && ptySpawned && proposed && (proposed.cols !== term.cols || proposed.rows !== term.rows) && drawResizeCurtain(fitAddon, force)) return;
      fitNow(fitAddon, force);
    };
    const fitNow = (fitAddon: { fit(): void }, force: boolean) => {
      try {
        fitAddon.fit();
        const c = term.cols;
        const r = term.rows;
        if (ptySpawned && c > 0 && r > 0 && (force || c !== lastCols || r !== lastRows)) {
          lastCols = c;
          lastRows = r;
          resizePtySession(ptyId, c, r).catch(() => {});
          if (curtain) curtain.resizedAt = performance.now();
        }
      } catch {
        // ignore resize errors when hidden
      }
    };

    // Resize curtain. A new size makes xterm re-wrap the lines and clear its GPU canvas, and right after the console
    // (ConPTY) or the program inside repaints the whole screen its own way: for a frame or two the text is blank or
    // half of each. So the screen as it was stays on top (a picture of the canvas, taken right after a render, while
    // its pixels are still there, over the terminal's own backdrop) until the repaint has settled, then the final
    // screen shows in one step. The canvas underneath keeps drawing: hiding it makes WebView2 skip its frames.
    let curtain: { cover: HTMLDivElement; shownAt: number; resizedAt: number; timer: ReturnType<typeof setTimeout> | null; render: { dispose(): void } | null } | null = null;
    const liftCurtain = () => {
      if (!curtain) return;
      curtain.render?.dispose();
      if (curtain.timer) clearTimeout(curtain.timer);
      curtain.cover.remove();
      curtain = null;
    };
    const drawResizeCurtain = (fitAddon: { fit(): void }, force: boolean) => {
      const element = term.element;
      const screen = element?.querySelector<HTMLElement>(".xterm-screen");
      const source = screen?.querySelector<HTMLCanvasElement>(
        ":scope > canvas:not(.xterm-link-layer, .xterm-image-layer-top, .xterm-image-layer-bottom)",
      );
      // only the GPU renderer (the DOM renderer has no canvas to picture), over a solid backdrop (a wallpaper or a
      // see-through terminal would show the text underneath through the picture's empty cells)
      const backdrop = element && opaqueBackdrop(element);
      if (!element || !screen || !source || !source.width || !source.height || !backdrop || typeof term.onRender !== "function") return false;
      const cover = document.createElement("div");
      cover.className = "terminal-resize-curtain";
      const scrollbar = element.querySelector<HTMLElement>(".xterm-scrollable-element > .xterm-scrollbar.vertical");
      cover.style.cssText = `background:${backdrop};right:${scrollbar?.offsetWidth ?? 0}px`;
      const snapshot = document.createElement("canvas");
      snapshot.width = source.width;
      snapshot.height = source.height;
      snapshot.style.cssText = `left:${screen.offsetLeft + source.offsetLeft}px;top:${screen.offsetTop + source.offsetTop}px;width:${source.offsetWidth}px;height:${source.offsetHeight}px`;
      cover.append(snapshot);
      const held = { cover, shownAt: 0, resizedAt: 0, timer: null as ReturnType<typeof setTimeout> | null, render: null as { dispose(): void } | null };
      curtain = held;
      const settle = () => {
        if (curtain !== held || disposed) return;
        const now = performance.now();
        const repainted = outputParsedAt > held.resizedAt;
        // the console answers a resize in ~15 ms, a full-screen program can take longer; something quiet gets 90 ms. Never
        // more than 400 ms in all: while a window edge is dragged the resizes keep coming, and the text must follow
        if (now - held.shownAt < 400 && (repainted ? now - outputParsedAt < 40 : now - held.resizedAt < 90)) {
          held.timer = setTimeout(settle, 16);
          return;
        }
        // drop it right after the next render, before that frame is shown, so the final screen replaces it directly
        held.render = term.onRender(liftCurtain);
        term.refresh(0, term.rows - 1);
        held.timer = setTimeout(liftCurtain, 100);
      };
      // a fresh render first: its pixels can be read until the frame is shown
      held.render = term.onRender(() => {
        held.render?.dispose();
        held.render = null;
        if (curtain !== held || disposed) return;
        if (held.timer) clearTimeout(held.timer);
        try {
          const context = snapshot.getContext("2d");
          const below = screen.querySelector<HTMLCanvasElement>(".xterm-image-layer-bottom");
          const above = screen.querySelector<HTMLCanvasElement>(".xterm-image-layer-top");
          if (below?.width && below.height) context?.drawImage(below, 0, 0);
          context?.drawImage(source, 0, 0);
          if (above?.width && above.height) context?.drawImage(above, 0, 0);
        } catch { liftCurtain(); fitNow(fitAddon, force); return; }
        element.append(cover);
        held.shownAt = performance.now();
        held.resizedAt = performance.now();
        fitNow(fitAddon, force);
        held.timer = setTimeout(settle, 16);
      });
      // a terminal that does not render (hidden) is simply resized
      held.timer = setTimeout(() => { if (curtain === held && !held.cover.isConnected) { liftCurtain(); fitNow(fitAddon, force); } }, 120);
      term.refresh(0, term.rows - 1);
      return true;
    };
    fitAndSyncPtyRef.current = fitAndSyncPty;

    const fitTimer = setTimeout(() => {
      fitAndSyncPty(true);
    }, 60);
    let unlistenOutput: (() => void) | null = null;
    let unlistenExit: (() => void) | null = null;
    let unlistenHost: (() => void) | null = null;
    let outputWatchTimer: ReturnType<typeof setTimeout> | null = null;
    let outputCheckTimer: ReturnType<typeof setInterval> | null = null;
    /** Called after typing: when the shell does not answer, the view checks it did not miss the reply. */
    let armOutputWatch = () => {};
    let simBuffer = "";

    // Output reaches the AI-context buffer in batches instead of one store update per PTY chunk
    let bufferedForAi = "";
    let bufferTimer: ReturnType<typeof setTimeout> | null = null;
    const flushAiBuffer = () => {
      bufferTimer = null;
      if (bufferedForAi) {
        appendTerminalBuffer(node.id, bufferedForAi);
        bufferedForAi = "";
      }
    };
    const pushToAiBuffer = (text: string) => {
      bufferedForAi += text;
      if (!bufferTimer) bufferTimer = setTimeout(flushAiBuffer, 250);
    };

    const setupPty = async () => {
      await checkpointBeforeSwitch.current;
      if (disposed) return;
      // Chunks that arrive while the session is being (re)attached are held back, then filtered against
      // the replayed backlog so nothing is printed twice or lost.
      let ready = false;
      let skipBefore = 0;
      const held: { data: string; offset: number }[] = [];
      // A saved SSH password is typed once, when the server asks for it in a session that has just started
      let autoPassword: string | null = null;
      let autoUntil = 0;
      let promptTail = "";
      const answerPasswordPrompt = (text: string) => {
        if (!autoPassword) return;
        if (Date.now() > autoUntil) {
          autoPassword = null;
          return;
        }
        promptTail = (promptTail + text.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, "")).slice(-200);
        if (/password[^\r\n]*:\s*$/i.test(promptTail)) {
          const secret = autoPassword;
          autoPassword = null;
          sendToPty(`${secret}\r`);
        }
      };
      const deliver = (chunk: { data: string; offset: number; generation?: string }) => {
        if (disposed || (chunk.generation && generation && chunk.generation !== generation)) return;
        const end = chunk.offset + new TextEncoder().encode(chunk.data).length;
        if (end <= skipBefore) return;
        const data = chunk.offset < skipBefore ? replayAfter(chunk.data, end, skipBefore) : chunk.data;
        if (data === null) { setSessionError(t("No se pudo recuperar toda la salida de esta terminal")); return; }
        skipBefore = end;
        answerPasswordPrompt(chunk.data);
        writeOutput(data, end);
        pushToAiBuffer(chunk.data);
        notifier.onOutput(chunk.data);
        useRecorderStore.getState().output(node.id, chunk.data);
      };

      // Output the host produced but this view never received (its connection to the terminal host was lost or
      // replaced) is read back by offset. Live chunks wait meanwhile, so everything is written once and in order.
      let lastOutputAt = Date.now();
      let resyncing = false;
      const resync = async () => {
        if (!ready || resyncing || disposed || !generation) return;
        resyncing = true;
        ready = false;
        try {
          const chunk = await resyncPtySession(ptyId, skipBefore);
          if (chunk && !disposed && chunk.data) {
            if (chunk.reset) {
              skipBefore = Math.max(skipBefore, chunk.end);
              setSessionError(t("No se pudo recuperar toda la salida de esta terminal"));
            } else deliver({ data: chunk.data, offset: chunk.end - new TextEncoder().encode(chunk.data).length, generation });
          }
        } catch {
          // the next check tries again
        } finally {
          resyncing = false;
          ready = true;
          held.forEach(deliver);
          held.length = 0;
          if (pendingExit) deliverExit(pendingExit);
        }
      };

      const offOutput = await onPtyOutput((payload) => {
        if (payload.id !== ptyId) return;
        lastOutputAt = Date.now();
        if (!ready) held.push(payload);
        else if (skipBefore > 0 && payload.offset > skipBefore && (!payload.generation || payload.generation === generation)) {
          // a gap: some output never arrived
          held.push(payload);
          void resync();
        } else deliver(payload);
      });
      let pendingExit: { id: string; generation?: string } | undefined;
      let exitShown = false;
      const deliverExit = (payload: { id: string; generation?: string }) => {
        if (payload.id !== ptyId || disposed || (payload.generation && generation && payload.generation !== generation)) return;
        if (exitShown) return;
        exitShown = true;
        setSessionState("exited");
        useTerminalAgentStore.getState().end(ptyId);
        notifier.onExit();
        term.writeln(
          "\r\n\x1b[2m[Sesión terminada — usa ↻ para iniciar una nueva]\x1b[0m"
        );
      };
      const offExit = await onPtyExit((payload) => {
        if (payload.id !== ptyId || disposed) return;
        if (!ready) pendingExit = payload;
        else deliverExit(payload);
      });
      const offHost = await onPtyHostChange((change) => {
        if (disposed || !ready || !generation) return;
        if (change === "reconnected") void resync();
        else deliverExit({ id: ptyId, generation });
      });
      if (disposed) {
        offOutput();
        offExit();
        offHost();
        return;
      }
      unlistenOutput = offOutput;
      unlistenExit = offExit;
      unlistenHost = offHost;
      armOutputWatch = () => {
        if (outputWatchTimer || disposed) return;
        const armedAt = Date.now();
        outputWatchTimer = setTimeout(() => {
          outputWatchTimer = null;
          if (lastOutputAt < armedAt) void resync();
        }, 3000);
      };
      // A quiet terminal is checked now and then too: a stream that died while nobody typed is noticed.
      outputCheckTimer = setInterval(() => {
        if (!exitShown && Date.now() - lastOutputAt > 15_000) void resync();
      }, 15_000);

      if (shell.startsWith("ssh:")) {
        const saved = useSshStore.getState().connections.find((c) => c.hasPassword && sshShell(c) === shell);
        if (saved) {
          autoPassword = await sshSecretGet(saved.id).catch(() => null);
          autoUntil = Date.now() + 45_000;
        }
      }

      try {
        setSessionState("starting");
        setSessionError("");
        const checkpoint = await loadTerminalCheckpoint(ptyId).catch(() => undefined);
        if (disposed) return;
        if (checkpoint && checkpoint.shell === shell) term.resize(checkpoint.cols, checkpoint.rows);
        else { restoring = false; fitAndSyncPty(false); restoring = true; }
        // a pane that ran before but whose shell is gone (the computer restarted): reopen its agent's conversation
        const restart = planRestart({ hadSession: !!checkpoint, lastAgent: latestNode.current.config.lastAgent, initCommand: node.config.initCommand });
        const adminMode = Boolean(latestNode.current.config.admin);
        const allowAdminPrompt = adminMode && (adminPromptRef.current || consumePendingAdminPrompt(ptyId));
        if (allowAdminPrompt) adminPromptRef.current = true;
        let info;
        try {
          info = await spawnPtySession({
            id: ptyId,
            shell,
            cwd,
            cols: term.cols || 90,
            rows: term.rows || 26,
            initCmd: restart.initCommand,
            resumeOffset: checkpoint?.shell === shell && checkpoint.generation ? checkpoint.offset : undefined,
            resumeGeneration: checkpoint?.shell === shell ? checkpoint.generation : undefined,
            startupScript: integrationCommand(shell) ?? undefined,
            persistent: true,
            admin: adminMode || undefined,
            allowAdminPrompt,
            env: await terminalEnvFor(ptyId).catch(() => undefined),
          });
        } finally {
          if (!disposed) adminPromptRef.current = false;
        }
        if (disposed) return;
        ptySpawned = true;
        suppressTerminalReplies = info.reattached;
        if (!info.reattached && restart.offer) setResumeOffer(restart.offer);
        if (info.reattached) initCommandPending = false;
        generation = info.generation ?? "";
        setSessionState("running");
        // a fresh pane launched with an agent shows its icon right away; a reattached pane recovers whatever is live
        if (node.config.initCommand && !info.reattached) useTerminalAgentStore.getState().observe(ptyId, node.config.initCommand);
        setCwd(info.cwd);
        // Reattached to a session that already ran: whatever it printed back then is not a prompt for now
        if (info.backlog) autoPassword = null;
        let replay = info.backlog;
        if (info.reattached && info.cols && info.rows) term.resize(info.cols, info.rows);
        let restoredViewport: number | undefined;
        if (checkpoint && generation && checkpoint.generation === generation && checkpoint.shell === shell && info.reattached) {
          const delta = info.backlog_reset ? null : replayAfter(info.backlog, info.backlog_end, checkpoint.offset);
          if (delta !== null) {
            term.resize(checkpoint.cols, checkpoint.rows);
            await parseReplay(checkpoint.ansi);
            if (disposed) return;
            replay = delta;
            restoredViewport = checkpoint.viewport;
            if (checkpoint.integration) { shellController.restore(checkpoint.integration); syncIntegration(); }
          } else setSessionError(t("No se pudo recuperar toda la salida de esta terminal"));
        }
        await parseReplay(replay, info.backlog_end);
        if (disposed) return;
        term.write("", () => {
          if (disposed) return;
          restoring = false;
          if (!useTerminalAgentStore.getState().sessions[ptyId]) {
            const recovered = recoverTerminalAgent(term.buffer, node.config.initCommand, latestNode.current.title);
            if (recovered) useTerminalAgentStore.getState().observe(ptyId, recovered.id);
          }
          fitAndSyncPty(true);
          if (restoredViewport !== undefined) term.scrollToLine(restoredViewport);
          scheduleCheckpoint();
        });
        if (!info.reattached && !info.startup_script_applied && !node.config.initCommand && (shell === "git-bash" || shell === "bash")) {
          const script = integrationCommand(shell);
          if (script) void writePtyData(ptyId, `${script}\r`).catch((error) => setSessionError(String(error)));
        }
        pushToAiBuffer(info.backlog.slice(-6000));
        skipBefore = info.backlog_end;
        setTimeout(() => fitAndSyncPty(true), 60);
        setTimeout(() => fitAndSyncPty(true), 200);
      } catch (err) {
        if (!disposed) { restoring = false; setSessionState("error"); setSessionError(String(err)); term.writeln(`[Error iniciando PTY]: ${String(err)}`); }
      }

      ready = true;
      held.forEach(deliver);
      held.length = 0;
      if (pendingExit) deliverExit(pendingExit);

      if (!isTauriEnvironment() && !disposed) {
        if (presentation === "terminal") {
          term.writeln(`\x1b[2m${t("Vista previa · Abre la aplicación de escritorio para usar el shell")}\x1b[0m\r\n`);
        } else {
        term.writeln(
          "╔════════════════════════════════════════════════════════════╗"
        );
        term.writeln(
          "║  Vista previa en el navegador                              ║"
        );
        term.writeln(
          "╚════════════════════════════════════════════════════════════╝"
        );
        term.writeln(`Directorio activo: ${cwd} | Shell: ${shell}`);
        term.writeln(
          "Abre la app de escritorio (pnpm tauri dev) para usar una terminal real.\r\n"
        );
        }
        term.write(`Maquina ${cwd} > `);
      }
    };

    setupPty();

    let bufferCheckTimer: ReturnType<typeof setTimeout> | null = null;
    const bufferChangeDisposable = term.buffer.onBufferChange((activeBuf) => {
      if (disposed || restoring) return;
      if (bufferCheckTimer) clearTimeout(bufferCheckTimer);
      if (activeBuf.type === "alternate") {
        // A full-screen TUI just opened: recover its agent from the live screen/prompt if input didn't already catch it
        bufferCheckTimer = setTimeout(() => {
          bufferCheckTimer = null;
          if (disposed || restoring || term.buffer.active.type !== "alternate") return;
          const detected = recoverTerminalAgent(term.buffer, undefined, latestNode.current.title);
          if (detected) useTerminalAgentStore.getState().observe(ptyId, detected.id);
        }, 250);
      } else {
        // Left alternate screen (e.g. closed Claude in CMD/WSL without OSC 133): clear stale agent once at an idle prompt
        bufferCheckTimer = setTimeout(() => {
          bufferCheckTimer = null;
          if (disposed || restoring || term.buffer.active.type !== "normal") return;
          const buf = term.buffer.normal;
          const end = Math.min(buf.length - 1, buf.baseY + buf.cursorY);
          for (let y = end; y >= Math.max(0, end - 3); y--) {
            const line = buf.getLine(y)?.translateToString(true) ?? "";
            if (!line.trim()) continue;
            if (extractShellPromptCommand(line) === "") {
              useTerminalAgentStore.getState().end(ptyId);
              if (latestNode.current.config.initCommand && identifyTerminalAgent(latestNode.current.config.initCommand)) {
                onConfigChange?.(ptyId, { initCommand: undefined });
              }
              if (latestNode.current.title && identifyTerminalAgent(latestNode.current.title, true)) {
                onTitleChange?.(ptyId, "Terminal");
              }
            }
            break;
          }
        }, 180);
      }
    });

    const dataDisposable = term.onData((data) => {
      const hadAgentSession = Boolean(useTerminalAgentStore.getState().sessions[ptyId]);
      const submitted = data === "\r" || data === "\n" || ((data.includes("\r") || data.includes("\n")) && !data.startsWith("\x1b["));
      if (submitted || data === "\x03") {
        if (submitted) {
          const input = promptStart ? readPromptInput(term, promptStart.marker, promptStart.x) : null;
          const oscCommand = input ? (input.shellSuggests ? input.before : input.before + input.after).trim() : "";
          const normalPromptCmd = (() => {
            if (oscCommand || term.buffer.active.type !== "normal") return null;
            const buf = term.buffer.active;
            const line = buf.getLine(buf.baseY + buf.cursorY)?.translateToString(true) ?? "";
            return extractShellPromptCommand(line);
          })();
          const pastedCmd = data !== "\r" && data !== "\n"
            ? data.replace(/^\x1b\[200~|\x1b\[201~$/g, "").split(/[\r\n]/)[0]?.trim() ?? ""
            : "";
          const fallbackCmd = (pastedCmd || typedInput).trim();
          const command = oscCommand || normalPromptCmd || (!hadAgentSession && term.buffer.active.type === "normal" ? fallbackCmd : "");
          if (command) {
            recordTerminalCommand(command);
            useTerminalAgentStore.getState().observe(ptyId, command);
          }
        }
        if (hadAgentSession) notifier.onInput(data);
        typedInput = "";
        clearPromptStart();
        scheduleGhost();
      } else {
        if (hadAgentSession) notifier.onInput(data);
        if (data === "\x7f" || data === "\b") {
          typedInput = typedInput.slice(0, -1);
        } else if (data === "\x15" || data.startsWith("\x1b")) {
          typedInput = "";
        } else if (term.buffer.active.type === "normal" && !/[\x00-\x1f\x7f]/.test(data)) {
          typedInput = (typedInput + data).slice(-500);
        }
      }
      if (isTauriEnvironment()) {
        if (ptySpawned && (!restoring || !suppressTerminalReplies)) {
          const previousPhase = shellController.state.phase;
          if (previousPhase === "prompt" && !data.startsWith("\x1b")) shellController.state.phase = "direct";
          shellController.directInput(data);
          if (previousPhase !== shellController.state.phase) syncIntegration();
          sendToPty(data);
          armOutputWatch();
        }
      } else {
        if (data === "\r") {
          term.write("\r\n");
          const cmd = simBuffer.trim();
          appendTerminalBuffer(node.id, `> ${cmd}\n`);
          if (cmd === "cls" || cmd === "clear") {
            term.clear();
          } else if (cmd === "help") {
            term.writeln(
              "Comandos disponibles en preview: help, status, ls, git status, clear"
            );
          } else if (cmd) {
            term.writeln(`[Simulado] Ejecutado: ${cmd}`);
          }
          simBuffer = "";
          term.write(`Maquina ${cwd} > `);
        } else if (data === "\u007F") {
          if (simBuffer.length > 0) {
            simBuffer = simBuffer.slice(0, -1);
            term.write("\b \b");
          }
        } else {
          simBuffer += data;
          term.write(data);
        }
      }
    });

    const resizeObserver = new ResizeObserver(scheduleFit);

    resizeObserver.observe(containerRef.current);

    return () => {
      disposed = true;
      unregisterCheckpoint();
      if (checkpointTimer) clearTimeout(checkpointTimer);
      document.removeEventListener("visibilitychange", checkpointOnHide);
      scrollDisposable.dispose();
      titleDisposable.dispose();
      osc7501Disposable.dispose();
      oscDisposable.dispose();
      cwdDisposable.dispose();
      removeFileLinks();
      paneExtras.dispose();
      if (extrasRef.current === paneExtras) { extrasRef.current = null; setExtras(null); }
      ghostDisposables.forEach((d) => d.dispose());
      if (ghostFrame) cancelAnimationFrame(ghostFrame);
      clearPromptStart();
      ghostTextRef.current = "";
      blockMarkerRef.current?.dispose();
      blockMarkerRef.current = undefined;
      if (integrationRef.current === shellController) integrationRef.current = null;
      const precedingCheckpoint = checkpointBeforeSwitch.current;
      const closingCheckpoint = precedingCheckpoint.then(() => new Promise<void>((resolve) => {
        term.write("", () => {
          void Promise.resolve().then(persistCheckpoint).catch((error) => setSessionError(String(error))).finally(resolve);
        });
      }));
      checkpointBeforeSwitch.current = closingCheckpoint;
      term.options.disableStdin = true;
      clearTimeout(fitTimer);
      liftCurtain();
      if (resizeTimer) clearTimeout(resizeTimer);
      if (bufferTimer) clearTimeout(bufferTimer);
      if (bufferCheckTimer) clearTimeout(bufferCheckTimer);
      flushAiBuffer();
      resizeObserver.disconnect();
      bufferChangeDisposable.dispose();
      dataDisposable.dispose();
      unlistenOutput?.();
      unlistenExit?.();
      unlistenHost?.();
      if (outputWatchTimer) clearTimeout(outputWatchTimer);
      if (outputCheckTimer) clearInterval(outputCheckTimer);
      notifier.dispose();
      // The shell keeps running in Rust on purpose (see ptyId); only the view is torn down.
      const releaseGpu = releaseGpuRef.current;
      releaseGpuRef.current = null;
      // xterm's viewport schedules an animation frame that touches the renderer: disposing before it runs makes it
      // throw ("reading 'dimensions'"). Let it run first.
      void closingCheckpoint.then(() => requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          releaseGpu?.();
          runtime.dispose();
        })
      ));
      termRef.current = null;
      outputSearchRef.current?.dispose();
      outputSearchRef.current = null;
      fitAddonRef.current = null;
    };
    };
    void Promise.resolve().then(mount).then((dispose) => {
      if (cancelled) dispose?.();
      else teardown = dispose;
    }).catch((error) => { if (!cancelled) setSessionError(String(error)); });
    return () => { cancelled = true; teardown?.(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ptyId, shell, isAdmin, restartKey]);

  // Live update xterm.js theme, font, cursor y scrollback without restarting PTY
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    const currentTheme = useSettingsStore.getState().getActiveTheme();
    const currentMode = useSettingsStore.getState().getResolvedMode();

    term.options.allowTransparency = true;
    term.options.theme = buildXtermTheme(
      currentTheme,
      currentMode,
      effectiveAlpha
    );
    term.options.minimumContrastRatio = currentMode === "light" || hasWallpaper ? 4.5 : 1;
    term.options.fontSize = effectiveFontSize;
    term.options.fontFamily = terminalFontFamily;
    term.options.fontWeight = terminalFontWeight;
    term.options.cursorBlink = terminalCursorBlink;
    term.options.cursorStyle = terminalCursorStyle;
    term.options.letterSpacing = terminalLetterSpacing;
    term.options.scrollback = terminalScrollback;

    fitAndSyncPtyRef.current(true);
    let cancelled = false;
    void document.fonts.load(`${terminalFontWeight} ${effectiveFontSize}px ${terminalFontFamily}`).then(() => {
      if (cancelled || termRef.current !== term) return;
      if (typeof term.clearTextureAtlas === "function") term.clearTextureAtlas();
      term.refresh(0, term.rows - 1);
      fitAndSyncPtyRef.current(true);
    }).catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [
    themeId,
    themePref,
    customThemes,
    hasWallpaper,
    effectiveAlpha,
    effectiveFontSize,
    terminalFontFamily,
    terminalFontWeight,
    terminalCursorBlink,
    terminalCursorStyle,
    terminalLetterSpacing,
    terminalScrollback,
    ptyId,
  ]);

  // Refit and notify ConPTY whenever layout mode, tiling preset, or card dimensions change
  useEffect(() => {
    fitAndSyncPtyRef.current(true);
    const raf = requestAnimationFrame(() => fitAndSyncPtyRef.current(true));
    const timer = setTimeout(() => fitAndSyncPtyRef.current(true), 120);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(timer);
    };
  }, [
    layoutMode,
    tilingPreset,
    node.width,
    node.height,
    node.maximized,
    node.tilingColSpan,
    node.tilingHeight,
    searchOpen,
  ]);

  // Ctrl + Wheel inside the terminal zooms the terminal font instead of the spatial canvas
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      if (!e.deltaY) return;
      e.preventDefault();
      e.stopPropagation();
      const cur =
        useWorkspaceStore
          .getState()
          .getActiveWorkspace()
          .nodes.find((n) => n.id === node.id)?.config.terminalFontSize ??
        latestNode.current.config.terminalFontSize ??
        useSettingsStore.getState().terminalFontSize;
      const delta = e.deltaY < 0 ? 1 : -1;
      const next = Math.max(9, cur + delta);
      setZoomFeedback({ fontSize: next });
      if (next === cur) return;
      updateNodeConfig(node.id, { terminalFontSize: next });
      if (termRef.current) {
        termRef.current.options.fontSize = next;
        fitAndSyncPtyRef.current(true);
      }
    };
    // Capture phase: TUIs that turn on mouse tracking (Claude Code, Codex, opencode…) make xterm swallow the
    // wheel before it bubbles up here, so Ctrl+wheel never reached this handler inside them.
    el.addEventListener("wheel", onWheel, { passive: false, capture: true });
    return () => el.removeEventListener("wheel", onWheel, { capture: true });
  }, [node.id, updateNodeConfig]);

  useEffect(() => {
    if (!dispatchedCommand) return;
    if (!dispatchedCommand.targetNodeId && !inputActive) { handledCommandNonce.current = dispatchedCommand.nonce; return; }
    if (dispatchedCommand.nonce === handledCommandNonce.current) return;
    if (
      dispatchedCommand.targetNodeId &&
      dispatchedCommand.targetNodeId !== node.id
    ) {
      return;
    }
    handledCommandNonce.current = dispatchedCommand.nonce;
    if (isTauriEnvironment()) {
      sendToPty(`${dispatchedCommand.command}\r`);
    } else if (termRef.current) {
      termRef.current.writeln(dispatchedCommand.command);
      termRef.current.write(`${cwd} > `);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dispatchedCommand, node.id, inputActive]);

  useEffect(() => {
    if (!dispatchedTerminalInput) return;
    if (!dispatchedTerminalInput.targetNodeId && !inputActive) { handledInputNonce.current = dispatchedTerminalInput.nonce; return; }
    if (dispatchedTerminalInput.nonce === handledInputNonce.current) return;
    if (
      dispatchedTerminalInput.targetNodeId &&
      dispatchedTerminalInput.targetNodeId !== node.id
    ) {
      return;
    }
    handledInputNonce.current = dispatchedTerminalInput.nonce;
    const text = dispatchedTerminalInput.text;
    if (isTauriEnvironment()) {
      sendToPty(text);
    } else if (termRef.current) {
      termRef.current.write(text);
    }
    if (inputActive) termRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dispatchedTerminalInput, node.id, inputActive]);

  const insertPathIntoTerminal = (rawPath: string) => {
    // Dropped text goes straight to a live shell: never let it carry control characters (a newline would
    // execute it, an escape sequence could reprogram the terminal).
    // eslint-disable-next-line no-control-regex
    let formatted: string;
    try { formatted = quoteTerminalPath(rawPath, shell); }
    catch (error) { setSessionError(String(error)); return; }
    if (!formatted) return;
    if (isTauriEnvironment()) {
      sendToPty(formatted);
    } else if (termRef.current) {
      termRef.current.write(formatted);
    }
    termRef.current?.focus();
  };

  useEffect(() => {
    if (!isTauriEnvironment()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (payload.type === "leave") { setIsFileDragOver(false); return; }
      const scale = window.devicePixelRatio || 1;
      const target = document.elementFromPoint(payload.position.x / scale, payload.position.y / scale);
      const terminal = target?.closest("[data-terminal-node-id]");
      const ours = terminal?.getAttribute("data-terminal-node-id") === node.id;
      if (payload.type !== "drop") { setIsFileDragOver(ours); return; }
      setIsFileDragOver(false);
      if (!ours) return;
      try {
        const paths = payload.paths.map((path) => quoteTerminalPath(path, shell)).join("");
        if (paths) { sendToPty(paths); termRef.current?.focus(); }
      } catch (error) { setSessionError(String(error)); }
    }).then((off) => { if (disposed) off(); else unlisten = off; }).catch((error) => setSessionError(String(error)));
    return () => { disposed = true; unlisten?.(); };
    // The callback uses the PTY and shell belonging to this mounted terminal.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [node.id, ptyId, shell]);

  useEffect(() => {
    let alive = true;
    void listWslDistros().then((list) => alive && setDistros(list));
    return () => {
      alive = false;
    };
  }, []);

  const handleShellChange = async (nextShell: string) => {
    if (nextShell === shell) return;
    // A different shell means a different process: end the old session before the effect respawns
    try { await killPtySession(ptyId); }
    catch (error) { setSessionError(String(error)); return; }
    await removeTerminalCheckpoint(ptyId).catch(() => {});
    setShell(nextShell);
    updateNodeConfig(node.id, { shell: nextShell });
  };

  const handleRestart = async () => {
    try { await killPtySession(ptyId); }
    catch (error) { setSessionError(String(error)); return; }
    await removeTerminalCheckpoint(ptyId).catch(() => {});
    setRestartKey((k) => k + 1);
  };

  // A shell cannot be moved to another folder from outside: end it and start a new one there
  const handleCwdChange = async (nextCwd: string) => {
    if (!nextCwd || nextCwd === cwd) return;
    try { await killPtySession(ptyId); }
    catch (error) { setSessionError(String(error)); return; }
    await removeTerminalCheckpoint(ptyId).catch(() => {});
    setCwd(nextCwd);
    updateNodeConfig(node.id, { cwd: nextCwd });
    setRestartKey((k) => k + 1);
  };

  const toggleCwdPicker = () => {
    if (cwdPickerOpen) {
      setCwdPickerOpen(false);
      return;
    }
    setCwdAnchor(cwdBtnRef.current?.getBoundingClientRect() ?? null);
    setCwdPickerPath(null);
    setCwdPickerOpen(true);
  };

  const runQuickCommand = (cmd: string) => {
    if (isTauriEnvironment()) {
      // empty whatever is half typed first, or "echo hi" + "git status" would run as "echo higit status"
      sendToPty(`${clearLineKeys(shell)}${cmd}\r`);
    } else if (termRef.current) {
      termRef.current.writeln(cmd);
      termRef.current.write(`${cwd} > `);
    }
  };

  /** What the terminal shows now (screen and scrollback), as plain text: what was cleared is gone here too. */
  const readTerminalText = (): string => {
    const term = termRef.current;
    if (term) {
      const buffer = term.buffer.active;
      const from = Math.max(0, buffer.length - 400);
      const lines: string[] = [];
      for (let i = from; i < buffer.length; i++) lines.push(buffer.getLine(i)?.translateToString(true) ?? "");
      return terminalTextForAi(lines);
    }
    return terminalTextForAi(stripTerminalControl(useWorkspaceStore.getState().terminalBuffers[node.id] || "").split("\n"));
  };

  const clearScreen = () => {
    termRef.current?.clear();
    useWorkspaceStore.setState((s) => ({ terminalBuffers: { ...s.terminalBuffers, [node.id]: "" } }));
    // xterm.clear() only empties the view: ConPTY keeps its own screen and paints it back on the next resize.
    // Ask the shell itself to clear (Ctrl+L keeps what is typed; cmd.exe has no Ctrl+L, so its line is dropped).
    if (isTauriEnvironment() && sessionState === "running") {
      sendToPty(/^cmd/i.test(shell) ? "\x1bcls\r" : "\x0c");
    }
  };

  const sendBufferToAiAgent = () => {
    const text = readTerminalText() || t("Sin salida reciente en esta terminal.");
    const aiId = addNode("ai-agent", {
      title: "Depurador IA",
      x: node.x + node.width + 30,
      y: node.y,
      config: {
        agentMode: "api",
        ...defaultChatConfig(useSettingsStore.getState().providers),
        chatHistory: [],
      },
    });
    addConnection(node.id, aiId, "Salida de terminal");
    // the new chat picks this up when it mounts and sends it at once
    useWorkspaceStore
      .getState()
      .dispatchTextToAi(`${t("Analiza la siguiente salida de mi terminal ({shell} en {cwd}):", { shell, cwd })}\n\`\`\`txt\n${text}\n\`\`\``, true, aiId);
  };

  return (
    <div
      data-terminal-node-id={node.id}
      data-terminal-presentation={presentation}
      onPasteCapture={(event) => {
        if (event.target instanceof HTMLElement && event.target.closest("textarea:not(.xterm-helper-textarea), input")) return;
        // a picture pasted from the context menu or the system: saved to a file, its path pasted
        const picture = Array.from(event.clipboardData.files).find((file) => file.type.startsWith("image/"));
        if (picture && !event.clipboardData.getData("text/plain")) {
          event.preventDefault(); event.stopPropagation();
          void pasteImage(picture);
          return;
        }
        const text = event.clipboardData.getData("text/plain");
        if (/[\r\n]/.test(text) && !termRef.current?.modes.bracketedPasteMode) {
          event.preventDefault(); event.stopPropagation(); setPendingPaste(text);
        }
      }}
      onDragOver={(e) => {
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = "copy";
        if (!isFileDragOver) setIsFileDragOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) {
          setIsFileDragOver(false);
        }
      }}
      onDrop={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setIsFileDragOver(false);
        const customPath =
          e.dataTransfer.getData("application/x-maquina-filepath") ||
          e.dataTransfer.getData("text/plain").split(/\r?\n/)[0];
        if (customPath) {
          insertPathIntoTerminal(customPath.trim());
          return;
        }
        if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
          const paths: string[] = [];
          for (let i = 0; i < e.dataTransfer.files.length; i++) {
            const file = e.dataTransfer.files[i] as File & { path?: string };
            if (file.path) paths.push(file.path);
            else if (file.name) paths.push(file.name);
          }
          if (paths.length > 0) {
            for (const p of paths) insertPathIntoTerminal(p);
          }
        }
      }}
      className={`relative flex flex-col flex-1 min-h-0 h-full w-full overflow-hidden bg-black text-white ${
        isFileDragOver ? "ring-1 ring-inset ring-white/40" : ""
      }`}
    >
      <div
        className={presentation === "terminal" ? "terminal-controls" : undefined}
        onContextMenu={presentation === "terminal" && onContextMenu ? (e) => {
          e.preventDefault();
          e.stopPropagation();
          onContextMenu(e);
        } : undefined}
      >
      {paneHeader}
      {presentation === "terminal" && zoomFeedback && <span role="status" aria-live="polite" className="terminal-zoom-indicator">{Math.round(zoomFeedback.fontSize / terminalFontSize * 100)}% · {zoomFeedback.fontSize}px</span>}
      <div ref={toolsRef} className={presentation === "terminal" ? "terminal-surface-menu" : undefined} onKeyDown={(event) => { if (event.key === "Escape" && toolsOpen) { event.stopPropagation(); setToolsOpen(false); } }}>
      {presentation === "terminal" && <button className="terminal-surface-menu-toggle" aria-label={t("Herramientas de terminal")} title={t("Herramientas de terminal")} aria-expanded={toolsOpen} onClick={() => setToolsOpen(!toolsOpen)}><Ellipsis size={14} /></button>}
      {(presentation !== "terminal" || toolsOpen) && <Toolbar className={presentation === "terminal" ? "terminal-surface-toolbar" : ""}>
        {presentation !== "terminal" && zoomFeedback && <span role="status" aria-live="polite" className="terminal-zoom-indicator">{Math.round(zoomFeedback.fontSize / terminalFontSize * 100)}% · {zoomFeedback.fontSize}px</span>}
        <div className="flex items-center gap-2 min-w-0">
          <span ref={shellWrapRef} className="inline-flex">
            <MiniSelect
              value={shell}
              options={shellOptions}
              listWidth="auto"
              onChange={(e) => {
                if (e.target.value === NEW_SSH) {
                  setSshAnchor(shellWrapRef.current?.getBoundingClientRect() ?? null);
                } else {
                  void handleShellChange(e.target.value);
                }
              }}
              aria-label="Shell"
            />
          </span>

          <button
            ref={cwdBtnRef}
            type="button"
            onClick={toggleCwdPicker}
            aria-expanded={cwdPickerOpen}
            title={`${cwd}\nClic para abrir la terminal en otra carpeta`}
            className={`hidden sm:flex items-center gap-1.5 min-w-0 h-6 px-1.5 -mx-0.5 rounded font-mono text-[11px] cursor-pointer hover:bg-neutral-900 hover:text-white ${
              cwdPickerOpen ? "bg-neutral-900 text-white" : "text-neutral-500"
            }`}
          >
            <FolderOpen className="w-3 h-3 shrink-0" />
            <span className="truncate">{cwd}</span>
          </button>
        </div>

        <div className="flex items-center gap-0.5 shrink-0">
          <ToolButton active={!!node.config.terminalCommandInput} onClick={() => updateNodeConfig(node.id, { terminalCommandInput: !node.config.terminalCommandInput })} icon={<Keyboard className="w-3.5 h-3.5" />} title="Entrada de comandos" />
          {node.config.terminalFontSize !== undefined &&
            node.config.terminalFontSize !== terminalFontSize && (
              <ToolButton
                mono
                onClick={() =>
                  updateNodeConfig(node.id, { terminalFontSize: undefined })
                }
                title={shortcutTitle("Restablecer letra de terminal", "terminalFontReset")}
              >
                {effectiveFontSize}px
              </ToolButton>
            )}
          {presentation !== "terminal" && <ToolButton mono onClick={() => runQuickCommand("git status")} title="Ejecutar git status">
            git status
          </ToolButton>}
          <ToolButton
            onClick={sendBufferToAiAgent}
            icon={<Sparkles className="w-3.5 h-3.5" />}
            title="Enviar la salida reciente a un agente IA"
          />
          <Divider className="mx-1" />
          {presentation !== "terminal" && <ToolButton
            active={searchOpen}
            onClick={() => searchOpen ? closeOutputSearch() : openOutputSearch()}
            icon={<Search className="w-3.5 h-3.5" />}
            title={shortcutTitle("Buscar en la salida", "terminalSearch")}
          />}
          <ToolButton
            onClick={clearScreen}
            icon={<Trash2 className="w-3.5 h-3.5" />}
            title="Limpiar pantalla"
          />
          <ToolButton
            onClick={handleRestart}
            icon={<RotateCcw className="w-3.5 h-3.5" />}
            title="Reiniciar la sesión"
          />
        </div>
      </Toolbar>}
      </div>
      </div>

      {pendingPaste !== null && <Modal title={t("Pegar varias líneas")} onClose={() => setPendingPaste(null)} footer={<><Button onClick={() => setPendingPaste(null)}>{t("Cancelar")}</Button><Button variant="primary" onClick={() => { termRef.current?.paste(pendingPaste); setPendingPaste(null); termRef.current?.focus(); }}>{t("Pegar")}</Button></>}>
        <p className="text-sm">{t("El shell puede ejecutar estas líneas al pegarlas.")}</p><pre className="max-h-48 overflow-auto whitespace-pre-wrap text-xs">{pendingPaste.slice(0, 4000)}</pre>
      </Modal>}

      {resumeOffer && <div role="status" className="terminal-resume-offer">
        <span>{t("{agent} estaba abierto aquí antes de reiniciar.", { agent: identifyTerminalAgent(resumeOffer.command)?.name ?? resumeOffer.agentId })}</span>
        <button type="button" className="is-primary" onClick={() => { sendToPty(`${resumeOffer.command}\r`); setResumeOffer(null); termRef.current?.focus(); }}>{t("Reanudar conversación")}</button>
        <button type="button" onClick={() => { setResumeOffer(null); onConfigChange?.(node.id, { lastAgent: undefined }); }}>{t("Descartar")}</button>
      </div>}
      {sessionError && <div role="status" className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 text-xs border-b" style={{ color: "var(--foreground)", background: "var(--muted)", borderColor: "var(--border)" }}>
        <span>{sessionError}</span>
        {isAdmin && sessionState === "error" && (
          <div className="flex items-center gap-1.5 shrink-0">
            <button type="button" className="px-2 py-0.5 rounded border text-[11px] font-medium cursor-pointer" style={{ borderColor: "var(--tint)", color: "var(--foreground)" }}
              onClick={() => { markPendingAdminPrompt(ptyId); setSessionError(""); setRestartKey((k) => k + 1); }}>
              {t("Reintentar como administrador")}
            </button>
            <button type="button" className="px-2 py-0.5 rounded border text-[11px] cursor-pointer" style={{ borderColor: "var(--border)", color: "var(--muted-foreground)" }}
              onClick={() => { setSessionError(""); updateNodeConfig(node.id, { admin: undefined }); }}>
              {t("Abrir como terminal normal")}
            </button>
          </div>
        )}
      </div>}

      {sshAnchor && (
        <SshManager
          anchor={sshAnchor}
          placement="below"
          adding={sshConnections.length === 0}
          onClose={() => setSshAnchor(null)}
          onPick={(c) => void handleShellChange(sshShell(c))}
        />
      )}

      <DirectoryPickerModal
        open={cwdPickerOpen}
        initialPath={cwdPickerPath ?? cwd}
        anchor={cwdAnchor}
        placement={presentation === "terminal" ? "above" : "below"}
        ignoreEl={cwdBtnRef.current}
        onSelect={handleCwdChange}
        onClose={() => setCwdPickerOpen(false)}
      />

      {searchOpen && presentation !== "terminal" && (
        <div className="flex items-center gap-2 px-3 h-8 bg-neutral-950 border-b border-neutral-800 text-xs">
          <Search className="w-3.5 h-3.5 text-neutral-500" />
          <input
            ref={searchInputRef}
            aria-label={t("Buscar en la salida")}
            type="text"
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              searchOutput(e.target.value, false, true);
            }}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") {
                e.preventDefault();
                searchOutput(searchQuery, e.shiftKey);
              } else if (e.key === "Escape") {
                closeOutputSearch();
              }
            }}
            placeholder="Buscar en la salida · Enter para el siguiente"
            className="flex-1 min-w-0 bg-transparent text-white focus:outline-none text-xs placeholder:text-neutral-600"
            autoFocus
          />
          <span role="status" className="shrink-0 text-xs" style={{ color: "var(--muted-foreground)" }}>{searchFound === false ? t("Sin coincidencias") : searchPosition.count ? `${searchPosition.index + 1}/${searchPosition.count}` : ""}</span>
          <button type="button" title={t("Coincidencia anterior")} aria-label={t("Coincidencia anterior")} disabled={!searchQuery} onClick={() => searchOutput(searchQuery, true)}>↑</button>
          <button type="button" title={t("Coincidencia siguiente")} aria-label={t("Coincidencia siguiente")} disabled={!searchQuery} onClick={() => searchOutput(searchQuery)}>↓</button>
          <button type="button" title={t("Cerrar búsqueda")} aria-label={t("Cerrar búsqueda")} onClick={closeOutputSearch}>×</button>
        </div>
      )}

      {/* Xterm Viewport */}
      <div
        ref={containerRef}
        className="flex-1 min-h-0 w-full overflow-hidden bg-black"
        onMouseDown={(e) => e.stopPropagation()}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          if (onContextMenu && (!node.config.sendRightClicksToPane || e.shiftKey)) {
            onContextMenu(e);
            return;
          }
          // Windows Terminal behaviour when right-clicks are sent to the pane (or in widget mode):
          // if mouse tracking is active, the terminal emulator already forwarded the mouse press/release;
          // otherwise right click copies the selection or pastes when nothing is selected.
          if (node.config.sendRightClicksToPane && termRef.current?.modes.mouseTrackingMode && termRef.current.modes.mouseTrackingMode !== "none") {
            return;
          }
          if (termRef.current?.hasSelection()) copySelection();
          else pasteFromClipboard();
        }}
      />
      {ghost && (
        <span
          aria-hidden
          className="terminal-ghost-suggestion"
          style={{
            left: ghost.left,
            top: ghost.top,
            maxWidth: ghost.width,
            height: ghost.height,
            lineHeight: `${ghost.height}px`,
            fontFamily: terminalFontFamily,
            fontSize: effectiveFontSize,
            letterSpacing: terminalLetterSpacing,
            color: termRef.current?.options.theme?.foreground,
          }}
        >
          {ghost.text}
        </span>
      )}
      {extras && <TerminalExtrasLayer extras={extras} container={containerRef.current} fontFamily={terminalFontFamily} fontSize={effectiveFontSize} />}
      {node.config.terminalCommandInput && integration.blocks.length > 0 && <div className="shrink-0 border-t text-xs" style={{ borderColor: "var(--border)", background: "var(--card)", color: "var(--foreground)" }}>
        <button className="w-full flex justify-between px-3 py-1.5 text-left" onClick={() => setShowBlocks(!showBlocks)} aria-expanded={showBlocks}><span>{t("Historial de comandos")} · {integration.blocks.length}</span><span>{showBlocks ? "−" : "+"}</span></button>
        {showBlocks && <div className="max-h-44 overflow-auto">{[...integration.blocks].reverse().map((block) => <details key={block.id} className="px-3 py-1.5 border-t" style={{ borderColor: "var(--border)" }}>
          <summary className="cursor-pointer font-mono truncate">{block.finishedAt === undefined ? "◌" : block.exitCode === 0 ? "✓" : "·"} {block.command} {block.finishedAt !== undefined && <span style={{ color: "var(--muted-foreground)" }}> · {((block.finishedAt - block.startedAt) / 1000).toFixed(1)}s · {block.exitCode ?? "—"}</span>}</summary>
          <div className="flex gap-3 py-2"><button onClick={() => void navigator.clipboard.writeText(block.command).catch((error) => setSessionError(String(error)))}>{t("Copiar comando")}</button><button disabled={!block.output} onClick={() => void navigator.clipboard.writeText(block.output ?? "").catch((error) => setSessionError(String(error)))}>{t("Copiar salida")}</button><button disabled={integration.phase !== "prompt"} onClick={() => setComposerDraft({ command: block.command, nonce: Date.now() })}>{t("Reutilizar comando")}</button></div>
          {block.output && <pre className="max-h-36 overflow-auto whitespace-pre-wrap text-[11px]">{block.output}</pre>}
        </details>)}</div>}
      </div>}
      {node.config.terminalCommandInput && <CommandComposer phase={integration.phase} draftCommand={composerDraft} disabled={sessionState !== "running"} onSubmit={(command) => {
        const controller = integrationRef.current;
        if (!controller?.submit(command) || !termRef.current) return;
        useTerminalAgentStore.getState().observe(ptyId, command);
        blockMarkerRef.current?.dispose();
        blockMarkerRef.current = termRef.current.registerMarker(0);
        setIntegration({ ...controller.state, blocks: [...controller.state.blocks] });
        termRef.current.paste(command);
        sendToPty("\r");
        termRef.current.focus();
      }} />}
      {sessionState !== "running" && <div role="status" className="shrink-0 flex items-center justify-between px-3 py-1 text-[10px] border-t" style={{ color: "var(--muted-foreground)", borderColor: "var(--border)", background: "var(--background)" }}>
        <span>{t(sessionState === "starting" ? "Conectando terminal…" : sessionState === "exited" ? "Sesión terminada" : "Error de terminal")}</span>
        <span>UTF-8 · {effectiveFontSize}px · {terminalRenderer === "dom" ? "DOM" : "WebGL"}</span>
      </div>}
    </div>
  );
};
