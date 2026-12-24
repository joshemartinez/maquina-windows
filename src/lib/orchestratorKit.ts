/** Pieces the director's tools share. */
import { useWorkspaceStore } from "../store/useWorkspaceStore";
import type { WorkspaceNode } from "../types/workspace";

export interface ToolCall {
  tool: string;
  args: Record<string, unknown>;
}

/** What a running tool can ask about the run it belongs to */
export interface ToolCtx {
  /** False once the user pressed Stop: long waits must end */
  alive: () => boolean;
}

export interface ToolDef {
  name: string;
  /** One line for the system prompt: name(args) and what it does */
  doc: string;
  /** Needs the user's OK when the director is set to ask first: runs code, types into a terminal or closes something */
  sensitive: boolean;
  /** Plain-language line shown on the chat card */
  describe: (a: Record<string, unknown>) => string;
  run: (a: Record<string, unknown>, ctx: ToolCtx) => Promise<string> | string;
}

export const str = (v: unknown): string => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "");
export const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function workspace() {
  return useWorkspaceStore.getState().getActiveWorkspace();
}

/** "w3", a node id, or a title (when only one window matches) */
export function findNode(ref: unknown): WorkspaceNode {
  const text = str(ref);
  const nodes = workspace().nodes;
  if (!text) throw new Error("Falta indicar la ventana (por ejemplo \"w1\")");
  const byId = nodes.find((n) => n.id === text);
  if (byId) return byId;
  const short = /^w(\d+)$/i.exec(text);
  if (short) {
    const node = nodes[Number(short[1]) - 1];
    if (node) return node;
    throw new Error(`No existe la ventana ${text}`);
  }
  const lower = text.toLowerCase();
  const exact = nodes.filter((n) => n.title.toLowerCase() === lower);
  const near = exact.length ? exact : nodes.filter((n) => n.title.toLowerCase().includes(lower));
  if (near.length === 1) return near[0];
  throw new Error(near.length ? `"${text}" coincide con varias ventanas; usa su referencia (w1, w2…)` : `No hay ninguna ventana "${text}"`);
}

export function refOf(node: WorkspaceNode): string {
  return `w${workspace().nodes.findIndex((n) => n.id === node.id) + 1}`;
}

/** Windows paths (C:\x, \\server) and Unix ones count as absolute */
export const isAbsolute = (p: string) => /^([a-zA-Z]:[\\/]|[\\/])/.test(p);

/** Joins with forward slashes, which every Windows API and tool accepts */
export function joinPath(base: string, ...rest: string[]): string {
  const parts = [base, ...rest].filter(Boolean).map((p) => p.replace(/\\/g, "/"));
  return parts.reduce((acc, p) => `${acc.replace(/\/+$/, "")}/${p.replace(/^\/+/, "")}`);
}

/** Absolute path as given, or relative to the active workspace's folder */
export function resolvePath(p: string): string {
  const clean = p.trim();
  if (!clean) throw new Error("Falta la ruta");
  return isAbsolute(clean) ? clean.replace(/\\/g, "/") : joinPath(workspace().rootPath, clean);
}

export function parentOf(p: string): string {
  const parts = p.replace(/\\/g, "/").replace(/\/+$/, "").split("/");
  parts.pop();
  return parts.join("/") || "/";
}

/** Last time (ms) a terminal printed something, kept by the terminal widgets */
export { terminalLastOutputAt } from "../store/useWorkspaceStore";
