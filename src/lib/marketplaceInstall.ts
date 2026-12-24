import type { team, TeamProfile, TeamAgent, McpServer } from "./team.ts";
import { pluginServers, routineSchedule, type AgentListing, type SkillListing, type PluginListing, type MarketplaceEntry, type MarketplaceCatalog, type SkillPackage, type InstallReceipt } from "./marketplace.ts";

export type MarketplaceBackend = Pick<typeof team, "list" | "save" | "remove" | "extensions" | "mcpSave" | "mcpRemove" | "saveRoutine" | "routineAction"> & {
  package: (agentId: string, slug: string, files: [string, string][] | null) => Promise<void>;
  loadPackage: (entry: SkillListing) => Promise<SkillPackage>;
  readReceipts: () => InstallReceipt[];
  writeReceipts: (receipts: InstallReceipt[]) => void;
};
const locks = new WeakMap<MarketplaceBackend, Map<string, Promise<unknown>>>();
async function exclusive<T>(api: MarketplaceBackend, key: string, action: () => Promise<T>): Promise<T> {
  let map = locks.get(api); if (!map) { map = new Map(); locks.set(api, map); }
  const previous = map.get(key) || Promise.resolve();
  const next = previous.catch(() => {}).then(action); map.set(key, next);
  try { return await next; } finally { if (map.get(key) === next) map.delete(key); }
}
function receiptFor(api: MarketplaceBackend, entryId: string, agentId?: string) { return api.readReceipts().find(r => r.entryId === entryId && (!agentId || r.agentId === agentId)); }
function remember(api: MarketplaceBackend, receipt: InstallReceipt) {
  api.writeReceipts([...api.readReceipts().filter(r => r.entryId !== receipt.entryId || r.agentId !== receipt.agentId), receipt]);
  return receipt;
}
function receipt(entry: MarketplaceEntry, agentId: string): InstallReceipt {
  return { entryId: entry.id, agentId, version: entry.version, installedAt: Date.now(), packages: [], servers: [], routineIds: [] };
}
async function target(api: MarketplaceBackend, agentId: string): Promise<TeamAgent> {
  const agent = (await api.list()).find(a => a.id === agentId);
  if (!agent) throw new Error("El bot seleccionado ya no existe");
  return agent;
}
export function installSkill(api: MarketplaceBackend, entry: SkillListing, agentId: string): Promise<InstallReceipt> {
  return exclusive(api, `${agentId}/${entry.id}`, async () => {
    await target(api, agentId);
    const current = receiptFor(api, entry.id, agentId);
    if (current?.version === entry.version) {
      const installed = (await api.extensions(agentId)).skills;
      if (installed.some(s => s.name === entry.slug)) return current;
    }
    const bundle = await api.loadPackage(entry);
    await api.package(agentId, entry.slug, bundle.files.map(f => [f.path, f.content]));
    return remember(api, { ...receipt(entry, agentId), packages: [entry.slug] });
  });
}
export function installAgent(api: MarketplaceBackend, catalog: MarketplaceCatalog, entry: AgentListing, options: { cli: string; name?: string }): Promise<InstallReceipt> {
  return exclusive(api, entry.id, async () => {
    const current = receiptFor(api, entry.id);
    if (current && (await api.list()).some(a => a.id === current.agentId)) return current;
    const dependencies = entry.skills.map(slug => {
      const skill = catalog.entries.find(e => e.id === `skill:${slug}`);
      if (!skill || skill.kind !== "skill") throw new Error(`Falta la dependencia ${slug}`);
      return skill;
    });
    // Fail on invalid schedules or unreadable assets before creating any local bot.
    const schedules = entry.routines.map(r => routineSchedule(r.schedule));
    const bundles = await Promise.all(dependencies.map(skill => api.loadPackage(skill)));
    const profile: TeamProfile = {
      id: "", name: options.name?.trim() || entry.name, title: entry.title, description: entry.description,
      instructions: entry.instructions,
      connection: "cli", cli: options.cli, provider: options.cli === "codex" ? "openai" : "anthropic", avatar: structuredClone(entry.avatar),
      model: "default", effort: "default", permission: "ask", projectDirs: [], createdAt: 0,
      sessionId: null, customCommand: "", queuePaused: true, taskLimit: 4, backups: [], computerUse: false, endpoint: "",
    };
    const agent = await api.save(profile);
    const installed = receipt(entry, agent.id);
    try {
      for (const [i, skill] of dependencies.entries()) {
        await api.package(agent.id, skill.slug, bundles[i].files.map(f => [f.path, f.content]));
        remember(api, { ...receipt(skill, agent.id), packages: [skill.slug] });
        installed.packages.push(skill.slug);
      }
      for (const [i, routine] of entry.routines.entries()) {
        const saved = await api.saveRoutine({ id: "", ownerKind: "agent", owner: agent.id, name: routine.name, instruction: routine.instruction, schedule: schedules[i], runIn: "thread", paused: true, then: [], webhook: null });
        installed.routineIds.push(saved.id);
      }
      // All dependencies are ready before schedules or the queue can run.
      await api.save({ ...agent, queuePaused: false });
      for (const [i, routine] of entry.routines.entries()) if (routine.active) await api.routineAction(installed.routineIds[i], "resume");
      return remember(api, installed);
    } catch (error) {
      try {
        await api.remove(agent.id);
        api.writeReceipts(api.readReceipts().filter(r => r.agentId !== agent.id));
      } catch {
        remember(api, installed);
        throw new Error(`${String(error)}. El bot «${agent.name}» quedó parcialmente instalado; puedes quitarlo desde Instalados.`);
      }
      throw error;
    }
  });
}
export function installPlugin(api: MarketplaceBackend, entry: PluginListing, agentId: string, credentials: Record<string, string>): Promise<InstallReceipt> {
  return exclusive(api, `${agentId}/${entry.id}`, async () => {
    const agent = await target(api, agentId);
    if (agent.connection !== "cli") throw new Error("Las integraciones MCP requieren un bot CLI");
    const configs = pluginServers(entry, credentials);
    const current = (await api.extensions(agentId)).servers;
    const existing = receiptFor(api, entry.id, agentId);
    if (existing && configs.every(c => current.some(s => s.name === c.server.name))) return existing;
    for (const { server } of configs) if (current.some(s => s.name === server.name)) throw new Error(`El servidor «${server.name}» ya existe en este bot`);
    const saved: McpServer[] = [];
    try {
      for (const { server, secrets } of configs) saved.push(await api.mcpSave(agentId, server, secrets));
      return remember(api, { ...receipt(entry, agentId), servers: saved.map(s => s.name), connection: "configured" });
    } catch (error) {
      const residual: string[] = [];
      for (const server of saved) try { await api.mcpRemove(agentId, server.name); } catch { residual.push(server.name); }
      if (residual.length) remember(api, { ...receipt(entry, agentId), servers: residual, connection: "configured" });
      throw error;
    }
  });
}
export function uninstallEntry(api: MarketplaceBackend, catalog: MarketplaceCatalog, entry: MarketplaceEntry, agentId: string): Promise<void> {
  return exclusive(api, `${agentId}/${entry.id}`, async () => {
    const installed = receiptFor(api, entry.id, agentId);
    if (!installed) throw new Error("Esta entrada no está instalada en ese bot");
    if (entry.kind === "agent") {
      await api.remove(agentId);
      api.writeReceipts(api.readReceipts().filter(r => r.agentId !== agentId));
      return;
    }
    if (entry.kind === "skill") {
      const requiredBy = api.readReceipts().find(r => r.agentId === agentId && r.entryId.startsWith("agent:") && (r.packages.includes(entry.slug) || catalog.entries.some(e => e.id === r.entryId && e.kind === "agent" && e.skills.includes(entry.slug))));
      if (requiredBy) throw new Error("El bot instalado necesita esta skill. Puedes editarla desde los ajustes del bot.");
      await api.package(agentId, entry.slug, null);
    } else {
      const actual = (await api.extensions(agentId)).servers;
      for (const name of installed.servers) if (actual.some(s => s.name === name)) await api.mcpRemove(agentId, name);
    }
    api.writeReceipts(api.readReceipts().filter(r => r.entryId !== entry.id || r.agentId !== agentId));
  });
}
