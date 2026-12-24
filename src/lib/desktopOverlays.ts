export type DockEdge = 'left' | 'right' | 'top';
/** What the dynamic island does at rest (IslandIdle.tsx) */
export type IslandIdleStyle = 'empty' | 'breathe' | 'edge' | 'aurora' | 'eyes' | 'beat' | 'stars' | 'wave'
  | 'comet' | 'ripple' | 'scan' | 'fireflies' | 'rain' | 'dots' | 'sunset' | 'shimmer' | 'orbit' | 'ecg'
  // screens with information
  | 'clock' | 'battery' | 'clockBattery' | 'system' | 'network' | 'usage' | 'routine' | 'inbox' | 'disk' | 'breaks'
  | 'date' | 'utc' | 'batteryTime' | 'aiReset' | 'topProcess' | 'ping' | 'wifi' | 'servers' | 'uptime' | 'lastReply';
const IDLE_STYLES: IslandIdleStyle[] = ['empty', 'breathe', 'edge', 'aurora', 'eyes', 'beat', 'stars', 'wave',
  'comet', 'ripple', 'scan', 'fireflies', 'rain', 'dots', 'sunset', 'shimmer', 'orbit', 'ecg',
  'clock', 'battery', 'clockBattery', 'system', 'network', 'usage', 'routine', 'inbox', 'disk', 'breaks',
  'date', 'utc', 'batteryTime', 'aiReset', 'topProcess', 'ping', 'wifi', 'servers', 'uptime', 'lastReply'];

/** Stored as part of Maquina preferences. null items means the initial automatic selection. */
export interface DesktopOverlaysPreferences {
  dockEnabled: boolean;
  /** true: the dock shows only while Maquina is minimized or closed into the tray; false: also with Maquina open */
  dockOnlyWhenAway: boolean;
  dockScale: number;
  /** "top": the dock lies along the top edge of the screen (where the notch used to be) */
  edge: DockEdge;
  position: number;
  autoHide: boolean;
  monitor: string;
  items: string[] | null;
  showFinished: boolean;
  /** the dynamic island at the top centre of the screen: bots working, waiting for you, new replies, voice and recordings */
  islandEnabled: boolean;
  /** true: the island shows only while Maquina is minimized or closed into the tray */
  islandOnlyWhenAway: boolean;
  /** true: with nothing going on the island leaves the screen instead of resting as an empty pill */
  islandHideIdle: boolean;
  /** what the resting pill does: nothing, or a quiet animation in the accent colour */
  islandIdleStyle: IslandIdleStyle;
  /** global shortcut that calls up the island's composer from any app ("" = none) */
  islandShortcut: string;
  /** true once the user picked the shortcut themselves; until then it follows the default (Alt+Shift+Space became F1) */
  islandShortcutChosen: boolean;
  /** what else the island follows */
  islandTerminals: boolean;
  islandRoutines: boolean;
  islandQuota: boolean;
  islandCommands: boolean;
  islandServers: boolean;
  /** market symbols the island keeps quoting (BTC-USD, AAPL…) */
  islandQuotes: string[];
}

export const DEFAULT_DESKTOP_OVERLAYS: DesktopOverlaysPreferences = {
  dockEnabled: true,
  dockOnlyWhenAway: true,
  dockScale: 100, edge: 'right', position: 0.5, autoHide: false,
  monitor: 'primary', items: null, showFinished: true,
  islandEnabled: true, islandOnlyWhenAway: true, islandHideIdle: true, islandIdleStyle: 'empty', islandShortcut: 'F1', islandShortcutChosen: false,
  islandTerminals: true, islandRoutines: true, islandQuota: true, islandCommands: true, islandServers: true, islandQuotes: [],
};

