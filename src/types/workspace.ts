export type WidgetType =
  | "terminal"
  | "files"
  | "browser"
  | "git"
  | "ai-agent"
  | "agent-chat"
  | "flowchart"
  | "notes"
  | "plugin"
  | "clock"
  | "calendar"
  | "quota"
  | "tasks"
  | "system"
  | "ports"
  | "toolbox"
  | "launcher"
  | "macropad"
  | "airplay"
  | "android"
  | "appimage";

export type LayoutMode = "canvas" | "tiling";

export type TilingPreset =
  | "grid-2x2"
  | "split-h"
  | "split-v"
  | "ide-3pane"
  | "focus-left";

export type NodeAccentColor =
  | "cyan"
  | "violet"
  | "emerald"
  | "amber"
  | "rose"
  | "sky";

export type WorkspaceIconId =
  | "layers"
  | "terminal"
  | "code"
  | "cpu"
  | "globe"
  | "git"
  | "database"
  | "flame"
  | "zap"
  | "rocket"
  | "shield"
  | "box"
  | "sparkles"
  | "folder"
  | "server"
  | "gamepad"
  | "bot" | "brain" | "circuit-board" | "workflow" | "network"
  | "cloud" | "hard-drive" | "container" | "boxes" | "plug"
  | "cable" | "wifi" | "monitor" | "laptop" | "smartphone"
  | "keyboard" | "mouse" | "headphones" | "mic" | "camera"
  | "video" | "image" | "music" | "palette" | "paintbrush"
  | "pen-tool" | "compass" | "map" | "map-pin" | "navigation"
  | "search" | "scan-eye" | "bug" | "flask" | "wrench"
  | "hammer" | "settings" | "sliders" | "lock" | "key"
  | "fingerprint" | "eye" | "heart" | "star" | "trophy"
  | "flag" | "target" | "file-code" | "file-text" | "book"
  | `cli-${WorkspaceCliIconId}`
  | `crypto-${WorkspaceCryptoIconId}`
  | `linux-${WorkspaceLinuxDistroIconId}`
  | `custom:${string}`;

/** Local SVG marks available to both spaces and terminal tabs. */
export type WorkspaceCliIconId =
  | "codex" | "claude" | "clawd" | "pi" | "opencode" | "gemini"
  | "deepseek-harness" | "qwen" | "copilot" | "cursor" | "cline"
  | "continue" | "kilo" | "amp" | "crush" | "aider"
  | "goose" | "openhands" | "openclaw" | "mistral" | "kimi"
  | "kiro" | "antigravity" | "grok" | "hermes" | "nanobot"
  | "interpreter" | "ollama" | "lmstudio" | "gh";

export type WorkspaceCryptoIconId = import("../lib/cryptoIconCatalog.ts").WorkspaceCryptoIconId;

export type WorkspaceLinuxDistroIconId = import("../lib/linuxDistroIconCatalog.ts").WorkspaceLinuxDistroIconId;

export interface FlowchartBox {
  id: string;
  label: string;
  kind: "start" | "process" | "decision" | "database" | "agent" | "api";
  x: number;
  y: number;
  color: string;
}

export interface FlowchartEdge {
  id: string;
  from: string;
  to: string;
  label?: string;
}

export interface NoteItem {
  id: string;
  title: string;
  content: string;
  folder?: string;
  filePath?: string;
  savedContent?: string;
  tags?: string[];
  pinned?: boolean;
  color?: string;
  updatedAt: number;
  versions?: NoteVersion[];
}

export interface NoteVersion {
  title: string;
  content: string;
  createdAt: number;
}
export interface CommandSnippet {
  id: string;
  title: string;
  command: string;
  category: string;
  color?: string;
  icon?: string;
  shortcut?: string;
  runInNewTerminal?: boolean;
}

export interface AiChatTurn {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  timestamp: string;
}

