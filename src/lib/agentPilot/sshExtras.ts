/**
 * More for saved SSH connections: hosts already in ~/.ssh/config, tunnels, copying files and installing a key.
 * Everything runs the user's own ssh/scp/ssh-keygen in a visible terminal, so passwords and host-key questions are
 * answered there as usual. Pure, tested in Node.
 */

import type { SshDraft } from "../../store/useSshStore";
import { IS_LINUX } from "../platform.ts";

export interface ConfigHost {
  alias: string;
  hostName?: string;
  user?: string;
  port?: number;
  identityFile?: string;
}

/** The concrete hosts of an ssh config file (patterns with * or ? are rules, not hosts, and are skipped). */
export function parseSshConfig(text: string): ConfigHost[] {
  const hosts: ConfigHost[] = [];
  let current: ConfigHost[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const m = /^(\S+)\s*(?:=\s*|\s+)(.+)$/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2].trim().replace(/^"(.*)"$/, "$1");
    if (key === "host") {
      current = value.split(/\s+/).filter((a) => a && !/[*?!]/.test(a)).map((alias) => ({ alias }));
      hosts.push(...current);
      continue;
    }
    if (key === "match") { current = []; continue; }
    for (const host of current) {
      if (key === "hostname" && !host.hostName) host.hostName = value;
      else if (key === "user" && !host.user) host.user = value;
      else if (key === "port" && !host.port && /^\d+$/.test(value)) host.port = Number(value);
      else if (key === "identityfile" && !host.identityFile) host.identityFile = value;
    }
  }
  const seen = new Set<string>();
  return hosts.filter((h) => !seen.has(h.alias.toLowerCase()) && seen.add(h.alias.toLowerCase()));
}

/** A config host as a saved connection: the alias is the address, so ssh applies the rest of the config itself. */
export function draftFromConfig(host: ConfigHost): SshDraft {
  return { name: host.alias, host: host.alias };
}

/** `user@host` (or just host) and the options every ssh-family command needs for a connection. */
function target(c: SshDraft): { dest: string; port?: number; identity?: string } {
  const host = c.host.trim();
  const at = host.lastIndexOf("@");
  const user = c.user?.trim() || (at > 0 ? host.slice(0, at) : "");
  const bare = at > 0 ? host.slice(at + 1) : host;
  return { dest: user ? `${user}@${bare}` : bare, port: c.port, identity: c.identity?.trim() || undefined };
}

const SAFE = /^[\w.@:/\\~+-]+$/;

export function validPort(value: number): boolean {
  return Number.isInteger(value) && value > 0 && value < 65536;
}

/** The shell value of a terminal that only keeps a tunnel open: local port → host:port seen from the server. */
export function tunnelShell(c: SshDraft, localPort: number, remoteHost: string, remotePort: number): string {
  if (!validPort(localPort) || !validPort(remotePort)) throw new Error("Puerto no válido");
  const host = remoteHost.trim() || "localhost";
  if (!/^[\w.-]+$/.test(host)) throw new Error("Servidor de destino no válido");
  const t = target(c);
  const parts = ["-N", "-o", "ExitOnForwardFailure=yes", "-o", "ServerAliveInterval=30", "-L", `${localPort}:${host}:${remotePort}`];
  if (t.port) parts.push("-p", String(t.port));
  if (t.identity) parts.push("-i", t.identity);
  parts.push(t.dest);
  return `ssh:${parts.join(" ")}`;
}

/** PowerShell single-quoted literal. */
const psq = (text: string) => `'${text.replace(/'/g, "''")}'`;

/** POSIX single-quoted literal (bash/zsh/fish read these from the Linux terminal). */
const posixq = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

/** The quoter of the shell that will run the command: PowerShell on Windows, the user's own shell on Linux. */
const q = (shell: SshShell) => (shell === "posix" ? posixq : psq);
export type SshShell = "powershell" | "posix";

/** scp command copying a local file to the server (`up`) or from it (`down`). */
export function scpCommand(c: SshDraft, direction: "up" | "down", local: string, remote: string, shell: SshShell = IS_LINUX ? "posix" : "powershell"): string {
  if (!local.trim() || !remote.trim()) throw new Error("Faltan las rutas");
  if (/[\r\n]/.test(local + remote)) throw new Error("Ruta no válida");
  const sq = q(shell);
  const t = target(c);
  const opts: string[] = [];
  if (t.port) opts.push("-P", String(t.port));
  if (t.identity) opts.push("-i", sq(t.identity));
  const remoteSpec = sq(`${t.dest}:${remote.trim()}`);
  const localSpec = sq(local.trim());
  return ["scp", "-r", ...opts, ...(direction === "up" ? [localSpec, remoteSpec] : [remoteSpec, localSpec])].join(" ");
}

/** Line that appends a public key to the server's authorized_keys (asks the password one last time). */
export function installKeyCommand(c: SshDraft, publicKeyPath: string, shell: SshShell = IS_LINUX ? "posix" : "powershell"): string {
  if (!SAFE.test(publicKeyPath.replace(/ /g, "_"))) throw new Error("Ruta de clave no válida");
  const sq = q(shell);
  const t = target(c);
  const opts: string[] = [];
  if (t.port) opts.push("-p", String(t.port));
  if (t.identity) opts.push("-i", sq(t.identity));
  // the key travels on stdin without the carriage returns Windows adds. No double quotes in the script: Windows
  // PowerShell 5.1 does not escape them when it passes an argument to ssh.exe.
  const script = "umask 077; mkdir -p ~/.ssh; tr -d '\\r' >> ~/.ssh/authorized_keys; echo clave-instalada";
  if (shell === "posix") return `cat ${sq(publicKeyPath)} | ssh ${opts.join(" ")}${opts.length ? " " : ""}${t.dest} ${sq(script)}`;
  return `Get-Content -Raw ${sq(publicKeyPath)} | ssh ${opts.join(" ")}${opts.length ? " " : ""}${t.dest} ${sq(script)}`;
}

/** Line that creates an ed25519 key pair in ~/.ssh (ssh-keygen asks for an optional passphrase). */
export function keygenCommand(comment: string, shell: SshShell = IS_LINUX ? "posix" : "powershell"): string {
  const safe = comment.replace(/[^\w.@-]/g, "") || "maquina";
  if (shell === "posix") return `ssh-keygen -t ed25519 -f ~/.ssh/id_ed25519 -C ${posixq(safe)}`;
  return `ssh-keygen -t ed25519 -f "$env:USERPROFILE\\.ssh\\id_ed25519" -C ${psq(safe)}`;
}
