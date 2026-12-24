import type { McpServer, RoutineSchedule } from "./team.ts";
import type { MascotSource } from "../store/useMascotStore.ts";

export type MarketplaceKind = "agent" | "skill" | "plugin";
interface Listing {
  id: string; slug: string; name: string; description: string; category: string;
  publisher: string; version: string; featured: boolean; license: string; sourceUrl?: string;
}
export interface SkillListing extends Listing { kind: "skill"; sha256: string; skillCount: number; preview: string }
export interface CatalogRoutine { name: string; instruction: string; active: boolean; schedule: { kind: string; time?: string; weekday?: number; day?: number; dayOfMonth?: number; minutes?: number; expr?: string } }
export interface AgentListing extends Listing { kind: "agent"; title: string; instructions: string; skills: string[]; routines: CatalogRoutine[]; avatar: MascotSource; avatarReason: string }
/** `plain` marks a non-secret value (a server address or site name) that stays visible while typing; it is stored like a key. */
export interface AuthField { id: string; label: string; env?: string; header?: string; url?: boolean; plain?: boolean; prefix?: string; placeholder?: string; hint?: string }
export interface PluginAuth { id: string; kind: "key" | "link" | "local"; label: string; fields?: AuthField[]; steps?: string[]; note?: string; docsUrl?: string; docsLabel?: string }
export interface PluginApp { id: string; name: string; description: string; server: { name: string; transport: "stdio" | "http"; command?: string; args?: string[]; url?: string; auth?: PluginAuth[] } }
export interface PluginListing extends Listing { kind: "plugin"; tagline: string; iconUrl?: string; websiteUrl?: string; privacyPolicyUrl?: string; termsUrl?: string; platforms?: string[]; setupNote?: string; serviceName?: string; prompts: { id: string; text: string }[]; apps: PluginApp[] }
export type MarketplaceEntry = SkillListing | AgentListing | PluginListing;
export interface MarketplaceCatalog { schemaVersion: 1; id: string; publisher: string; language: string; version: string; entries: MarketplaceEntry[] }
export interface SkillPackage { id: string; files: { path: string; content: string }[] }
export interface InstallReceipt { entryId: string; agentId: string; version: string; installedAt: number; packages: string[]; servers: string[]; routineIds: string[]; connection?: "configured" | "verified"; toolCount?: number }

/** Display order of the categories. Category sections put the biggest first and "Otros" last. */
export const MARKETPLACE_CATEGORIES: Record<string, string> = {
  productivity: "Productividad", coding: "Programación", "data-analytics": "Datos y análisis", design: "Diseño",
  research: "Investigación", automation: "Automatización", documents: "Documentos", other: "Otros",
};
const normalize = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
export const byName = (a: MarketplaceEntry, b: MarketplaceEntry) => a.name.localeCompare(b.name, "es", { sensitivity: "base", numeric: true });
/** Without a query: featured first, then A-Z. With a query: name matches first (exact, prefix, word, anywhere), then the rest. */
export function filterMarketplace(entries: MarketplaceEntry[], query = "", kind?: MarketplaceKind, category = "all") {
  const words = normalize(query).trim().split(/\s+/).filter(Boolean);
  const phrase = words.join(" ");
  const rank = (entry: MarketplaceEntry) => {
    if (!phrase) return 0;
    const name = normalize(entry.name);
    if (name === phrase || entry.slug === phrase) return 0;
    if (name.startsWith(phrase)) return 1;
    if (name.split(/[\s.-]+/).some(part => part.startsWith(phrase))) return 2;
    return name.includes(phrase) ? 3 : 4;
  };
  return entries.filter(entry => (!kind || entry.kind === kind) && (category === "all" || entry.category === category)
    && words.every(word => normalize(`${entry.name} ${entry.slug} ${entry.kind === "plugin" ? entry.tagline : ""} ${entry.description} ${entry.publisher} ${entry.category} ${MARKETPLACE_CATEGORIES[entry.category] || ""}`).includes(word)))
    .map(entry => ({ entry, rank: rank(entry) }))
    .sort((a, b) => a.rank - b.rank || Number(b.entry.featured) - Number(a.entry.featured) || byName(a.entry, b.entry))
    .map(item => item.entry);
}
/** Groups entries by category: biggest group first, "Otros" last, each group A-Z. */
export function groupByCategory(entries: MarketplaceEntry[]) {
  const order = Object.keys(MARKETPLACE_CATEGORIES);
  const groups = new Map<string, MarketplaceEntry[]>();
  for (const entry of entries) groups.set(entry.category, [...(groups.get(entry.category) || []), entry]);
  return [...groups].map(([id, items]) => ({ id, items: [...items].sort(byName) }))
    .sort((a, b) => Number(a.id === "other") - Number(b.id === "other") || b.items.length - a.items.length || order.indexOf(a.id) - order.indexOf(b.id));
}
export function routineSchedule(schedule: CatalogRoutine["schedule"]): RoutineSchedule {
  const time = schedule.time || "09:00";
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error("Horario de rutina no válido");
  switch (schedule.kind) {
    case "daily": return { kind: "daily", time, days: [] };
    case "weekdays": return { kind: "daily", time, days: [0, 1, 2, 3, 4] };
    case "weekly": {
      const day = schedule.weekday;
      if (day === undefined || day < 0 || day > 6) throw new Error("Día de rutina no válido");
      // Catalog weekday numbers start on Sunday; the native daily schedule starts on Monday.
      return { kind: "daily", time, days: [(day + 6) % 7] };
    }
    case "monthly": {
      const day = schedule.dayOfMonth ?? schedule.day;
      if (!day || day < 1 || day > 31) throw new Error("Día del mes no válido");
      const [hour, minute] = time.split(":").map(Number);
      return { kind: "cron", expr: `${minute} ${hour} ${day} * *` };
    }
    case "interval": if (schedule.minutes && schedule.minutes >= 5) return { kind: "interval", minutes: schedule.minutes }; break;
    case "manual": return { kind: "manual" };
  }
  throw new Error(`Tipo de rutina no compatible: ${schedule.kind}`);
}