export function normalizeDesktopOverlays(value: unknown): DesktopOverlaysPreferences {
  const v = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const number = (key: keyof DesktopOverlaysPreferences, min: number, max: number) =>
    typeof v[key] === 'number' && Number.isFinite(v[key]) ? Math.min(max, Math.max(min, v[key] as number)) : DEFAULT_DESKTOP_OVERLAYS[key] as number;
  const bool = (key: keyof DesktopOverlaysPreferences) => typeof v[key] === 'boolean' ? v[key] as boolean : DEFAULT_DESKTOP_OVERLAYS[key] as boolean;
  return {
    dockEnabled: bool('dockEnabled'), dockOnlyWhenAway: bool('dockOnlyWhenAway'), showFinished: bool('showFinished'),
    islandEnabled: bool('islandEnabled'), islandOnlyWhenAway: bool('islandOnlyWhenAway'), islandHideIdle: bool('islandHideIdle'),
    islandIdleStyle: IDLE_STYLES.includes(v.islandIdleStyle as IslandIdleStyle) ? v.islandIdleStyle as IslandIdleStyle : 'empty',
    islandShortcut: typeof v.islandShortcut === 'string' && (v.islandShortcutChosen === true || v.islandShortcut !== 'Alt+Shift+Space')
      ? v.islandShortcut.slice(0, 60) : DEFAULT_DESKTOP_OVERLAYS.islandShortcut,
    islandShortcutChosen: v.islandShortcutChosen === true,
    islandTerminals: bool('islandTerminals'), islandRoutines: bool('islandRoutines'), islandQuota: bool('islandQuota'),
    islandCommands: bool('islandCommands'), islandServers: bool('islandServers'),
    islandQuotes: Array.isArray(v.islandQuotes) ? [...new Set(v.islandQuotes.filter((q): q is string => typeof q === 'string' && /^[\w.^=:-]{1,24}$/.test(q)).map(q => q.toUpperCase()))].slice(0, 8) : [],
    dockScale: number('dockScale', 70, 140),
    edge: v.edge === 'left' || v.edge === 'top' ? v.edge : 'right', position: number('position', 0, 1), autoHide: bool('autoHide'),
    monitor: typeof v.monitor === 'string' ? v.monitor : 'primary',
    items: Array.isArray(v.items) ? [...new Set(v.items.filter((id): id is string => typeof id === 'string'))] : null,
  };
}

export function dockItems<T extends { id: string }>(ids: string[] | null, available: T[]): T[] {
  if (ids === null) return available.slice(0, 6);
  const byId = new Map(available.map(item => [item.id, item]));
  return ids.flatMap(id => byId.has(id) ? [byId.get(id)!] : []);
}

/** A reply's first words as plain text for the dock's one-line previews: no markdown marks, code fences or link targets. */
export function plainPreview(text: string, max = 220): string {
  const plain = text
    .replace(/\r\n?/g, '\n')
    .replace(/(^|\n)(```|~~~)[^\n]*\n?/g, '$1') // fence lines (their code stays readable)
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1') // images: their description
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1') // links: their text
    .replace(/`([^`\n]+)`/g, '$1')
    .split('\n')
    .map(line => line.trim()
      .replace(/^#{1,6}\s+/, '').replace(/^(>\s*)+/, '').replace(/^([-*+]|\d+[.)])\s+/, '').replace(/^\[[ xX]\]\s+/, '')
      .replace(/^\|.*\|$/, '').replace(/^([-*_]\s*){3,}$/, ''))
    .filter(Boolean)
    .join(' ')
    .replace(/(\*\*|__|~~)(.+?)\1/g, '$2')
    .replace(/(^|[\s(])[*_]([^*_\s][^*_]*?)[*_](?=[\s).,!?:;]|$)/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.slice(0, max);
}

export type OverlayActivity = 'waiting' | 'working' | 'unread' | 'queued' | 'idle' | 'error';
export function overlayActivity(agent: { status: string; queued: number }, request: boolean, unread: boolean): OverlayActivity {
  return request || agent.status === 'waiting' ? 'waiting' : agent.status === 'working' ? 'working' : unread ? 'unread' : agent.queued ? 'queued' : 'idle';
}

export const ACTIVITY_LABEL: Record<OverlayActivity, string> = {
  waiting: 'Necesita tu respuesta', working: 'Trabajando', unread: 'Respuesta nueva', queued: 'En cola', idle: 'Disponible', error: 'Error en la última tarea',
};
