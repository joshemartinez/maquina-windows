/**
 * Environment variables of a space: given to every new terminal of the space, with secret values kept in the
 * Windows Credential Manager instead of a .env file. Also notices commands that would print or commit them, and
 * secret values showing up in a terminal. Pure, tested in Node.
 */

export interface EnvVar {
  name: string;
  /** Plain value (secrets keep theirs in the credential store, never here) */
  value?: string;
  secret: boolean;
}

const RESERVED = new Set(["PATH", "PATHEXT", "COMSPEC", "SYSTEMROOT", "WINDIR", "TERM", "COLORTERM", "MAQUINA_WORKSPACE"]);

/** Why a name cannot be used, or null when it is fine (the same rules as the backend). */
export function envNameProblem(name: string, others: string[] = []): string | null {
  if (!name) return "Ponle un nombre";
  if (name.length > 128) return "El nombre es demasiado largo";
  if (/^\d/.test(name)) return "No puede empezar por un número";
  if (!/^[A-Za-z0-9_]+$/.test(name)) return "Solo letras, números y _";
  if (RESERVED.has(name.toUpperCase())) return "Esa variable la usa el sistema";
  if (others.some((o) => o.toUpperCase() === name.toUpperCase())) return "Ya existe una variable con ese nombre";
  return null;
}

/** The variables a new terminal gets: plain values plus the secrets that could be read. */
export function buildEnv(vars: EnvVar[], secrets: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const v of vars) {
    if (envNameProblem(v.name)) continue;
    const value = v.secret ? secrets[v.name] : v.value;
    if (typeof value === "string") env[v.name] = value;
  }
  return env;
}

/** Secrets whose value appears in `text` (values shorter than 6 characters are too common to tell). */
export function leakedSecrets(text: string, secrets: Record<string, string>): string[] {
  if (!text) return [];
  return Object.entries(secrets).filter(([, value]) => value.length >= 6 && text.includes(value)).map(([name]) => name);
}

/** A reason to stop and ask before running a command that would print secret variables or commit an env file. */
export function envGuardReason(command: string, secretNames: string[]): string | null {
  const cmd = command.trim();
  if (!cmd) return null;
  if (/\bgit\s+add\b[^\n]*(?:^|\s|\/|\\)\.env(?:\.[\w-]+)?(?:\s|$)/i.test(cmd) && !/\.env\.(?:example|sample|template)\b/i.test(cmd)) {
    return "Vas a añadir un archivo .env a git: suele llevar claves que no deben subirse.";
  }
  if (/^(?:printenv|env|set|Get-ChildItem\s+env:|gci\s+env:|ls\s+env:|dir\s+env:)\s*$/i.test(cmd) && secretNames.length) {
    return "Este comando imprime todas las variables, también los secretos de este espacio.";
  }
  for (const name of secretNames) {
    const refs = [`$env:${name}`, `$${name}`, `\${${name}}`, `%${name}%`];
    const lower = cmd.toLowerCase();
    const mentions = refs.some((ref) => lower.includes(ref.toLowerCase()));
    if (mentions && /^(?:echo|write-host|write-output|printf|print|cat|type)\b/i.test(cmd)) {
      return `Este comando muestra el secreto ${name} en pantalla.`;
    }
  }
  return null;
}
