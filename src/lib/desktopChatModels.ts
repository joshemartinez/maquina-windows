import { ACP_CLIS, CLI_LABEL, TEAM_CLIS, team, type TeamAgent } from './team';
import { KEY_PROVIDERS, providerCredentials, providerIds, providerLabel } from './aiProviders';
import { aiCliAgents, aiCliModels, aiListModels } from './tauriBridge';
import { useSettingsStore } from '../store/useSettingsStore';
import type { DesktopModelCatalog } from './desktopOverlayBridge';

export const desktopRuntimeKey = (agent: TeamAgent) => agent.connection === 'cli' ? `cli:${agent.cli}` : `api:${agent.provider}`;

/** Resolve models in main so the auxiliary webview never needs credentials or provider IPC permissions. */
export async function loadDesktopChatModels(agent: TeamAgent, key = desktopRuntimeKey(agent)): Promise<DesktopModelCatalog> {
  const providers = useSettingsStore.getState().providers;
  const detected = await Promise.allSettled([aiCliAgents(), team.detectClis()]);
  const installed = new Set<string>();
  if (detected[0].status === 'fulfilled') detected[0].value.filter(c => c.installed).forEach(c => installed.add(c.id));
  if (detected[1].status === 'fulfilled') Object.entries(detected[1].value).filter(([, found]) => found).forEach(([id]) => installed.add(id));
  const connections: DesktopModelCatalog['connections'] = TEAM_CLIS.filter(id => id !== 'acp' || !!agent.customCommand).map(id => ({
    key: `cli:${id}`, label: CLI_LABEL[id] ?? id, available: id === 'acp' || installed.has(id),
    hint: id !== 'acp' && !installed.has(id) ? 'No está instalado' : undefined, freeForm: ACP_CLIS.has(id),
  }));
  for (const id of [...new Set([...providerIds(providers), ...(agent.provider === 'custom' || agent.endpoint ? ['custom'] : [])])]) {
    const available = id === 'custom' ? !!agent.endpoint : !KEY_PROVIDERS.includes(id) || !!providerCredentials(id, providers).apiKey;
    connections.push({ key: `api:${id}`, label: `${id === 'custom' ? 'Personalizado' : providerLabel(id, providers)} (API)`, available,
      hint: available ? undefined : 'Falta la clave', freeForm: id === 'custom' });
  }
  const connection = connections.find(c => c.key === key);
  if (!connection) throw new Error('Proveedor no disponible');
  const result: DesktopModelCatalog = { key, connections, models: [] };
  if (!connection.available) return { ...result, error: connection.hint };
  try {
    if (key.startsWith('cli:')) {
      result.models = connection.freeForm ? [] : await aiCliModels(key.slice(4));
      if (!result.models.some(m => m.id === 'default')) result.models.unshift({ id: 'default', name: 'Predeterminado' });
    } else if (!connection.freeForm) {
      const provider = key.slice(4);
      const creds = providerCredentials(provider, providers);
      result.models = await aiListModels({ provider, ...creds, endpoint: desktopRuntimeKey(agent) === key && agent.endpoint ? agent.endpoint : creds.endpoint });
    }
    // Only the public model id and name cross the window boundary.
    result.models = result.models.map(m => ({ id: m.id, name: m.name || m.id }));
  } catch (e) { result.error = String(e).replace(/^Error:\s*/, ''); }
  return result;
}
