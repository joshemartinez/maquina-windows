import { emitTo, listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { isTauriEnvironment } from './tauriBridge';
import type { Lang } from './i18n';
import type { TeamRequest } from './team';
import type { MascotSource } from '../store/useMascotStore';
import type { DesktopOverlaysPreferences, OverlayActivity } from './desktopOverlays';
import type { MarketQuote } from './marketQuote';
import type { UiStyle } from '../store/useSettingsStore';

export interface DesktopItem {
  id: string; name: string; avatar: MascotSource | null; activity: OverlayActivity;
  preview: string; at: number;
}
export interface DesktopMessage { id: string; text: string; incoming: boolean; error: boolean; author?: string; marketQuotes?: MarketQuote[] }
export interface DesktopModelCatalog {
  key: string;
  connections: { key: string; label: string; available: boolean; hint?: string; freeForm: boolean }[];
  models: { id: string; name: string }[];
  error?: string;
}
/** Public runtime data only: provider credentials and custom commands stay in main. */
export interface DesktopChatState {
  thread: string;
  threads: { id: string; title: string; status: string }[];
  runtime: { key: string; label: string; model: string };
  context: { tokens: number; window: number } | null;
  canCompact: boolean;
  working: boolean;
  catalog?: DesktopModelCatalog;
}
/** What the dynamic island shows besides the bots: a voice conversation, dictation and recordings. */
export interface DesktopIslandState {
  voice: { agentId: string; name: string; avatar: MascotSource | null; phase: 'starting' | 'listening' | 'thinking' | 'speaking'; muted: boolean; error: string | null } | null;
  dictation: 'recording' | 'loading' | 'transcribing' | null;
  /** screen recording (Estudio): `since` is when the shown time started counting, `elapsed` the time while paused */
  screen: { phase: 'countdown' | 'recording' | 'paused' | 'saving'; since: number; elapsed: number; /** the 3-2-1 before it starts (0: about to) */ count?: number } | null;
  /** terminal session recording */
  terminal: { name: string; since: number } | null;
  /** CLI agents (Claude Code, Codex…) in Maquina's terminals that are working, waiting for a yes or no, or done */
  agents: { paneId: string; program: string; tool?: string; project: string; status: 'working' | 'blocked' | 'done'; since: number }[];
  /** active routines that run within the hour, soonest first */
  routines: { id: string; name: string; at: number }[];
  /** workflow runs in progress or waiting for an approval */
  workflows: { id: string; name: string; done: number; total: number; waiting: { step: string; question: string } | null }[];
  /** usage windows at 80 % or more */
  quota: { source: string; name: string; window: string; percent: number; resetsAt: number | null }[];
  /** the fullest usage window of Claude Code and Codex (null: not signed in) and when it renews, for the resting screens */
  usage: { claude: number | null; codex: number | null; claudeReset: number | null; codexReset: number | null } | null;
  /** the local web servers running now, for the «Servidores» resting screen */
  servers: { port: number; title: string }[] | null;
  /** the next active routine, however far ahead, for the «Próxima rutina» resting screen */
  nextRoutine: { name: string; at: number } | null;
  timer: import('../store/useIslandTimerStore').IslandTimer | null;
  /** the last long shell command that ended */
  command: (import('../store/useTerminalCommandsStore').FinishedCommand & { pane: string }) | null;
  /** the last local web server that started */
  server: { port: number; title: string; server: string; at: number } | null;
  /** the watched market quotes */
  quotes: { symbol: string; name: string; price: string; changePercent: number | null }[];
  /** voice models being downloaded */
  downloads: { id: string; name: string; progress: number; phase: 'download' | 'extract' }[];
  /** text dictated from the island, back for it to copy or send to a bot */
  dictated: { text: string; at: number } | null;
  /** the shortcut that calls up the composer, as shown to the user */
  shortcut: string;
}
export interface DesktopSnapshot {
  preferences: DesktopOverlaysPreferences;
  items: DesktopItem[];
  requests: TeamRequest[];
  conversations: Record<string, DesktopMessage[]>;
  chats?: Record<string, DesktopChatState>;
  dockDictation?: { source: string; id: string; thread: string; text: string; at: string } | null;
  dockDictationOwner?: string | null;
  dockDictationNotice?: { message: string; at: number } | null;
  lang: Lang;
  tint: string;
  /** the main window's interface style, so the notch and the dock dress the same way */
  ui?: UiStyle;
  /** the main window is in dark mode; the dock takes the same mode */
  dark?: boolean;
  /** the main window's colour mode */
  mode?: 'dark' | 'light' | 'soft';
  /** the dock's colours (CSS custom properties), resolved from the main window's theme and mode */
  palette?: Record<string, string>;
  island?: DesktopIslandState;
}
export type DesktopAction =
  | { type: 'select' | 'open' | 'stop' | 'read'; id: string; thread?: string }
  | { type: 'send'; id: string; text: string; thread?: string; files?: { name: string; data: string }[] }
  | { type: 'thread-select'; id: string; thread: string }
  | { type: 'new-chat' | 'compact'; id: string; thread: string }
  | { type: 'models-load'; id: string; key?: string }
  | { type: 'model-set'; id: string; key: string; model: string }
  | { type: 'dock-dictation-start'; id: string; thread: string }
  | { type: 'dock-dictation-taken'; at: string }
  | { type: 'answer'; id: string; answer: { text?: string; allow?: boolean } }
  | { type: 'preferences'; patch: Partial<DesktopOverlaysPreferences> }
  | { type: 'settings' | 'refresh' | 'close' }
  | { type: 'voice'; op: 'end' | 'mute' | 'interrupt' }
  | { type: 'screen'; op: 'stop' | 'pause' }
  | { type: 'dictation-stop' | 'terminal-stop' }
  /** the island's quick actions: dictate back to the island, record the whole screen, talk to a bot */
  | { type: 'dictation-start' | 'screen-start' }
  | { type: 'voice-start'; id: string }
  | { type: 'terminal-agent'; paneId: string; op: 'yes' | 'no' | 'show' }
  | { type: 'routine'; id: string; op: 'run' | 'open' }
  | { type: 'workflow'; id: string; step?: string; op: 'approve' | 'reject' | 'open' }
  | { type: 'timer'; op: 'start' | 'pause' | 'resume' | 'cancel' | 'add' | 'next'; minutes?: number; pomodoro?: boolean }
  | { type: 'open-server'; port: number }
  | { type: 'download-cancel'; id: string }
  | { type: 'unwatch-quote'; symbol: string };

/** Request/ack keeps drafts intact on failed sends and prevents optimistic approvals. */
export async function desktopAction(action: DesktopAction): Promise<void> {
  if (!isTauriEnvironment()) return;
  const source = getCurrentWindow().label;
  const token = crypto.randomUUID();
  let unlisten: (() => void) | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      void listen<{ token: string; error?: string }>('desktop-overlay-result', e => {
        if (e.payload.token === token) e.payload.error ? reject(new Error(e.payload.error)) : resolve();
      }, { target: source }).then(fn => {
        unlisten = fn;
        timeout = setTimeout(() => reject(new Error('Maquina no respondió. Inténtalo de nuevo.')), 30000);
        void emitTo('main', 'desktop-overlay-action', { action, source, token }).catch(reject);
      }).catch(reject);
    });
  } finally { unlisten?.(); if (timeout) clearTimeout(timeout); }
}
