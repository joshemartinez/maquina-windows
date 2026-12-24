import snapshot from "../data/cliCatalog.json" with { type: "json" };
export type CliManager = "npm" | "uv" | "pipx" | "winget" | "brew";
export type CliAction = "install" | "update" | "uninstall";
export interface CliInstallMethod { manager: CliManager; package: string; platforms: string[]; python?: string }
export interface CliToolDefinition { id: string; name: string; command: string; description: string; docsUrl: string; icon: string; methods: CliInstallMethod[]; packageAliases?: string[]; note?: string }
export interface CliToolStatus { id: string; installed: boolean; path: string; version: string; manager: CliManager | null; package: string | null; availableManagers: CliManager[]; note: string }
export interface CliOperationResult { id: string; action: CliAction; manager: CliManager; package: string; success: boolean; exitCode: number | null; output: string }
export const CLI_CATALOG = snapshot as CliToolDefinition[];
export const CLI_MANAGERS: CliManager[] = ["npm", "uv", "pipx", "winget", "brew"];
export function validCliPackage(manager: CliManager, pkg: string): boolean {
  if (pkg.length > 200 || pkg.includes("..")) return false;
  return (manager === "npm" ? /^(?:@[a-zA-Z0-9][a-zA-Z0-9._-]*\/)?[a-zA-Z0-9][a-zA-Z0-9._-]*$/ : manager === "brew" ? /^[a-zA-Z0-9][a-zA-Z0-9._-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9._-]*){0,2}$/ : /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/).test(pkg);
}
export function normalizeCustomClis(value: unknown): CliToolDefinition[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  return value.slice(0, 100).flatMap((tool: Partial<CliToolDefinition>) => {
    if (!tool || typeof tool.id !== "string" || !/^custom-cli-[a-z0-9-]+$/.test(tool.id) || seen.has(tool.id) || !tool.name || typeof tool.command !== "string" || !tool.command.trim()) return [];
    const methods = (tool.methods ?? []).filter(m => CLI_MANAGERS.includes(m.manager) && validCliPackage(m.manager, m.package));
    if (!methods.length) return [];
    seen.add(tool.id);
    return [{ id: tool.id, name: String(tool.name).slice(0, 100), command: tool.command.slice(0, 1000), description: String(tool.description ?? ""), docsUrl: String(tool.docsUrl ?? ""),
      icon: typeof tool.icon === "string" && tool.icon.startsWith("data:image/svg+xml;") && tool.icon.length < 200000 ? tool.icon : "", methods }];
  });
}
