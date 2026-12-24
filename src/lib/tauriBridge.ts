import { invoke } from "@tauri-apps/api/core";
import type {
  backendConfig,
  CleanLevel,
  MemAdmin,
  MemCleanRecord,
  MemCloseReport,
  MemDiagnosis,
  MemSnapshot,
  MemStartupEntry,
  MemStatus,
  MemTimePoint,
} from "./memoryCleaner";
import { listen, UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { IS_WINDOWS } from "./platform";
import { recordChatUsage } from "./chatUsage";
import { TerminalInputQueue } from "./terminalInputQueue";
import type { MirrorPlacement } from "./screenMirrorApi";

export function isTauriEnvironment(): boolean {
  return (
    typeof window !== "undefined" &&
    ("__TAURI_INTERNALS__" in window || "__TAURI__" in window)
  );
}

export interface PtyInfo {
  id: string;
  shell: string;
  cwd: string;
  /** Output produced so far; replayed when a widget re-attaches to a running session. */
  backlog: string;
  /** Stream offset `backlog` ends at: live chunks with a smaller offset are already contained in it. */
  backlog_end: number;
  reattached: boolean;
  generation?: string;
  cols?: number;
  rows?: number;
  backlog_reset?: boolean;
  startup_script_applied?: boolean;
}

export interface PtyOutputChunk {
  id: string;
  data: string;
  offset: number;
  generation?: string;
}

/** Output of a session from a byte offset on, read back from the terminal host. */
export interface PtySinceChunk {
  data: string;
  end: number;
  /** The offset fell out of the retained output: `data` is not a continuation. */
  reset: boolean;
  cols: number;
  rows: number;
}

export interface FileEntry {
  name: string;
  path: string;
  is_dir: boolean;
  size: number;
  modified: number;
  extension: string;
}

export interface SystemDrive {
  label: string;
  path: string;
  kind: "drive" | "shortcut";
}

export interface GitFileStatus {
  path: string;
  index_status: string;
  worktree_status: string;
  staged: boolean;
}

export interface GitCommitItem {
  hash: string;
  short_hash: string;
  author: string;
  date: string;
  /** seconds since the epoch (0 when unknown) */
  timestamp?: number;
  subject: string;
  refs: string;
}

export interface GitWorktreeItem {
  path: string;
  head: string;
  branch: string;
}

export interface GitRepoOverview {
  is_repo: boolean;
  /** Top folder of the repository; empty when there is none */
  root?: string;
  branch: string;
  remote_url: string;
  files: GitFileStatus[];
  branches: string[];
  commits: GitCommitItem[];
  worktrees: GitWorktreeItem[];
}

export interface PortStatus {
  port: number;
  label: string;
  open: boolean;
  url: string;
}

export interface CliAgentInfo {
  id: string;
  name: string;
  command: string;
  installed: boolean;
  version: string;
  description: string;
}

// --- PTY Commands ---
export async function spawnPtySession(params: {
  id: string;
  shell?: string;
  cwd?: string;
  cols?: number;
  rows?: number;
  initCmd?: string;
  resumeOffset?: number;
  resumeGeneration?: string;
  startupScript?: string;
  persistent?: boolean;
  admin?: boolean;
  allowAdminPrompt?: boolean;
  /** Extra environment variables (the space's variables and secrets) */
  env?: Record<string, string>;
}): Promise<PtyInfo> {
  if (!isTauriEnvironment()) {
    return {
      id: params.id,
      shell: params.shell || "powershell.exe (Simulado Web)",
      cwd: params.cwd || "C:\\",
      backlog: "",
      backlog_end: 0,
      reattached: false,
    };
  }
  if (params.persistent) await invoke("pty_set_persistent", { enabled: true });
  const info = await invoke<PtyInfo>("spawn_pty", {
    id: params.id,
    shell: params.shell,
    cwd: params.cwd,
    cols: params.cols,
    rows: params.rows,
    initCmd: params.initCmd,
    resumeOffset: params.resumeOffset,
    resumeGeneration: params.resumeGeneration,
    startupScript: params.startupScript,
    admin: params.admin,
    allowAdminPrompt: params.allowAdminPrompt,
    env: params.env,
  });
  terminalInput.open(params.id);
  return info;
}

const terminalInput = new TerminalInputQueue((id, data) => invoke("write_pty", { id, data }));
export async function writePtyData(id: string, data: string): Promise<void> {
  if (!isTauriEnvironment()) return;
  return terminalInput.write(id, data);
}

export async function resizePtySession(
  id: string,
  cols: number,
  rows: number
): Promise<void> {
  if (!isTauriEnvironment()) return;
  return invoke("resize_pty", { id, cols, rows });
}

export async function killPtySession(id: string): Promise<void> {
  if (!isTauriEnvironment()) return;
  await terminalInput.cancel(id);
  return invoke("kill_pty", { id });
}

export async function onPtyOutput(
  callback: (payload: PtyOutputChunk) => void
): Promise<UnlistenFn> {
  if (!isTauriEnvironment()) return () => {};
  return listen<PtyOutputChunk>("pty-output", (event) => {
    callback(event.payload);
  });
}

/** Output the host holds for a session after `offset`. Also lets the app notice (and repair) a dead output stream. */
export async function resyncPtySession(id: string, offset: number): Promise<PtySinceChunk | null> {
  if (!isTauriEnvironment()) return null;
  return invoke<PtySinceChunk | null>("pty_resync", { id, offset });
}

/** The connection to the terminal host was restored (`reconnected`) or the host is gone with its shells (`lost`). */
export async function onPtyHostChange(callback: (change: "reconnected" | "lost") => void): Promise<UnlistenFn> {
  if (!isTauriEnvironment()) return () => {};
  const offReconnected = await listen("pty-host-reconnected", () => callback("reconnected"));
  const offLost = await listen("pty-host-lost", () => callback("lost"));
  return () => { offReconnected(); offLost(); };
}

export async function onPtyExit(
  callback: (payload: { id: string; generation?: string }) => void
): Promise<UnlistenFn> {
  if (!isTauriEnvironment()) return () => {};
  return listen<{ id: string; generation?: string }>("pty-exit", (event) => {
    callback(event.payload);
  });
}

// --- File System Commands ---
export async function listSystemDrives(): Promise<SystemDrive[]> {
  if (!isTauriEnvironment()) {
    return [
      { label: "Disco (C:)", path: "C:\\", kind: "drive" },
      { label: "Disco (D:)", path: "D:\\", kind: "drive" },
      { label: "Usuario (Home)", path: "C:\\Users\\user", kind: "shortcut" },
      { label: "Escritorio", path: "C:\\Users\\user\\Desktop", kind: "shortcut" },
    ];
  }
  return invoke<SystemDrive[]>("list_system_drives");
}

export async function getDefaultCwd(): Promise<string> {
  // On Linux the backend returns $HOME; the emergency fallback is the root of its own filesystem.
  const fallback = IS_WINDOWS ? "C:\\" : "/";
  if (!isTauriEnvironment()) return fallback;
  try {
    return await invoke<string>("get_default_cwd");
  } catch {
    return fallback;
  }
}

export async function listDirectory(path: string): Promise<FileEntry[]> {
  if (!isTauriEnvironment()) {
    return [
      {
        name: "src",
        path: `${path}\\src`,
        is_dir: true,
        size: 0,
        modified: Date.now() / 1000,
        extension: "",
      },
      {
        name: "src-tauri",
        path: `${path}\\src-tauri`,
        is_dir: true,
        size: 0,
        modified: Date.now() / 1000,
        extension: "",
      },
      {
        name: "package.json",
        path: `${path}\\package.json`,
        is_dir: false,
        size: 842,
        modified: Date.now() / 1000,
        extension: "json",
      },
      {
        name: "vite.config.ts",
        path: `${path}\\vite.config.ts`,
        is_dir: false,
        size: 512,
        modified: Date.now() / 1000,
        extension: "ts",
      },
    ];
  }
  return invoke<FileEntry[]>("list_directory", { path });
}

export async function readTextFile(path: string): Promise<string> {
  if (!isTauriEnvironment()) {
    return `// Vista previa en modo navegador para: ${path}\n// Ejecuta con 'pnpm tauri dev' para acceso nativo completo al disco.`;
  }
  return invoke<string>("read_text_file", { path });
}

export async function openFileExternal(path: string): Promise<void> {
  if (!isTauriEnvironment()) throw new Error("Esta acción está disponible en la app de escritorio.");
  return invoke("open_file_external", { path });
}

export async function writeTextFile(
  path: string,
  content: string
): Promise<void> {
  if (!isTauriEnvironment()) return;
  return invoke("write_text_file", { path, content });
}

export async function createFsItem(
  path: string,
  isDir: boolean
): Promise<void> {
  if (!isTauriEnvironment()) return;
  return invoke("create_fs_item", { path, isDir });
}

export async function deleteFsItem(path: string): Promise<void> {
  if (!isTauriEnvironment()) return;
  return invoke("delete_fs_item", { path });
}

export async function renameFsItem(
  oldPath: string,
  newPath: string
): Promise<void> {
  if (!isTauriEnvironment()) return;
  return invoke("rename_fs_item", { oldPath, newPath });
}

export async function openInExplorer(path: string): Promise<void> {
  if (!isTauriEnvironment()) return;
  return invoke("open_in_explorer", { path });
}

/**
 * A picture (PNG) of what the page of an embedded browser shows now, or null when none can be taken. A native browser always
 * paints above the app's own interface, so when something covers it the app shows this picture in its place.
 */
export async function browserSnapshot(label: string): Promise<Blob | null> {
  if (!isTauriEnvironment()) return null;
  try {
    const bytes = await invoke<ArrayBuffer>("browser_snapshot", { label });
    return bytes && bytes.byteLength > 0 ? new Blob([bytes], { type: "image/png" }) : null;
  } catch {
    return null;
  }
}

export async function getMediaStreamUrl(path: string): Promise<string> {
  if (!isTauriEnvironment()) {
    return path;
  }
  return invoke<string>("get_media_stream_url", { path });
}

/** Installed WSL distributions; empty in the browser preview or when WSL is missing. */
/** Saved SSH passwords live in the Windows Credential Manager, keyed by connection id */
export async function sshSecretSet(id: string, secret: string): Promise<void> {
  if (!isTauriEnvironment()) return;
  return invoke("ssh_secret_set", { id, secret });
}

export async function sshSecretGet(id: string): Promise<string | null> {
  if (!isTauriEnvironment()) return null;
  return invoke<string | null>("ssh_secret_get", { id });
}

export async function sshSecretDelete(id: string): Promise<void> {
  if (!isTauriEnvironment()) return;
  return invoke("ssh_secret_delete", { id });
}

export async function listWslDistros(): Promise<string[]> {
  if (!isTauriEnvironment()) return [];
  try {
    return await invoke<string[]>("list_wsl_distros");
  } catch {
    return [];
  }
}

export interface McpInfo {
  enabled: boolean;
  port: number;
  url: string;
  token: string;
}

export async function mcpSetEnabled(enabled: boolean): Promise<McpInfo> {
  if (!isTauriEnvironment()) return { enabled: false, port: 0, url: "", token: "" };
  return invoke<McpInfo>("mcp_set_enabled", { enabled });
}

export async function mcpInfo(): Promise<McpInfo> {
  if (!isTauriEnvironment()) return { enabled: false, port: 0, url: "", token: "" };
  return invoke<McpInfo>("mcp_info");
}

export async function mcpSetTerminalTitles(titles: Record<string, string>): Promise<void> {
  if (!isTauriEnvironment()) return;
  return invoke("mcp_set_terminal_titles", { titles });
}

export interface BackgroundStatus {
  persistent: boolean;
  connected: boolean;
  sessions: number;
}

/** Keep the shells running when the app closes. Takes effect on the next start. */
export async function ptySetPersistent(enabled: boolean): Promise<void> {
  if (!isTauriEnvironment()) return;
  return invoke("pty_set_persistent", { enabled });
}

export async function ptyBackgroundStatus(): Promise<BackgroundStatus> {
  if (!isTauriEnvironment()) return { persistent: false, connected: false, sessions: 0 };
  return invoke<BackgroundStatus>("pty_background_status");
}

/** Ends the background host and every shell it still holds. */
export async function ptyShutdownBackground(): Promise<void> {
  if (!isTauriEnvironment()) return;
  return invoke("pty_shutdown_background");
}

export interface WidgetManifest {
  id: string;
  title: string;
  description: string;
  version: string;
  author: string;
  entry: string;
  permissions: string[];
}

/** Community widgets found in <app data>/widgets/. */
export async function widgetList(): Promise<WidgetManifest[]> {
  if (!isTauriEnvironment()) return [];
  return invoke<WidgetManifest[]>("widget_list");
}

export async function widgetLoad(id: string): Promise<WidgetManifest> {
  if (!isTauriEnvironment()) throw new Error("Los widgets de la comunidad solo funcionan en la app de escritorio");
  return invoke<WidgetManifest>("widget_load", { id });
}

export async function widgetFolder(): Promise<string> {
  if (!isTauriEnvironment()) return "";
  return invoke<string>("widget_folder");
}

/** Creates the sample widget (once) and returns its id. */
export async function widgetCreateExample(): Promise<string> {
  if (!isTauriEnvironment()) return "";
  return invoke<string>("widget_create_example");
}

export interface RemoteInfo {
  enabled: boolean;
  port: number;
  addresses: string[];
  view_token: string;
  control_token: string;
}

const NO_REMOTE: RemoteInfo = { enabled: false, port: 0, addresses: [], view_token: "", control_token: "" };

/** Local-network web page that mirrors the terminals (view link) and lets a phone answer them (control link). */
export async function remoteSetEnabled(enabled: boolean): Promise<RemoteInfo> {
  if (!isTauriEnvironment()) return NO_REMOTE;
  return invoke<RemoteInfo>("remote_set_enabled", { enabled });
}

export async function remoteInfo(): Promise<RemoteInfo> {
  if (!isTauriEnvironment()) return NO_REMOTE;
  return invoke<RemoteInfo>("remote_info");
}

export async function remoteRegenerateTokens(): Promise<RemoteInfo> {
  if (!isTauriEnvironment()) return NO_REMOTE;
  return invoke<RemoteInfo>("remote_regenerate_tokens");
}

export async function remoteSetSnapshot(snapshot: unknown): Promise<void> {
  if (!isTauriEnvironment()) return;
  return invoke("remote_set_snapshot", { snapshot });
}

// --- Git Commands ---
export async function getGitRepoOverview(
  repoPath: string
): Promise<GitRepoOverview> {
  if (!isTauriEnvironment()) {
    return {
      is_repo: true,
      branch: "main",
      remote_url: "https://github.com/user/t3r.git",
      files: [
        {
          path: "src/App.tsx",
          index_status: "M",
          worktree_status: " ",
          staged: true,
        },
        {
          path: "src-tauri/src/lib.rs",
          index_status: " ",
          worktree_status: "M",
          staged: false,
        },
      ],
      branches: ["main", "feat/infinite-canvas", "feat/multi-agent"],
      commits: [
        {
          hash: "a1b2c3d4e5f6",
          short_hash: "a1b2c3d",
          author: "Maquina",
          date: "hace 5 min",
          subject: "feat: hybrid infinite canvas & tiling workspace engine",
          refs: "HEAD -> main",
        },
      ],
      worktrees: [
        {
          path: repoPath,
          head: "a1b2c3d",
          branch: "main",
        },
      ],
    };
  }
  return invoke<GitRepoOverview>("git_repo_overview", { repoPath });
}

export async function getGitFileDiff(
  repoPath: string,
  filePath?: string,
  staged = false
): Promise<string> {
  if (!isTauriEnvironment()) {
    return `--- a/${filePath || "archivo"}\n+++ b/${filePath || "archivo"}\n@@ -1,4 +1,6 @@\n export function Workspace() {\n-  return <div>Legacy Terminal</div>;\n+  return <SpatialCanvas mode="hybrid" agents={true} />;\n }`;
  }
  return invoke<string>("git_file_diff", { repoPath, filePath, staged });
}

export async function gitStageFile(
  repoPath: string,
  filePath: string
): Promise<void> {
  if (!isTauriEnvironment()) return;
  return invoke("git_stage_file", { repoPath, filePath });
}

export async function gitUnstageFile(
  repoPath: string,
  filePath: string
): Promise<void> {
  if (!isTauriEnvironment()) return;
  return invoke("git_unstage_file", { repoPath, filePath });
}

export async function gitStageAll(repoPath: string): Promise<void> {
  if (!isTauriEnvironment()) return;
  return invoke("git_stage_all", { repoPath });
}

export async function gitCommitChanges(
  repoPath: string,
  message: string
): Promise<string> {
  if (!isTauriEnvironment()) return "Commit simulado";
  return invoke<string>("git_commit_changes", { repoPath, message });
}

export async function gitCheckoutBranch(
  repoPath: string,
  branch: string,
  createNew = false
): Promise<string> {
  if (!isTauriEnvironment()) return `Switched to ${branch}`;
  return invoke<string>("git_checkout_branch", { repoPath, branch, createNew });
}

export async function gitInitRepo(repoPath: string): Promise<string> {
  if (!isTauriEnvironment()) return "Initialized git repo";
  return invoke<string>("git_init_repo", { repoPath });
}

export interface WorktreeStats {
  path: string;
  ahead: number;
  files: number;
  insertions: number;
  deletions: number;
  dirty: number;
}

/** Creates an isolated checkout on its own branch and returns its folder. */
export async function gitWorktreeAdd(repoPath: string, branch: string): Promise<string> {
  if (!isTauriEnvironment()) return `${repoPath}.worktrees/${branch.replace(/[^\w.-]+/g, "-")}`;
  return invoke<string>("git_worktree_add", { repoPath, branch });
}

export async function gitWorktreeRemove(
  repoPath: string,
  worktreePath: string,
  branch: string | null,
  force: boolean
): Promise<string> {
  if (!isTauriEnvironment()) return "Worktree eliminado";
  return invoke<string>("git_worktree_remove", { repoPath, worktreePath, branch, force });
}

export async function gitWorktreeStats(
  repoPath: string,
  items: { path: string; branch: string }[]
): Promise<WorktreeStats[]> {
  if (!isTauriEnvironment()) {
    return items.map((i) => ({ path: i.path, ahead: 2, files: 3, insertions: 41, deletions: 7, dirty: 0 }));
  }
  return invoke<WorktreeStats[]>("git_worktree_stats", {
    repoPath,
    items: items.map((i) => [i.path, i.branch]),
  });
}

export async function gitBranchDiff(repoPath: string, branch: string): Promise<string> {
  if (!isTauriEnvironment()) return `diff --git a/demo b/demo\n--- a/demo\n+++ b/demo\n@@ -1 +1,2 @@\n hola\n+${branch}`;
  return invoke<string>("git_branch_diff", { repoPath, branch });
}

export async function gitMergeBranch(repoPath: string, branch: string): Promise<string> {
  if (!isTauriEnvironment()) return `Merged ${branch}`;
  return invoke<string>("git_merge_branch", { repoPath, branch });
}

export interface SnapshotInfo {
  hash: string;
  label: string;
  at: number;
}

/** A hidden copy of the working tree (untracked files included); the branch, index and stash stay untouched. */
export async function gitSnapshotCreate(repoPath: string, label: string): Promise<SnapshotInfo> {
  if (!isTauriEnvironment()) return { hash: Math.random().toString(16).slice(2).padEnd(40, "0"), label, at: Date.now() / 1000 };
  return invoke<SnapshotInfo>("git_snapshot_create", { repoPath, label });
}

export async function gitSnapshotList(repoPath: string): Promise<SnapshotInfo[]> {
  if (!isTauriEnvironment()) return [];
  return invoke<SnapshotInfo[]>("git_snapshot_list", { repoPath });
}

export async function gitSnapshotDiff(repoPath: string, from: string, to?: string): Promise<string> {
  if (!isTauriEnvironment()) return `diff --git a/demo.txt b/demo.txt
--- a/demo.txt
+++ b/demo.txt
@@ -1 +1,2 @@
 hola
+cambio`;
  return invoke<string>("git_snapshot_diff", { repoPath, from, to: to ?? null });
}

export async function gitSnapshotRestore(repoPath: string, hash: string): Promise<SnapshotInfo> {
  if (!isTauriEnvironment()) return { hash, label: "antes de restaurar", at: Date.now() / 1000 };
  return invoke<SnapshotInfo>("git_snapshot_restore", { repoPath, hash });
}

export interface SnapshotFileStat {
  path: string;
  /** A added, M modified, D deleted */
  status: string;
  /** null for binary files */
  added: number | null;
  removed: number | null;
}

/** The files an agent's turn changed, between its start and end snapshots. */
export async function gitSnapshotStat(repoPath: string, from: string, to: string): Promise<SnapshotFileStat[]> {
  if (!isTauriEnvironment()) return [{ path: "src/demo.ts", status: "M", added: 12, removed: 3 }, { path: "src/nuevo.ts", status: "A", added: 40, removed: 0 }];
  return invoke<SnapshotFileStat[]>("git_snapshot_stat", { repoPath, from, to });
}

/** The diff of one turn, or of one file of it. */
export async function gitSnapshotFileDiff(repoPath: string, from: string, to: string, path?: string): Promise<string> {
  if (!isTauriEnvironment()) return `diff --git a/${path ?? "src/demo.ts"} b/${path ?? "src/demo.ts"}\n--- a/${path ?? "src/demo.ts"}\n+++ b/${path ?? "src/demo.ts"}\n@@ -1,2 +1,3 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n+const c = 4;`;
  return invoke<string>("git_snapshot_file_diff", { repoPath, from, to, path: path ?? null });
}

export interface TurnRevert {
  reverted: string[];
  /** Files of the turn changed again afterwards: nothing was touched unless forced */
  conflicts: string[];
  safety: SnapshotInfo | null;
}

/** Puts back only the files a turn changed, as they were before it. */
export async function gitSnapshotRevertTurn(repoPath: string, from: string, to: string, force: boolean): Promise<TurnRevert> {
  if (!isTauriEnvironment()) return { reverted: ["src/demo.ts"], conflicts: [], safety: null };
  return invoke<TurnRevert>("git_snapshot_revert_turn", { repoPath, from, to, force });
}

export async function gitSnapshotPruneTurns(repoPath: string, keep: number): Promise<number> {
  if (!isTauriEnvironment()) return 0;
  return invoke<number>("git_snapshot_prune_turns", { repoPath, keep });
}

/** Saves an image pasted into a terminal and returns its file path. */
export async function savePastedImage(bytes: Uint8Array): Promise<string> {
  if (!isTauriEnvironment()) return "C:\\Temp\\maquina-pegados\\imagen-demo.png";
  return invoke<string>("save_pasted_image", { bytes: Array.from(bytes) });
}

/** Coding agents open in the terminal view, for the MCP tools list_agents and wait_for_agent. */
export async function mcpSetAgents(agents: { id: string; agent: string; name: string; status: string; space: string; cwd: string; title: string }[]): Promise<void> {
  if (!isTauriEnvironment()) return;
  await invoke("mcp_set_agents", { agents });
}

// --- Network & Browser Commands ---
export async function scanLocalhostPorts(
  customPorts?: number[]
): Promise<PortStatus[]> {
  if (!isTauriEnvironment()) {
    return [
      {
        port: 1420,
        label: "Tauri / Vite Dev",
        open: true,
        url: "http://localhost:1420",
      },
      {
        port: 3000,
        label: "Next.js / Node",
        open: false,
        url: "http://localhost:3000",
      },
      {
        port: 5173,
        label: "Vite Dev Server",
        open: false,
        url: "http://localhost:5173",
      },
      {
        port: 11434,
        label: "Ollama Local LLM",
        open: false,
        url: "http://localhost:11434",
      },
    ];
  }
  return invoke<PortStatus[]>("scan_localhost_ports", { customPorts });
}

export async function openNativeBrowserWindow(
  label: string,
  title: string,
  url: string
): Promise<void> {
  if (!isTauriEnvironment()) {
    window.open(url, "_blank", "noopener,noreferrer");
    return;
  }
  return invoke("open_native_browser_window", { label, title, url });
}

export async function syncChildWebview(params: {
  label: string;
  url: string;
  x: number;
  y: number;
  width: number;
  height: number;
  visible?: boolean;
  exclusions?: import("./browserOverlays").BrowserExclusion[];
}): Promise<void> {
  if (!isTauriEnvironment()) return;
  return invoke("sync_child_webview", params);
}

export async function navigateChildWebview(
  label: string,
  url: string
): Promise<void> {
  if (!isTauriEnvironment()) return;
  return invoke("navigate_child_webview", { label, url });
}

export type BrowserAction =
  | "back"
  | "forward"
  | "reload"
  | "stop"
  | "zoom_in"
  | "zoom_out"
  | "zoom_reset"
  | "devtools"
  | "print"
  | `zoom:${number}`
  | `find:${string}`;

export async function controlChildWebview(
  label: string,
  action: BrowserAction
): Promise<void> {
  if (!isTauriEnvironment()) return;
  return invoke("control_child_webview", { label, action });
}

/** What the browser engine reports about the page: address, title, whether there is history, zoom. */
export interface BrowserStatus {
  url: string;
  title: string;
  can_back: boolean;
  can_forward: boolean;
  zoom: number;
}

export async function browserStatus(label: string): Promise<BrowserStatus | null> {
  if (!isTauriEnvironment()) return null;
  return invoke<BrowserStatus | null>("browser_status", { label }).catch(() => null);
}

/** A download of an embedded browser: reported when it starts, as it progresses and when it ends */
export interface BrowserDownloadUpdate {
  id: number;
  label: string;
  url: string;
  path: string;
  fileName: string;
  received: number;
  /** -1 when the server did not say */
  total: number;
  /** "confirm": every byte is in, but the engine holds it until the user keeps or discards it */
  state: "progress" | "paused" | "confirm" | "done" | "cancelled" | "failed";
  canResume: boolean;
  /** the first report of this download */
  started: boolean;
}

export async function onBrowserDownload(callback: (payload: BrowserDownloadUpdate) => void): Promise<UnlistenFn> {
  if (!isTauriEnvironment()) return () => {};
  return listen<BrowserDownloadUpdate>("browser-download", (event) => callback(event.payload));
}

/** "review" opens the engine's own download dialog, where a held file is kept or discarded */
export async function browserDownloadAction(id: number, action: "pause" | "resume" | "cancel" | "review"): Promise<void> {
  if (!isTauriEnvironment()) return;
  return invoke("browser_download_action", { id, action });
}

/** Shows a downloaded file in its folder; without one, the Downloads folder */
export async function revealBrowserDownload(path?: string): Promise<void> {
  if (!isTauriEnvironment()) return;
  return invoke("browser_download_reveal", { path: path ?? null });
}

export async function onBrowserLoading(
  callback: (payload: { label: string; loading: boolean }) => void
): Promise<UnlistenFn> {
  if (!isTauriEnvironment()) return () => {};
  return listen<{ label: string; loading: boolean }>("browser-loading", (event) => {
    callback(event.payload);
  });
}

/** Native page focus does not generate a mousedown in the main application's DOM. */
export async function onBrowserFocused(callback: (label: string) => void): Promise<UnlistenFn> {
  if (!isTauriEnvironment()) return () => {};
  return listen<string>("browser-focused", event => callback(event.payload));
}

/** A key pressed inside an embedded page that the app wants (today: Ctrl+S, show or hide the side bar) */
export async function onBrowserHotkey(
  callback: (payload: { label: string; key: string }) => void
): Promise<UnlistenFn> {
  if (!isTauriEnvironment()) return () => {};
  return listen<{ label: string; key: string }>("browser-hotkey", (event) => {
    callback(event.payload);
  });
}

export async function onBrowserUrlChanged(
  callback: (payload: { label: string; url: string }) => void
): Promise<UnlistenFn> {
  if (!isTauriEnvironment()) return () => {};
  return listen<{ label: string; url: string }>(
    "browser-url-changed",
    (event) => {
      callback(event.payload);
    }
  );
}

export async function openExternalUrl(url: string): Promise<void> {
  if (!isTauriEnvironment()) {
    window.open(url, "_blank", "noopener,noreferrer");
    return;
  }
  return invoke("open_external_url", { url });
}

export interface BrowserExtensionInfo {
  id: string;
  name: string;
  version: string;
  description: string;
  enabled: boolean;
  builtin: boolean;
  path: string;
}

export async function closeChildWebview(label: string): Promise<void> {
  if (!isTauriEnvironment()) return;
  return invoke("close_child_webview", { label });
}

export async function listBrowserExtensions(): Promise<BrowserExtensionInfo[]> {
  if (!isTauriEnvironment()) {
    return [
      {
        id: "uBlock0.chromium",
        name: "uBlock Origin",
        version: "1.75.0",
        description:
          "Bloqueador eficiente de anuncios, popups y rastreadores para Chromium / WebView2.",
        enabled: true,
        builtin: true,
        path: "src-tauri/extensions-store/uBlock0.chromium",
      },
      {
        id: "darkreader.chromium",
        name: "Dark Reader",
        version: "4.9.134",
        description:
          "Modo oscuro inteligente en tiempo real para todos los sitios web.",
        enabled: true,
        builtin: true,
        path: "src-tauri/extensions-store/darkreader.chromium",
      },
    ];
  }
  return invoke<BrowserExtensionInfo[]>("list_browser_extensions");
}

export async function toggleBrowserExtension(
  id: string,
  enabled: boolean
): Promise<BrowserExtensionInfo[]> {
  if (!isTauriEnvironment()) return listBrowserExtensions();
  return invoke<BrowserExtensionInfo[]>("toggle_browser_extension", {
    id,
    enabled,
  });
}

export async function installBrowserExtension(
  source: string,
  nameHint?: string
): Promise<BrowserExtensionInfo[]> {
  if (!isTauriEnvironment()) return listBrowserExtensions();
  return invoke<BrowserExtensionInfo[]>("install_browser_extension", {
    source,
    nameHint,
  });
}

export async function removeBrowserExtension(
  id: string
): Promise<BrowserExtensionInfo[]> {
  if (!isTauriEnvironment()) return listBrowserExtensions();
  return invoke<BrowserExtensionInfo[]>("remove_browser_extension", { id });
}

export async function onBrowserExtensionsChanged(
  callback: () => void
): Promise<UnlistenFn> {
  if (!isTauriEnvironment()) return () => {};
  return listen<boolean>("browser-extensions-changed", () => {
    callback();
  });
}

// --- AI Commands ---
export async function detectInstalledCliAgents(): Promise<CliAgentInfo[]> {
  if (!isTauriEnvironment()) {
    return [
      {
        id: "claude",
        name: "Claude Code",
        command: "claude",
        installed: true,
        version: "claude-code (CLI)",
        description: "Agente autónomo oficial de Anthropic en terminal",
      },
      {
        id: "gemini",
        name: "Gemini CLI",
        command: "gemini",
        installed: true,
        version: "gemini-cli",
        description: "Agente de terminal de Google Gemini",
      },
      {
        id: "codex",
        name: "OpenAI Codex CLI",
        command: "codex",
        installed: false,
        version: "No detectado",
        description: "Agente de código de OpenAI en terminal",
      },
      {
        id: "aider",
        name: "Aider AI Pair Programmer",
        command: "aider",
        installed: false,
        version: "No detectado",
        description: "Pair programming con Git automático en consola",
      },
      {
        id: "ollama",
        name: "Ollama Local LLM",
        command: "ollama",
        installed: true,
        version: "ollama local",
        description: "Ejecutor de modelos locales (Llama, Qwen, DeepSeek)",
      },
    ];
  }
  return invoke<CliAgentInfo[]>("detect_installed_cli_agents");
}

export interface ModelInfo {
  id: string;
  name: string;
  /** Protocol the model speaks; only OpenCode mixes several */
  api: string;
}

/** Every model the provider offers right now, read from the provider itself. */
export async function aiListModels(params: { provider: string; endpoint: string; apiKey: string; protocol?: string }): Promise<ModelInfo[]> {
  if (!isTauriEnvironment()) {
    return ["modelo-a", "modelo-b", "modelo-c"].map((id) => ({ id: `${params.provider}/${id}`, name: `Modelo simulado ${id.slice(-1).toUpperCase()}`, api: "chat-completions" }));
  }
  return invoke<ModelInfo[]>("ai_list_models", { provider: params.provider, endpoint: params.endpoint, apiKey: params.apiKey, protocol: params.protocol });
}

export interface CliAgentInfo2 {
  id: string;
  name: string;
  installed: boolean;
}

/** Agent CLIs (Claude Code, Codex, OpenCode, Antigravity) and whether each is installed. */
export async function aiCliAgents(): Promise<CliAgentInfo2[]> {
  if (!isTauriEnvironment()) {
    return [
      { id: "claude", name: "Claude Code", installed: true },
      { id: "codex", name: "Codex", installed: true },
      { id: "opencode", name: "OpenCode", installed: false },
      { id: "antigravity", name: "Antigravity", installed: true },
    ];
  }
  return invoke<CliAgentInfo2[]>("ai_cli_agents");
}

export async function aiCliModels(agent: string): Promise<ModelInfo[]> {
  if (!isTauriEnvironment()) {
    return ["default", "modelo-a", "modelo-b"].map((id) => ({ id, name: id === "default" ? "Predeterminado de la CLI" : `Modelo simulado ${id.slice(-1).toUpperCase()}`, api: "cli" }));
  }
  return invoke<ModelInfo[]>("ai_cli_models", { agent });
}

/** The reasoning levels a CLI accepts for a model, weakest first, without "default"; [] = it takes none. */
export async function aiCliEfforts(agent: string, model: string): Promise<string[]> {
  if (!isTauriEnvironment()) {
    if (agent === "opencode") return model && model !== "default" ? ["low", "high"] : [];
    return agent === "codex" ? ["low", "medium", "high", "xhigh", "max", "ultra"] : ["low", "medium", "high", "xhigh", "max"];
  }
  return invoke<string[]>("ai_cli_efforts", { agent, model });
}

/** One turn answered by an agent CLI, using the subscription it is signed in with. */
export async function aiCliChat(params: { agent: string; model: string; effort: string; system: string; prompt: string; requestId: string }): Promise<string> {
  if (!isTauriEnvironment()) {
    return `Respuesta simulada de ${params.agent}. En la app de escritorio se ejecuta la CLI de verdad.`;
  }
  const reply = await invoke<{ text: string }>("ai_cli_chat", {
    agent: params.agent,
    model: params.model,
    effort: params.effort,
    system: params.system,
    prompt: params.prompt,
    requestId: params.requestId,
  });
  return reply.text;
}

export interface CliCatalogEntry {
  /** `/`, `@` or `$`: what the user types to reach it */
  trigger: string;
  name: string;
  description: string;
  group: string;
}

export interface CliCatalog {
  entries: CliCatalogEntry[];
  note: string;
}

/** Commands (/), agents (@) and skills ($) an agent CLI offers. */
export async function aiCliCatalog(agent: string): Promise<CliCatalog> {
  if (!isTauriEnvironment()) {
    return {
      note: "Lista simulada (modo web).",
      entries: [
        { trigger: "/", name: "help", description: "Muestra la ayuda", group: "Comandos" },
        { trigger: "/", name: "compact", description: "Compacta la conversación", group: "Comandos" },
        { trigger: "@", name: "Explore", description: "Explora el código", group: "Agentes" },
      ],
    };
  }
  return invoke<CliCatalog>("ai_cli_catalog", { agent });
}

export async function aiCliCancel(requestId: string): Promise<void> {
  if (!isTauriEnvironment()) return;
  return invoke("ai_cli_cancel", { requestId });
}

export async function aiChatCompletion(params: {
  provider: string;
  endpoint: string;
  apiKey: string;
  model: string;
  messages: { role: string; content: string }[];
  protocol?: string;
}): Promise<string> {
  if (!isTauriEnvironment()) {
    return `Respuesta simulada (${params.provider} / ${params.model}). En la app de escritorio Tauri, esta petición se realiza de forma nativa sin restricciones CORS hacia tu servidor local o API.`;
  }
  const reply = await invoke<{ text: string; input_tokens: number | null; output_tokens: number | null }>(
    "ai_chat_completion",
    {
      provider: params.provider,
      protocol: params.protocol,
      endpoint: params.endpoint,
      apiKey: params.apiKey,
      model: params.model,
      messages: params.messages,
    }
  );
  recordChatUsage(params.provider, params.model, reply.input_tokens, reply.output_tokens);
  return reply.text;
}

export interface UsageRow {
  day: string;
  source: string;
  model: string;
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  messages: number;
  /** what the agent itself says it cost, when it knows (OpenCode does, per model) */
  cost?: number | null;
}

/** Usage of the coding agents (Claude Code, Codex, OpenCode) read from their own records, last `days` days. */
export async function usageScan(days: number): Promise<UsageRow[]> {
  if (!isTauriEnvironment()) {
    const today = new Date().toISOString().slice(0, 10);
    return [
      { day: today, source: "claude-code", model: "claude-opus-5-5", input: 1200, output: 54000, cache_read: 2400000, cache_write: 180000, messages: 140 },
      { day: today, source: "codex", model: "gpt-5", input: 9000, output: 12000, cache_read: 40000, cache_write: 0, messages: 22 },
    ];
  }
  return invoke<UsageRow[]>("usage_scan", { days });
}

/** How much one tool worked in one folder during one hour of one day (Claude Code, Codex, Antigravity) */
export interface UsageActivity {
  day: string;
  /** 0–23, local time */
  hour: number;
  source: string;
  /** the working folder as the tool wrote it ("" when unknown) */
  project: string;
  /** new input + output + cache written */
  tokens: number;
  messages: number;
}

/** Activity of the last `days` days by hour, tool and folder: what the weekly summary is made of. */
export async function usageActivity(days: number): Promise<UsageActivity[]> {
  if (!isTauriEnvironment()) {
    const today = new Date().toISOString().slice(0, 10);
    return [
      { day: today, hour: 10, source: "claude-code", project: "D:/proyectos/maquina", tokens: 420000, messages: 60 },
      { day: today, hour: 11, source: "codex", project: "D:/proyectos/web", tokens: 90000, messages: 12 },
    ];
  }
  return invoke<UsageActivity[]>("usage_activity", { days });
}

// --- Custom Titlebar Window Controls ---
export async function minimizeAppWindow(): Promise<void> {
  if (!isTauriEnvironment()) return;
  try {
    await getCurrentWindow().minimize();
  } catch {
    await invoke("window_minimize");
  }
}

export async function restoreAppWindow(): Promise<void> {
  if (!isTauriEnvironment()) return;
  try {
    await invoke("window_restore");
  } catch {
    // already visible
  }
}

export async function toggleMaximizeAppWindow(): Promise<boolean> {
  if (!isTauriEnvironment()) return false;
  try {
    const win = getCurrentWindow();
    await win.toggleMaximize();
    return await win.isMaximized();
  } catch {
    return invoke<boolean>("window_toggle_maximize");
  }
}

export async function isAppWindowMaximized(): Promise<boolean> {
  if (!isTauriEnvironment()) return false;
  try {
    return await getCurrentWindow().isMaximized();
  } catch {
    try {
      return await invoke<boolean>("window_is_maximized");
    } catch {
      return false;
    }
  }
}

export async function closeAppWindow(): Promise<void> {
  if (!isTauriEnvironment()) return;
  try {
    await getCurrentWindow().close();
  } catch {
    await invoke("window_close");
  }
}

export async function startDraggingAppWindow(): Promise<void> {
  if (!isTauriEnvironment()) return;
  try {
    await getCurrentWindow().startDragging();
  } catch {
    try {
      await invoke("window_start_dragging");
    } catch {
      // ignore
    }
  }
}

export async function detachWorkspaceWindow(options: {
  workspaceId: string;
  title: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}): Promise<void> {
  if (!isTauriEnvironment()) return;
  await invoke("detach_workspace_window", {
    workspaceId: options.workspaceId,
    title: options.title,
    x: options.x,
    y: options.y,
    width: options.width,
    height: options.height,
  });
}

export async function reattachWorkspaceWindow(workspaceId: string): Promise<void> {
  if (!isTauriEnvironment()) return;
  await invoke("reattach_workspace_window", { workspaceId });
}

export async function listDetachedWorkspaceWindows(): Promise<string[]> {
  if (!isTauriEnvironment()) return [];
  try {
    return await invoke<string[]>("list_detached_workspace_windows");
  } catch {
    return [];
  }
}

// ---- widget pack: machine, ports, quotas ---------------------------------------------------------------------------

export interface GpuInfo {
  name: string;
  usage: number | null;
  vram_used?: number | null;
  vram_total?: number | null;
}

export interface SysStats {
  host: string;
  os?: string;
  arch?: string;
  cpu_brand?: string;
  physical_cores?: number | null;
  cpu: number;
  cores: number[];
  mem_used: number;
  mem_total: number;
  swap_used: number;
  swap_total: number;
  disks: { name: string; mount: string; used: number; total: number }[];
  /** Bytes per second */
  net_rx: number;
  net_tx: number;
  uptime: number;
  gpu?: GpuInfo | null;
  gpus?: GpuInfo[];
  top: { pid: number; name: string; cpu: number; memory: number }[];
}

export async function systemStats(): Promise<SysStats> {
  if (!isTauriEnvironment()) {
    const wave = (n: number) => 20 + 15 * Math.sin(Date.now() / 3000 + n);
    const cores = Math.max(2, typeof navigator !== "undefined" && navigator.hardwareConcurrency ? navigator.hardwareConcurrency : 8);
    const previewGpu: GpuInfo = {
      name: "GPU de vista previa",
      usage: Math.max(0, Math.min(100, wave(3))),
      vram_used: 2.1e9,
      vram_total: 8e9,
    };
    return {
      host: "navegador",
      os: typeof navigator !== "undefined" ? navigator.platform || "Vista previa" : "Vista previa",
      arch: "",
      cpu_brand: "",
      physical_cores: Math.max(1, Math.floor(cores / 2)),
      cpu: wave(0),
      cores: Array.from({ length: cores }, (_, i) => wave(i)),
      mem_used: 9.4e9,
      mem_total: 16e9,
      swap_used: 1e9,
      swap_total: 4e9,
      disks: [{ name: "Sistema", mount: "/", used: 310e9, total: 476e9 }],
      net_rx: 120_000 + 80_000 * Math.sin(Date.now() / 2000),
      net_tx: 30_000,
      uptime: 86_400 * 2.3,
      gpu: previewGpu,
      gpus: [previewGpu],
      top: [
        { pid: 1234, name: "maquina", cpu: 12, memory: 900e6 },
        { pid: 4321, name: "node", cpu: 8, memory: 420e6 },
      ],
    };
  }
  return invoke<SysStats>("system_stats");
}

export interface ResourceGroup { cpu: number; memory: number; processes: number }
/** CPU (percent of the whole machine) and memory of the app, split by who owns each process. */
export interface AppResourceUsage { ui: ResourceGroup; spaces: ResourceGroup; terminal: ResourceGroup }

export async function appResourceUsage(): Promise<AppResourceUsage | null> {
  if (!isTauriEnvironment()) return null;
  return invoke<AppResourceUsage>("app_resource_usage");
}

export interface PortInfo {
  port: number;
  address: string;
  pid: number;
  name: string;
}

export async function portsList(): Promise<PortInfo[]> {
  if (!isTauriEnvironment()) {
    return [
      { port: 1420, address: "0.0.0.0", pid: 5001, name: "node.exe" },
      { port: 3000, address: "127.0.0.1", pid: 5002, name: "node.exe" },
      { port: 5432, address: "127.0.0.1", pid: 5003, name: "postgres.exe" },
    ];
  }
  return invoke<PortInfo[]>("ports_list");
}

export async function processKill(pid: number): Promise<void> {
  if (!isTauriEnvironment()) return;
  return invoke("process_kill", { pid });
}

// ------------------------------------------------------------------------------------------- «Liberar memoria»

/** Browser preview: a small simulated machine so the panel can be seen and tested outside the app. */
const memoryPreview = (() => {
  const GB = 1024 ** 3;
  const snapshot = (): MemSnapshot => ({
    total: 16 * GB, available: 4.2 * GB, free: 1.1 * GB, standby: 3.1 * GB, modified: 0.6 * GB, compressed: 0.9 * GB,
    commitUsed: 21 * GB, commitLimit: 34 * GB, fileCache: 0.4 * GB,
  });
  const state: MemStatus = {
    supported: true,
    snapshot: snapshot(),
    faultsPerSec: 12,
    admin: { elevated: false, agent: false, privileges: [] },
    cleaning: false,
    auto: { enabled: false, state: "disabled", remainingSecs: null },
    leakWatch: true,
    history: [],
    leaks: [{ pid: 4242, pids: [4242, 4243], count: 2, name: "node.exe", current: 1.9 * GB, grown: 0.8 * GB, perMinute: 42 * 1024 ** 2, minutes: 19 }],
    otherCleaners: [],
    lowerPriority: true,
    lowered: 0,
    timeline: (() => {
      const now = Date.now();
      const out: MemTimePoint[] = [];
      for (let i = 119; i >= 0; i--) {
        const wave = Math.sin(i / 9) * 6 + (i < 40 ? 8 : 0);
        out.push({ at: now - i * 30_000, used: 66 + wave, commit: 58 + wave / 2, faults: 20 + Math.max(0, wave) * 8 });
      }
      return out;
    })(),
    game: { enabled: true, active: false, app: null, purges: 0 },
    learned: ["discord"],
    forecast: { ram: null, commit: null },
    limits: [],
    ownLow: 0,
  };
  const diagnosis: MemDiagnosis = {
    apps: [
      { key: "chrome", name: "Google Chrome", count: 23, private: 3.4 * GB, workingSet: 2.9 * GB, own: false },
      { key: "maquina", name: "Maquina", count: 9, private: 1.2 * GB, workingSet: 1.1 * GB, own: true },
      { key: "nvidia overlay", name: "NVIDIA Overlay", count: 2, private: 0.65 * GB, workingSet: 0.2 * GB, own: false },
      { key: "discord", name: "Discord", count: 6, private: 0.6 * GB, workingSet: 0.45 * GB, own: false },
      { key: "explorer", name: "Explorador de Windows", count: 1, private: 0.23 * GB, workingSet: 0.3 * GB, own: false },
    ],
    checks: [
      { id: "compression_off", severity: "warn" },
      { id: "startup_many", severity: "info" },
    ],
    startupEnabled: 14,
    startupTotal: 25,
    pagefile: 20 * GB,
    compression: false,
    total: 16 * GB,
    hardware: {
      modules: [
        { capacity: 8 * GB, speed: 5600, configured: 4800, bank: "P0 CHANNEL A", locator: "DIMM 0", kind: "DDR5", manufacturer: "Samsung", part: "M425R1GB4PB0" },
        { capacity: 8 * GB, speed: 5600, configured: 4800, bank: "P0 CHANNEL B", locator: "DIMM 0", kind: "DDR5", manufacturer: "Samsung", part: "M425R1GB4PB0" },
      ],
      slots: 2,
      maxCapacity: 64 * GB,
    },
  };
  const startup: MemStartupEntry[] = [
    { id: "user_run|Steam", name: "Steam", displayName: "Steam", command: "\"C:\\Program Files (x86)\\Steam\\steam.exe\" -silent", exe: "C:\\Program Files (x86)\\Steam\\steam.exe", location: "user_run", machine: false, enabled: true, running: true, processes: 3, memory: 0.31 * GB },
    { id: "user_run|Discord", name: "Discord", displayName: "Discord", command: "Update.exe --processStart Discord.exe", exe: "C:\\Users\\u\\AppData\\Local\\Discord\\Update.exe", location: "user_run", machine: false, enabled: true, running: false, processes: 0, memory: 0 },
    { id: "machine_run|RtkAudUService", name: "RtkAudUService", displayName: "Realtek HD Audio Universal Service", command: "RtkAudUService64.exe -background", exe: "C:\\Windows\\System32\\RtkAudUService64.exe", location: "machine_run", machine: true, enabled: true, running: true, processes: 1, memory: 26 * 1024 ** 2 },
    { id: "user_folder|Ollama.lnk", name: "Ollama.lnk", displayName: "Ollama", command: "C:\\Users\\u\\AppData\\Local\\Programs\\Ollama\\ollama app.exe", exe: "C:\\Users\\u\\AppData\\Local\\Programs\\Ollama\\ollama app.exe", location: "user_folder", machine: false, enabled: false, running: false, processes: 0, memory: 0 },
  ];
  return { state, snapshot, diagnosis, startup, nextId: 1 };
})();

export async function memoryStatus(): Promise<MemStatus> {
  if (!isTauriEnvironment()) return JSON.parse(JSON.stringify(memoryPreview.state));
  return invoke<MemStatus>("memory_status");
}

export async function memoryClean(level: CleanLevel): Promise<MemCleanRecord> {
  if (!isTauriEnvironment()) {
    const p = memoryPreview;
    const admin = p.state.admin.agent || p.state.admin.elevated;
    const before = p.state.snapshot ?? p.snapshot();
    if (level === "cache") {
      const moved = admin ? (before.standby ?? 0) * 0.9 : 0;
      const after = { ...before, standby: (before.standby ?? 0) - moved, free: (before.free ?? 0) + moved, modified: 0 };
      const record: MemCleanRecord = {
        id: p.nextId++, at: Date.now(), level, source: "manual", admin, before, after, freed: 0, toFree: moved,
        steps: [
          { step: "flush_modified", ok: true, skipped: false, detail: null, bytes: null, count: null },
          admin
            ? { step: "purge_standby", ok: true, skipped: false, detail: null, bytes: null, count: null }
            : { step: "purge_standby", ok: false, skipped: true, detail: "needs_admin", bytes: null, count: null },
        ],
        durationMs: 300, followup: null, verdict: "pending",
      };
      p.state.snapshot = after;
      p.state.history = [record, ...p.state.history].slice(0, 30);
      return JSON.parse(JSON.stringify(record));
    }
    const gain = { light: 0.5, normal: 0.9, deep: 1.6 }[level] * 1024 ** 3;
    const after = { ...before, available: before.available + gain, modified: 0, free: (before.free ?? 0) + gain * 0.2 };
    const record: MemCleanRecord = {
      id: p.nextId++, at: Date.now(), level, source: "manual", admin, before, after, freed: gain, toFree: gain * 0.2,
      steps: [
        { step: "trim_processes", ok: true, skipped: false, detail: null, bytes: gain * 0.8, count: 14 },
        { step: "flush_modified", ok: true, skipped: false, detail: null, bytes: null, count: null },
        admin
          ? { step: "combine_pages", ok: true, skipped: false, detail: null, bytes: 48 * 1024 ** 2, count: 12288 }
          : { step: "combine_pages", ok: false, skipped: true, detail: "needs_admin", bytes: null, count: null },
      ],
      durationMs: 620, followup: null, verdict: "pending",
    };
    p.state.snapshot = after;
    p.state.history = [record, ...p.state.history].slice(0, 30);
    return JSON.parse(JSON.stringify(record));
  }
  return invoke<MemCleanRecord>("memory_clean", { level });
}

export async function memoryConfigure(config: ReturnType<typeof backendConfig>): Promise<void> {
  if (!isTauriEnvironment()) {
    memoryPreview.state.auto = config.auto ? { enabled: true, state: "below", remainingSecs: null } : { enabled: false, state: "disabled", remainingSecs: null };
    memoryPreview.state.leakWatch = config.leakWatch;
    return;
  }
  return invoke("memory_configure", { config });
}

export async function memoryAgentStart(): Promise<MemAdmin> {
  if (!isTauriEnvironment()) {
    memoryPreview.state.admin = { elevated: false, agent: true, privileges: ["profile", "quota", "debug"] };
    return memoryPreview.state.admin;
  }
  return invoke<MemAdmin>("memory_agent_start");
}

export async function memoryAgentStop(): Promise<MemAdmin> {
  if (!isTauriEnvironment()) {
    memoryPreview.state.admin = { elevated: false, agent: false, privileges: [] };
    return memoryPreview.state.admin;
  }
  return invoke<MemAdmin>("memory_agent_stop");
}

/** Trims one process and writes its pages out; resolves with the bytes it gave back. */
export async function memoryTrimProcess(pid: number): Promise<number> {
  if (!isTauriEnvironment()) return 640 * 1024 ** 2;
  return invoke<number>("memory_trim_process", { pid });
}

export async function memoryIgnoreLeak(name: string): Promise<void> {
  if (!isTauriEnvironment()) {
    memoryPreview.state.leaks = memoryPreview.state.leaks.filter((l) => l.name !== name);
    return;
  }
  return invoke("memory_ignore_leak", { name });
}

/** Closes the other RAM cleaners (ISLC, Mem Reduct…); the ones running as administrator need the elevated helper. */
export async function memoryCloseOthers(): Promise<MemCloseReport> {
  if (!isTauriEnvironment()) {
    const closed = [...memoryPreview.state.otherCleaners];
    memoryPreview.state.otherCleaners = [];
    return { closed, needsAdmin: [] };
  }
  return invoke<MemCloseReport>("memory_close_others");
}

export async function memoryResetIgnored(): Promise<void> {
  if (!isTauriEnvironment()) return;
  return invoke("memory_reset_ignored");
}

/** Which apps use the memory (added up per app) and what in Windows' memory setup is worth fixing. */
export async function memoryDiagnosis(): Promise<MemDiagnosis> {
  if (!isTauriEnvironment()) return JSON.parse(JSON.stringify(memoryPreview.diagnosis));
  return invoke<MemDiagnosis>("memory_diagnosis");
}

/** The programs that start with Windows, with what each uses now. */
export async function memoryStartupList(): Promise<MemStartupEntry[]> {
  if (!isTauriEnvironment()) return JSON.parse(JSON.stringify(memoryPreview.startup));
  return invoke<MemStartupEntry[]>("memory_startup_list");
}

/** Turns a startup program on or off, like Task Manager does. "needs_admin" for one of every user without rights. */
export async function memoryStartupSet(id: string, enabled: boolean): Promise<void> {
  if (!isTauriEnvironment()) {
    const p = memoryPreview;
    const entry = p.startup.find((e) => e.id === id);
    if (!entry) throw "not_found";
    if (entry.machine && !(p.state.admin.agent || p.state.admin.elevated)) throw "needs_admin";
    entry.enabled = enabled;
    p.diagnosis.startupEnabled = p.startup.filter((e) => e.enabled).length + 10;
    return;
  }
  return invoke("memory_startup_set", { id, enabled });
}

/** Turns Windows' memory compression on (administrator; after a restart). */
export async function memoryEnableCompression(): Promise<void> {
  if (!isTauriEnvironment()) {
    const p = memoryPreview;
    if (!(p.state.admin.agent || p.state.admin.elevated)) throw "needs_admin";
    p.diagnosis.checks = p.diagnosis.checks.filter((c) => c.id !== "compression_off");
    return;
  }
  return invoke("memory_enable_compression");
}

/** Forgets what was learned about an app (or about all of them): cleanings trim it again. */
export async function memoryForgetLearned(name: string | null): Promise<void> {
  if (!isTauriEnvironment()) {
    const learned = memoryPreview.state.learned ?? [];
    memoryPreview.state.learned = name ? learned.filter((n) => n !== name) : [];
    return;
  }
  return invoke("memory_forget_learned", { name });
}

export async function memoryClearHistory(): Promise<void> {
  if (!isTauriEnvironment()) {
    memoryPreview.state.history = [];
    return;
  }
  return invoke("memory_clear_history");
}

export interface QuotaWindow {
  name: string;
  used_percent: number;
  /** Unix seconds */
  resets_at: number | null;
  status: string;
}

export interface Quota {
  windows: QuotaWindow[];
  note: string;
}

export async function quotaClaude(): Promise<Quota> {
  if (!isTauriEnvironment()) {
    const now = Math.floor(Date.now() / 1000);
    return { note: "", windows: [{ name: "Ventana de 5 horas", used_percent: 27, resets_at: now + 7200, status: "allowed" }, { name: "Semana", used_percent: 31, resets_at: now + 4 * 86400, status: "allowed" }] };
  }
  return invoke<Quota>("quota_claude");
}

export async function quotaCodex(): Promise<Quota> {
  if (!isTauriEnvironment()) throw new Error("Solo disponible en la app de escritorio");
  return invoke<Quota>("quota_codex");
}

export interface OpenRouterQuota {
  label: string;
  usage: number;
  limit: number | null;
  limit_remaining: number | null;
  usage_daily: number;
  usage_weekly: number;
  usage_monthly: number;
  credits_total: number | null;
  credits_used: number | null;
}

export async function quotaOpenrouter(apiKey: string): Promise<OpenRouterQuota> {
  if (!isTauriEnvironment()) throw new Error("Solo disponible en la app de escritorio");
  return invoke<OpenRouterQuota>("quota_openrouter", { apiKey });
}

export interface WebServer {
  port: number;
  /** Program that listens, e.g. node.exe */
  name: string;
  pid: number;
  /** Title of its home page, when it has one */
  title: string;
  status: number;
  server: string;
}

/** Development servers running on this machine that answer HTTP (IPv4 and IPv6). */
export async function webServers(): Promise<WebServer[]> {
  if (!isTauriEnvironment()) {
    return [
      { port: 5173, name: "node.exe", pid: 4242, title: "Control de gastos", status: 200, server: "vite" },
      { port: 3000, name: "node.exe", pid: 4343, title: "API", status: 404, server: "" },
    ];
  }
  return invoke<WebServer[]>("web_servers");
}

// ─── UxPlay iPhone AirPlay Screen Mirroring ────────────────────────────────

export interface UxPlayStatus {
  installed: boolean;
  exe_path: string;
  bonjour_running: boolean;
  server_running: boolean;
  streaming: boolean;
  video_title: string;
  server_name: string;
  resolution: string;
  fps: number;
  renderer: "auto" | "d3d11" | "d3d12" | string;
  ble_enabled: boolean;
  audio_enabled: boolean;
  rotation: "" | "R" | "L" | "I" | string;
  owner?: string | null;
}

export interface UxPlayConfig {
  server_name: string;
  resolution: string;
  fps: number;
  renderer: "auto" | "d3d11" | "d3d12" | string;
  ble_enabled: boolean;
  audio_enabled: boolean;
  rotation: "" | "R" | "L" | "I" | string;
  no_close?: boolean;
  pin?: string;
  custom_exe_path?: string;
}

export interface UxPlaySyncResult {
  streaming: boolean;
  video_title: string;
}

export async function uxplayStatus(): Promise<UxPlayStatus> {
  if (!isTauriEnvironment()) {
    return {
      installed: false,
      exe_path: "",
      bonjour_running: false,
      server_running: false,
      streaming: false,
      video_title: "",
      server_name: "Maquina",
      resolution: "1920x1080",
      fps: 60,
      renderer: "d3d11",
      ble_enabled: true,
      audio_enabled: true,
      rotation: "",
    };
  }
  return invoke<UxPlayStatus>("uxplay_status");
}

export async function uxplayStart(config: UxPlayConfig, owner: string): Promise<UxPlayStatus> {
  if (!isTauriEnvironment()) return uxplayStatus();
  return invoke<UxPlayStatus>("uxplay_start", { config, owner });
}

export async function uxplayStop(owner: string): Promise<UxPlayStatus> {
  if (!isTauriEnvironment()) return uxplayStatus();
  return invoke<UxPlayStatus>("uxplay_stop", { owner });
}

export async function uxplaySyncWindow(owner: string, placement: MirrorPlacement): Promise<UxPlaySyncResult> {
  if (!isTauriEnvironment()) {
    return { streaming: false, video_title: "" };
  }
  return invoke<UxPlaySyncResult>("uxplay_sync_window", { owner, placement });
}

export async function uxplayOpenControlPanel(): Promise<void> {
  if (!isTauriEnvironment()) return;
  return invoke("uxplay_open_control_panel");
}