export interface WidgetConfig {
  // Terminal config
  /** "powershell" | "cmd" | "git-bash" | "wsl" | "wsl:<distro>" | "ssh:<destination and options>" */
  shell?: string;
  cwd?: string;
  /** Runs this terminal inside the elevated administrator host (Windows UAC). */
  admin?: boolean;
  initCommand?: string;
  /** Set when the terminal works in its own git worktree (parallel agents): the branch it lives on. */
  worktreeBranch?: string;
  /** The repository the worktree was created from, when Maquina created it for this pane (it can then remove it). */
  worktreeRepo?: string;
  /** The coding agent last seen running in this pane (claude, codex…), kept so it can be resumed after a restart. */
  lastAgent?: string;
  /** Structured IDE chat agent id, session id, and initial launch options. */
  ideAgentId?: string;
  ideSessionId?: string;
  ideModel?: string;
  ideEffort?: string;
  idePermissionMode?: string;
  /** Pinned to the top of the agents list in the terminal navigator. */
  agentPinned?: boolean;
  /** Optional per-terminal font size override (supports Ctrl+Wheel zoom). */
  terminalFontSize?: number;
  terminalCommandInput?: boolean;
  /** The user named this terminal: titles the shell sets no longer replace it */
  terminalCustomTitle?: boolean;
  /** When enabled in the Terminal view, right-clicks are forwarded to the pane instead of opening the pane context menu */
  sendRightClicksToPane?: boolean;
  // Files config
  currentPath?: string;
  selectedFile?: string;
  // Browser config
  url?: string;
  /** Search engine id; older versions also saved "youtube" and "github", which now fall back to the first engine */
  searchEngine?: string;
  /** Page zoom of the embedded browser (1 = 100%) */
  browserZoom?: number;
  /** The right bar with favorites, pinned sites and folders (shown unless false) */
  browserSidebar?: boolean;
  viewportMode?: "desktop" | "tablet" | "mobile";
  // Git config
  repoPath?: string;
  // AI Agent config
  agentMode?: "cli" | "api";
  cliTool?: "claude" | "gemini" | "codex" | "aider" | "ollama";
  apiProvider?: string;
  apiEndpoint?: string;
  apiKey?: string;
  apiModel?: string;
  systemPrompt?: string;
  chatHistory?: AiChatTurn[];
  // Flowchart config
  diagramMode?: "visual" | "mermaid";
  mermaidCode?: string;
  flowBoxes?: FlowchartBox[];
  flowEdges?: FlowchartEdge[];
  // Community widget: folder name under <app data>/widgets/
  pluginId?: string;
  // Notes & Macro Pad Snippets config
  markdownNote?: string;
  notesList?: NoteItem[];
  activeNoteId?: string;
  snippets?: CommandSnippet[];
  // Clock appearance customization
  clockStyle?: "digital" | "analog" | "flip" | "minimal";
  clockShowSeconds?: boolean;
  clock24h?: boolean;
  // AirPlay (uxplay-windows) config
  airplayServerName?: string;
  airplayResolution?: string;
  airplayFps?: number;
  airplayRenderer?: "auto" | "d3d11" | "d3d12";
  airplayAudio?: boolean;
  airplayBle?: boolean;
  airplayRotation?: "" | "R" | "L" | "I";
  airplayPin?: string;
  mirrorPlatform?: "ios" | "android";
  appImagePath?: string;
  appImageDistro?: string;
  androidMirrorSerial?: string;
  androidMirrorFloating?: boolean;
  iosMirrorFloating?: boolean;
  // Android APK: the app this widget shows ("" = the whole phone, unset = the app list)
  androidAppPackage?: string;
  androidAppName?: string;
  androidAppFloating?: boolean;
  /** the app shown before the current one (the nav bar's □ switches back to it) */
  androidPrevApp?: { package: string; name: string };
  /** "apps": Maquina's lighter app list instead of the phone (default "phone") */
  androidView?: "phone" | "apps";
}

export interface WorkspaceNode {
  id: string;
  type: WidgetType;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
  zIndex: number;
  minimized?: boolean;
  maximized?: boolean;
  pinned?: boolean;
  opacity?: number;
  tilingColSpan?: 1 | 2 | 3;
  tilingHeight?: number;
  accent: NodeAccentColor;
  config: WidgetConfig;
}

export interface NodeConnection {
  id: string;
  fromNodeId: string;
  toNodeId: string;
  label?: string;
}

export interface CanvasViewport {
  x: number;
  y: number;
  zoom: number;
}

/** Terminal and Espacios keep separate workspace lists. Missing means a pre-split workspace. */
export type WorkspaceKind = "spaces" | "terminal";

export type WorkspaceViewFrame = Pick<WorkspaceNode, "x" | "y" | "width" | "height" | "zIndex" | "minimized" | "tilingColSpan" | "tilingHeight">;

export interface WorkspaceViewLayout {
  layoutMode: LayoutMode;
  tilingPreset: TilingPreset;
  viewport: CanvasViewport;
  frames: { id: string; frame: WorkspaceViewFrame }[];
}

export interface WorkspaceSavedView {
  id: string;
  name: string;
  nodeIds: string[];
  layout: WorkspaceViewLayout;
}

export interface WorkspaceLayout {
  layoutMode: LayoutMode;
  tilingPreset: TilingPreset;
  viewport: CanvasViewport;
  nodes: WorkspaceNode[];
  connections: NodeConnection[];
  savedViews?: WorkspaceSavedView[];
  activeViewId?: string;
  allWidgetsLayout?: WorkspaceViewLayout;
}

export interface Workspace extends WorkspaceLayout {
  id: string;
  name: string;
  kind?: WorkspaceKind;
  icon?: WorkspaceIconId;
  /** Undefined: automatic icon colour; null: no coloured background. */
  iconColor?: string | null;
  /** Terminal project kept out of the way in the Proyectos panel's archive (it keeps running). */
  archived?: boolean;
  badge: string;
  rootPath: string;
  createdAt: number;
  initialTemplateLayout?: WorkspaceLayout;
  terminalWorkspaceId?: string;
}