export function pluginFields(plugin: PluginListing) {
  return plugin.apps.flatMap(app => (app.server.auth || []).flatMap(auth => (auth.fields || []).map(field => ({ ...field, key: `${app.id}/${field.id}`, appName: app.name, docsUrl: auth.docsUrl }))));
}
export function validMcpUrl(value: string): boolean {
  try { const url = new URL(value); return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !/[\r\n]/.test(value); } catch { return false; }
}
// Build placeholders in the child, after the agent CLI has read its configuration. Some CLIs interpolate
// ${VAR} in their config; putting a header placeholder there could put the credential in process arguments.
export const MCP_BRIDGE_SCRIPT = `const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process');
const cfg=JSON.parse(Buffer.from(process.argv[1],'base64').toString('utf8'));
const bin=path.dirname(process.execPath);
const cli=[path.join(bin,'node_modules/npm/bin/npx-cli.js'),path.resolve(bin,'../lib/node_modules/npm/bin/npx-cli.js')].find(p=>fs.existsSync(p));
if(!cli){console.error('Maquina: Node.js con npm es necesario para iniciar el puente MCP.');process.exit(1)}
const args=[cli,'-y','mcp-remote@0.16.5',cfg.url,'--transport','http-first'];
for(const h of cfg.headers)args.push('--header',h.name+':'+String.fromCharCode(36)+'{'+h.key+'}');
const child=cp.spawn(process.execPath,args,{stdio:'inherit',env:process.env,windowsHide:true});
child.on('error',()=>{console.error('Maquina: no se pudo iniciar el puente MCP.');process.exit(1)});
child.on('exit',code=>process.exit(code===null?1:code));
for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>child.kill(signal));`.replace(/\n/g, "");
/** Credential values go only to the native credential store, never into arguments, receipts or localStorage. */
export function pluginServers(plugin: PluginListing, credentials: Record<string, string>): { server: McpServer; secrets: Record<string, string> }[] {
  return plugin.apps.map(app => {
    const fields = pluginFields({ ...plugin, apps: [app] });
    const secrets: Record<string, string> = {};
    let url = app.server.url || "";
    const headers: { name: string; key: string }[] = [];
    for (const [index, field] of fields.entries()) {
      const value = credentials[field.key]?.trim() || "";
      if (!value) throw new Error(`Falta ${field.label}`);
      if (/[\r\n\0]/.test(value)) throw new Error(`Valor no válido: ${field.label}`);
      if (field.url) { url = value; continue; }
      const key = field.env || `MQ_HEADER_${index}`;
      secrets[key] = `${field.prefix || ""}${value}`;
      if (field.header) headers.push({ name: field.header, key });
    }
    const remote = app.server.transport === "http";
    if (remote && !validMcpUrl(url)) throw new Error("La dirección MCP debe ser http(s) sin credenciales de usuario");
    // mcp-remote supplies OAuth and arbitrary secret headers consistently across the supported CLIs.
    const config = btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify({ url, headers }))));
    const args = remote ? ["-e", MCP_BRIDGE_SCRIPT, config] : [...(app.server.args || [])];
    return { server: { name: app.server.name, command: remote ? "node" : app.server.command || "", args, url: "", secrets: Object.keys(secrets), enabled: true }, secrets };
  });
}

export async function readMarketplaceCatalog(): Promise<MarketplaceCatalog> {
  const response = await fetch("/marketplace/catalog.json", { cache: "no-store" });
  if (!response.ok) throw new Error("No se pudo cargar el catálogo del marketplace");
  const value = await response.json();
  if (value.schemaVersion !== 1 || value.id !== "maquina-marketplace" || !Array.isArray(value.entries)) throw new Error("Catálogo de Maquina no válido");
  return value;
}
export async function readSkillPackage(skill: SkillListing): Promise<SkillPackage> {
  const response = await fetch(`/marketplace/bundles/${encodeURIComponent(skill.slug)}.json`);
  if (!response.ok) throw new Error(`No se pudo leer el paquete ${skill.name}`);
  const bytes = await response.arrayBuffer();
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), b => b.toString(16).padStart(2, "0")).join("");
  if (digest !== skill.sha256) throw new Error(`La integridad del paquete ${skill.name} no coincide con el catálogo`);
  const value = JSON.parse(new TextDecoder().decode(bytes));
  if (value.id !== skill.id || !Array.isArray(value.files)) throw new Error("Paquete de skill no válido");
  return value;
}
