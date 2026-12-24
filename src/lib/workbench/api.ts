import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { isTauriEnvironment } from "../tauriBridge";

/** Typed calls to the project panel's backend (src-tauri/src/workbench.rs and git_more.rs). */

const native = () => isTauriEnvironment();
const call = <T>(command: string, args?: Record<string, unknown>) => invoke<T>(command, args);

// ---------- files ----------

export interface ProjectFiles { files: string[]; truncated: boolean }
export const listProjectFiles = async (root: string): Promise<ProjectFiles> => {
  if (!native()) return { files: [], truncated: false };
  const result = await call<ProjectFiles>("wb_list_files", { root });
  return { files: Array.isArray(result?.files) ? result.files : [], truncated: !!result?.truncated };
};

export interface SearchOptions { regex: boolean; caseSensitive: boolean; wholeWord: boolean; include: string; exclude: string }
export interface LineMatch { line: number; text: string; ranges: [number, number][] }
export interface FileMatches { path: string; matches: LineMatch[] }
export interface SearchResults { files: FileMatches[]; total: number; truncated: boolean; searchedFiles: number }
export const searchProject = (root: string, query: string, options: SearchOptions, maxMatches?: number) =>
  native() ? call<SearchResults>("wb_search", { query: { root, query, ...options, maxMatches } }) : Promise.resolve({ files: [], total: 0, truncated: false, searchedFiles: 0 });

export interface ReplaceResult { filesChanged: number; replacements: number; failed: string[] }
export const replaceInProject = (root: string, files: string[], query: string, replacement: string, options: SearchOptions) =>
  call<ReplaceResult>("wb_replace", { request: { root, files, query, replacement, regex: options.regex, caseSensitive: options.caseSensitive, wholeWord: options.wholeWord } });

export const copyPath = (from: string, to: string) => call<void>("wb_copy_path", { from, to });

export const pathsExist = (base: string, candidates: string[]) => native() ? call<(string | null)[]>("wb_paths_exist", { base, candidates }) : Promise.resolve(candidates.map(() => null));

export interface FsChange { root: string; paths: string[]; overflow: boolean; git: boolean }
/** Calls `onChange` when files under `root` change; returns a function that stops watching. */
export function watchProject(root: string, onChange: (change: FsChange) => void): () => void {
  if (!native() || !root) return () => {};
  let stopped = false;
  let unlisten: UnlistenFn | undefined;
  void listen<FsChange>("workbench-fs", (event) => { if (event.payload.root === root) onChange(event.payload); }).then((fn) => {
    if (stopped) fn(); else unlisten = fn;
  });
  void call("wb_watch", { root }).catch(() => {});
  return () => {
    stopped = true;
    unlisten?.();
    void call("wb_unwatch", { root }).catch(() => {});
  };
}

// ---------- git ----------

export interface StatusEntry {
  path: string; origPath: string | null; index: string; worktree: string;
  staged: boolean; unstaged: boolean; untracked: boolean; conflicted: boolean;
}
export interface StatusEx {
  isRepo: boolean; root: string; branch: string; detached: boolean; head: string; hasCommits: boolean;
  upstream: string | null; ahead: number; behind: number; files: StatusEntry[];
  operation: "" | "merge" | "rebase" | "cherry-pick" | "revert"; stashCount: number; remotes: string[];
}
const EMPTY_STATUS: StatusEx = { isRepo: false, root: "", branch: "", detached: false, head: "", hasCommits: false, upstream: null, ahead: 0, behind: 0, files: [], operation: "", stashCount: 0, remotes: [] };
export const gitStatus = async (repoPath: string): Promise<StatusEx> => {
  if (!native()) return EMPTY_STATUS;
  const status = await call<StatusEx>("git_status_ex", { repoPath });
  // anything that is not a status (an older backend) reads as "no repository"
  if (!status || typeof status !== "object" || Array.isArray(status) || !Array.isArray(status.files)) return EMPTY_STATUS;
  return status;
};

