import { create } from "zustand";
import { sshSecretDelete, sshSecretSet } from "../lib/tauriBridge";

/** One saved SSH destination. The terminal runs the user's own ssh.exe, so keys and ~/.ssh/config keep working. */
export interface SshConnection {
  id: string;
  name: string;
  user?: string;
  /** Address or name of the server, or a Host alias from ~/.ssh/config */
  host: string;
  port?: number;
  /** Path to a private key (no spaces: the shell string is split on whitespace) */
  identity?: string;
  /** The password itself lives in the Windows Credential Manager, never in this record */
  hasPassword?: boolean;
}

export type SshDraft = Omit<SshConnection, "id" | "hasPassword">;

const KEY = "maquina_ssh_connections_v1";
const LEGACY_KEY = "maquina_ssh_targets_v1";

/** "usuario@servidor" typed in the address box still works: the user part moves to its own field. */
function split(d: SshDraft): { user: string; host: string } {
  const host = d.host.trim();
  const user = d.user?.trim() ?? "";
  const at = host.lastIndexOf("@");
  if (at > 0 && !user) return { user: host.slice(0, at), host: host.slice(at + 1) };
  return { user, host };
}

/** Returns the reason a connection cannot be saved, or null when it is fine. */
export function validateSsh(d: SshDraft): string | null {
  if (!d.name.trim()) return "Ponle un nombre a la conexión";
  const { user, host } = split(d);
  if (!host) return "Falta la dirección del servidor";
  if (/\s/.test(host) || host.includes("@") || host.startsWith("-")) return "La dirección no puede llevar espacios ni «@», ni empezar por «-»";
  if (user && (/\s/.test(user) || user.includes("@") || user.startsWith("-"))) return "El usuario no puede llevar espacios ni «@», ni empezar por «-»";
  if (d.port !== undefined && (!Number.isInteger(d.port) || d.port < 1 || d.port > 65535)) return "El puerto debe estar entre 1 y 65535";
  const key = d.identity?.trim();
  if (key && /\s/.test(key)) return "La ruta de la clave no puede llevar espacios";
  return null;
}

/** The `shell` value a terminal widget understands: handled by resolve_remote_shell in pty.rs */
export function sshShell(c: SshDraft): string {
  const parts: string[] = [];
  if (c.port) parts.push("-p", String(c.port));
  if (c.identity?.trim()) parts.push("-i", c.identity.trim());
  const { user, host } = split(c);
  parts.push(user ? `${user}@${host}` : host);
  return `ssh:${parts.join(" ")}`;
}

function clean(d: SshDraft): SshDraft {
  const { user, host } = split(d);
  return {
    name: d.name.trim(),
    user: user || undefined,
    host,
    port: d.port || undefined,
    identity: d.identity?.trim() || undefined,
  };
}

function isConnection(v: unknown): v is SshConnection {
  if (!v || typeof v !== "object") return false;
  const c = v as Record<string, unknown>;
  return typeof c.id === "string" && typeof c.name === "string" && typeof c.host === "string";
}

/** Earlier versions kept plain strings like "-p 2222 user@host"; keep what they stored. */
function fromLegacy(raw: string): SshConnection | null {
  const tokens = raw.trim().split(/\s+/);
  const host = tokens[tokens.length - 1];
  if (!host || host.startsWith("-")) return null;
  const portAt = tokens.indexOf("-p");
  const keyAt = tokens.indexOf("-i");
  const port = portAt >= 0 ? Number(tokens[portAt + 1]) : undefined;
  return {
    id: crypto.randomUUID(),
    name: host,
    ...split({ name: host, host }),
    port: port && port > 0 && port < 65536 ? port : undefined,
    identity: keyAt >= 0 && tokens[keyAt + 1] ? tokens[keyAt + 1] : undefined,
  };
}

function load(): SshConnection[] {
  try {
    const stored = localStorage.getItem(KEY);
    if (stored) {
      const list = JSON.parse(stored);
      // records saved before the user had its own field keep "usuario@servidor" in `host`
      return Array.isArray(list) ? list.filter(isConnection).map((c) => ({ ...c, ...split(c) })).map((c) => ({ ...c, user: c.user || undefined })) : [];
    }
    const legacy = JSON.parse(localStorage.getItem(LEGACY_KEY) || "[]");
    if (Array.isArray(legacy)) {
      return legacy.flatMap((t) => (typeof t === "string" ? [fromLegacy(t)] : [])).filter((c): c is SshConnection => !!c);
    }
  } catch {
    // storage unavailable or corrupted: start empty
  }
  return [];
}

function save(list: SshConnection[]) {
  try {
    localStorage.setItem(KEY, JSON.stringify(list));
  } catch {
    // the list is a convenience; it lives in memory for this session at least
  }
}

/** string = set it, null = remove it, undefined = leave it as it is */
export type PasswordChange = string | null | undefined;

interface SshState {
  connections: SshConnection[];
  add: (draft: SshDraft, password?: PasswordChange) => SshConnection;
  update: (id: string, draft: SshDraft, password?: PasswordChange) => void;
  remove: (id: string) => void;
}

/** Applies a password change in the credential store and returns the new hasPassword flag. */
function applyPassword(id: string, change: PasswordChange, current: boolean): boolean {
  if (typeof change === "string" && change) {
    void sshSecretSet(id, change).catch(() => {});
    return true;
  }
  if (change === null) {
    void sshSecretDelete(id).catch(() => {});
    return false;
  }
  return current;
}

export const useSshStore = create<SshState>((set, get) => ({
  connections: load(),
  add: (draft, password) => {
    const id = crypto.randomUUID();
    const connection: SshConnection = { id, ...clean(draft), hasPassword: applyPassword(id, password, false) };
    const connections = [...get().connections, connection];
    save(connections);
    set({ connections });
    return connection;
  },
  update: (id, draft, password) => {
    const connections = get().connections.map((c) =>
      c.id === id ? { id, ...clean(draft), hasPassword: applyPassword(id, password, !!c.hasPassword) } : c
    );
    save(connections);
    set({ connections });
  },
  remove: (id) => {
    if (get().connections.find((c) => c.id === id)?.hasPassword) void sshSecretDelete(id).catch(() => {});
    const connections = get().connections.filter((c) => c.id !== id);
    save(connections);
    set({ connections });
  },
}));