export type GitAction =
  | { op: "fetch" }
  | { op: "pull"; rebase: boolean }
  | { op: "push"; setUpstream: boolean; forceWithLease: boolean }
  | { op: "discard"; paths: string[] }
  | { op: "clean"; paths: string[] }
  | { op: "commit"; message: string; amend: boolean }
  | { op: "undoLastCommit" }
  | { op: "stashPush"; message: string | null; includeUntracked: boolean; paths: string[] | null }
  | { op: "stashApply"; index: number; pop: boolean }
  | { op: "stashDrop"; index: number }
  | { op: "checkout"; target: string }
  | { op: "checkoutRemote"; remoteBranch: string }
  | { op: "branchCreate"; name: string; start: string | null; checkout: boolean }
  | { op: "branchDelete"; name: string; force: boolean }
  | { op: "branchRename"; from: string; to: string }
  | { op: "merge"; branch: string }
  | { op: "revert"; hash: string }
  | { op: "cherryPick"; hash: string }
  | { op: "tagCreate"; name: string; target: string; message: string | null }
  | { op: "tagDelete"; name: string }
  | { op: "pushTag"; name: string }
  | { op: "abort" }
  | { op: "continue" }
  | { op: "takeSide"; path: string; theirs: boolean }
  | { op: "markResolved"; paths: string[] };
export const gitAction = (repoPath: string, action: GitAction) => call<string>("git_action", { repoPath, action });

export const gitApplyPatch = (repoPath: string, patch: string, cached: boolean, reverse: boolean) => call<void>("git_apply_patch", { repoPath, patch, cached, reverse });

export interface GraphCommit { hash: string; short: string; parents: string[]; author: string; email: string; timestamp: number; subject: string; refs: string[] }
export const gitLogGraph = (repoPath: string, opts: { limit?: number; skip?: number; all?: boolean; path?: string } = {}) =>
  native() ? call<GraphCommit[]>("git_log_graph", { repoPath, limit: opts.limit ?? 200, skip: opts.skip ?? 0, all: opts.all ?? true, path: opts.path ?? null }) : Promise.resolve([]);

export interface CommitFile { path: string; status: string; added: number | null; removed: number | null }
export interface CommitDetails { hash: string; parents: string[]; author: string; email: string; timestamp: number; message: string; files: CommitFile[] }
export const gitCommitDetails = (repoPath: string, hash: string) => call<CommitDetails>("git_commit_details", { repoPath, hash });
export const gitCommitDiff = (repoPath: string, hash: string, path?: string) => call<string>("git_commit_diff", { repoPath, hash, path: path ?? null });
/** A file at a commit, in the index (":0") or on a side of a conflict (":1" base, ":2" ours, ":3" theirs). */
export const gitShowFile = (repoPath: string, rev: string, path: string) => native() ? call<string | null>("git_show_file", { repoPath, rev, path }) : Promise.resolve(null);

export interface BlameRange { start: number; count: number; hash: string; author: string; timestamp: number; summary: string }
export const gitBlame = (repoPath: string, path: string, contents?: string) => call<BlameRange[]>("git_blame", { repoPath, path, contents: contents ?? null });

export interface BranchRef { name: string; hash: string; upstream: string | null; ahead: number; behind: number; gone: boolean; current: boolean; timestamp: number; subject: string }
export interface Refs { local: BranchRef[]; remote: BranchRef[]; tags: BranchRef[] }
export const gitRefs = (repoPath: string) => native() ? call<Refs>("git_refs", { repoPath }) : Promise.resolve({ local: [], remote: [], tags: [] });

export interface StashItem { index: number; message: string; timestamp: number }
export const gitStashList = (repoPath: string) => native() ? call<StashItem[]>("git_stash_list", { repoPath }) : Promise.resolve([]);
export const gitStashDiff = (repoPath: string, index: number) => call<string>("git_stash_diff", { repoPath, index });

export interface Finding { kind: "secret" | "debug" | "conflict" | "large" | "env"; path: string; line: number; text: string }
export const gitPrecommitScan = (repoPath: string) => native() ? call<Finding[]>("git_precommit_scan", { repoPath }) : Promise.resolve([]);

export interface Overlap { path: string; owners: string[] }
export const gitWorktreeOverlap = (repoPath: string) => native() ? call<Overlap[]>("git_worktree_overlap", { repoPath }) : Promise.resolve([]);

export interface TurnCommit { to: string; files: string[]; message: string }
export const gitCommitTurns = (repoPath: string, turns: TurnCommit[]) => call<string[]>("git_commit_turns", { repoPath, turns });

export type GhAction =
  | { op: "status" }
  | { op: "prList" }
  | { op: "prView"; number: number }
  | { op: "prCreate"; title: string; body: string; base: string | null; draft: boolean }
  | { op: "prCheckout"; number: number }
  | { op: "prComment"; number: number; body: string }
  | { op: "prMerge"; number: number; method: "merge" | "squash" | "rebase" };
export const ghAction = <T = unknown>(repoPath: string, action: GhAction) => call<T>("gh_action", { repoPath, action });

/** Error text without the "Error: " prefix Tauri adds. */
export const errorText = (error: unknown) => String(error).replace(/^Error:\s*/, "");
