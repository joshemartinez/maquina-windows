import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useSettingsStore } from '../store/useSettingsStore';
import { useTeamStore } from '../store/useTeamStore';
import { useTerminalAgentStore } from '../store/useTerminalAgentStore';
import { useTerminalCommandsStore } from '../store/useTerminalCommandsStore';
import { useTerminalViewStore } from '../store/useTerminalViewStore';
import { useWorkspaceStore } from '../store/useWorkspaceStore';
import { useIslandTimerStore } from '../store/useIslandTimerStore';
import { useVoiceStore } from '../store/useVoiceStore';
import { useViewStore } from '../store/useViewStore';
import { useStudioStore } from '../store/useStudioStore';
import { useBotSidePanelStore } from '../store/useBotSidePanelStore';
import { studio } from './studio/bridge';
import { voiceStart } from './voiceBridge';
import { claimIslandDictation, islandDictationClaimed } from './voiceSink';
import { startConversation } from './voiceConversation';
import { revealTerminalPane } from './terminalFocus';
import { normalizeDesktopOverlays } from './desktopOverlays';
import { openExternalUrl, quotaClaude, quotaCodex, webServers, writePtyData } from './tauriBridge';
import { team } from './team';
import { titleWords } from './terminalAgent';
import { workflows } from './workflows';
import { marketPrice, type MarketQuote } from './marketQuote';
import { useLanguage } from './i18n';
import type { TerminalLayout } from './terminalLayout';
import type { DesktopAction, DesktopIslandState } from './desktopOverlayBridge';

/**
 * The main window's side of the dynamic island's extras: what it gathers for the island (terminal agents, routines,
 * workflows, usage quota, the timer, long commands, new local servers, watched quotes, voice model downloads) and the
 * island's actions on them. Polls run only while the island is on.
 */
type Extras = Omit<DesktopIslandState, 'voice' | 'dictation' | 'screen' | 'terminal'>;

/** Usage windows from this percentage on show on the island */
const QUOTA_FROM = 80;
const MINUTE = 60_000;

/** Whether a terminal pane still exists, in the terminal view or on a canvas. */
function paneExists(paneId: string): boolean {
  const has = (tree: TerminalLayout): boolean => tree.kind === 'pane' ? tree.node.id === paneId : has(tree.first) || has(tree.second);
  return useTerminalViewStore.getState().stations.some((station) => has(station.layout))
    || useWorkspaceStore.getState().workspaces.some((ws) => ws.nodes.some((n) => n.id === paneId));
}

function paneTitle(paneId: string): string {
  const find = (tree: TerminalLayout): string | null => tree.kind === 'pane' ? (tree.node.id === paneId ? tree.node.title : null) : find(tree.first) ?? find(tree.second);
  for (const station of useTerminalViewStore.getState().stations) {
    const title = find(station.layout);
    if (title) return title;
  }
  for (const ws of useWorkspaceStore.getState().workspaces) {
    const node = ws.nodes.find((n) => n.id === paneId);
    if (node) return node.title;
  }
  return '';
}

const localeOf = () => ({ es: 'es-ES', en: 'en-US', zh: 'zh-CN' } as Record<string, string>)[useLanguage.getState().lang] ?? 'es-ES';

export function createIslandFeed(changed: () => void) {
  const prefs = () => useSettingsStore.getState().desktopOverlays;
  const on = (key: 'islandQuota' | 'islandServers' | 'islandRoutines' | 'islandTerminals' | 'islandCommands') => prefs().islandEnabled && prefs()[key];

  let quota: Extras['quota'] = [];
  let usage: Extras['usage'] = null;
  let servers: Extras['servers'] = null;
  let server: Extras['server'] = null;
  let knownPorts: Set<number> | null = null;
  let quotes: Extras['quotes'] = [];
  let runs: Extras['workflows'] = [];
  /** the question of each approval step, from the backend's notice (`run:step`) */
  const questions = new Map<string, string>();
  /** the last text dictated from the island */
  let dictated: Extras['dictated'] = null;
  // a dictation the island started and that ended without text (cancelled, silence) gives the claim back, so the
  // next dictation from Maquina's own shortcut goes where it always goes
  let claimRelease: ReturnType<typeof setTimeout> | undefined;
  let lastStatus = useVoiceStore.getState().status;
  const voiceStatus = useVoiceStore.subscribe((v) => {
    if (v.status === lastStatus) return;
    const was = lastStatus;
    lastStatus = v.status;
    if (claimRelease) { clearTimeout(claimRelease); claimRelease = undefined; }
    if (v.status === 'idle' && was !== 'idle' && islandDictationClaimed()) claimRelease = setTimeout(() => claimIslandDictation(null), 4000);
  });

  // the island's resting screen can show the usage of both, whatever the quota notices say
  const restsOn = (style: string) => prefs().islandEnabled && !prefs().islandHideIdle && prefs().islandIdleStyle === style;
  const pollQuota = async () => {
    const alerts = on('islandQuota'), screen = restsOn('usage') || restsOn('aiReset');
    if (!alerts && !screen) { if (quota.length || usage) { quota = []; usage = null; changed(); } return; }
    const found: Extras['quota'] = [];
    const fullest: NonNullable<Extras['usage']> = { claude: null, codex: null, claudeReset: null, codexReset: null };
    for (const [source, name, read] of [['claude', 'Claude Code', quotaClaude], ['codex', 'Codex', quotaCodex]] as const) {
      try {
        for (const w of (await read()).windows) {
          if (fullest[source] === null || w.used_percent >= fullest[source]!) {
            fullest[source] = Math.round(w.used_percent);
            fullest[`${source}Reset`] = w.resets_at ? w.resets_at * 1000 : null;
          }
          if (w.used_percent >= QUOTA_FROM) found.push({ source, name, window: w.name, percent: Math.round(w.used_percent), resetsAt: w.resets_at ? w.resets_at * 1000 : null });
        }
      } catch {
        // not signed in or not installed: nothing to show
      }
    }
    quota = alerts ? found.sort((a, b) => b.percent - a.percent) : [];
    usage = screen ? fullest : null;
    changed();
  };

  const pollServers = async () => {
    const screen = restsOn('servers');
    if (!screen && servers) { servers = null; changed(); }
    if (!on('islandServers') && !screen) { knownPorts = null; return; }
    try {
      const list = await webServers();
      if (screen) {
        const next = list.filter((s) => s.port !== 1420).map((s) => ({ port: s.port, title: s.title })).sort((a, b) => a.port - b.port);
        if (JSON.stringify(next) !== JSON.stringify(servers)) { servers = next; changed(); }
      }
      if (!on('islandServers')) { knownPorts = null; return; }
      // the first look only learns what is already running; Maquina's own dev server (1420) is not news
      if (knownPorts) {
        const fresh = list.find((s) => !knownPorts!.has(s.port) && s.port !== 1420);
        if (fresh) { server = { port: fresh.port, title: fresh.title, server: fresh.server, at: Date.now() }; changed(); }
      }
      knownPorts = new Set(list.map((s) => s.port));
    } catch {
      // the scan failed this time
    }
  };

  const pollQuotes = async () => {
    const symbols = prefs().islandEnabled ? prefs().islandQuotes : [];
    if (!symbols.length) { if (quotes.length) { quotes = []; changed(); } return; }
    const next: Extras['quotes'] = [];
    for (const symbol of symbols) {
      try {
        const q = await invoke<MarketQuote>('team_market_quote', { query: symbol, exact: true });
        next.push({ symbol: q.symbol, name: q.name, price: marketPrice(q, localeOf()), changePercent: q.changePercent });
      } catch {
        const old = quotes.find((q) => q.symbol === symbol);
        if (old) next.push(old);
      }
    }
    quotes = next;
    changed();
  };

  const pollWorkflows = async () => {
    if (!on('islandRoutines')) { if (runs.length) { runs = []; changed(); } return; }
    try {
      const all = await workflows.runs();
      const next = all.filter((r) => r.status === 'running' || r.status === 'waiting').slice(0, 3).map((r) => {
        const steps = Object.entries(r.steps);
        const waiting = steps.find(([, step]) => step.status === 'waiting');
        return {
          id: r.id, name: r.name,
          done: steps.filter(([, step]) => step.status === 'succeeded' || step.status === 'skipped').length,
          total: Math.max(r.graph.nodes.length, steps.length, 1),
          waiting: waiting ? { step: waiting[0], question: questions.get(`${r.id}:${waiting[0]}`) ?? '' } : null,
        };
      });
      if (JSON.stringify(next) !== JSON.stringify(runs)) { runs = next; changed(); }
    } catch {
      // no workflows yet
    }
  };

  const timers = [
    setInterval(() => { if (useIslandTimerStore.getState().tick()) changed(); }, 1000),
    setInterval(() => void pollServers(), 15_000),
    setInterval(() => void pollWorkflows(), 20_000),
    setInterval(() => void pollQuotes(), 60_000),
    setInterval(() => void pollQuota(), 5 * MINUTE),
  ];
  const approval = listen<{ id: string; step: string; question: string }>('team-workflow-approval', (e) => {
    questions.set(`${e.payload.id}:${e.payload.step}`, e.payload.question);
    void pollWorkflows();
  });
  // the polls follow the preferences: turning a part on fills it at once
  let lastPrefs = '';
  const prefsChanged = () => {
    const p = prefs();
    const key = JSON.stringify([p.islandEnabled, p.islandQuota, p.islandServers, p.islandRoutines, p.islandQuotes, p.islandHideIdle, p.islandIdleStyle]);
    if (key === lastPrefs) return;
    lastPrefs = key;
    void pollQuota(); void pollServers(); void pollQuotes(); void pollWorkflows();
  };
  prefsChanged();
  const unsubscribe = [useSettingsStore.subscribe(prefsChanged)];

  const extras = (): Extras => {
    const p = prefs();
    const sessions = useTerminalAgentStore.getState().sessions;
    const now = Date.now();
    const last = useTerminalCommandsStore.getState().last;
    const voice = useVoiceStore.getState();
    return {
      agents: !on('islandTerminals') ? [] : Object.entries(sessions)
        .filter(([paneId, s]) => s.status !== 'idle' && paneExists(paneId))
        .map(([paneId, s]) => ({ paneId, program: s.name, tool: s.id, project: titleWords(paneTitle(paneId)), status: s.status as 'working' | 'blocked' | 'done', since: s.since })),
      routines: !on('islandRoutines') ? [] : useTeamStore.getState().routines
        .filter((r) => !r.paused && r.nextRun !== null && r.nextRun > now - MINUTE && r.nextRun - now < 60 * MINUTE)
        .sort((a, b) => a.nextRun! - b.nextRun!).slice(0, 3)
        .map((r) => ({ id: r.id, name: r.name, at: r.nextRun! })),
      workflows: runs,
      quota,
      usage,
      servers,
      nextRoutine: !restsOn('routine') ? null : useTeamStore.getState().routines
        .filter((r) => !r.paused && r.nextRun !== null && r.nextRun > now)
        .reduce<Extras['nextRoutine']>((soonest, r) => !soonest || r.nextRun! < soonest.at ? { name: r.name, at: r.nextRun! } : soonest, null),
      timer: useIslandTimerStore.getState().timer,
      command: on('islandCommands') && last ? { ...last, pane: titleWords(paneTitle(last.paneId)) } : null,
      server,
      quotes,
      downloads: Object.values(voice.downloads).filter((d) => !d.done).map((d) => ({
        id: d.id, name: voice.models.find((m) => m.id === d.id)?.name ?? d.id,
        // in steps of 2 %, so a download does not republish on every chunk
        progress: d.total ? Math.round((d.downloaded / d.total) * 50) / 50 : 0, phase: d.phase,
      })),
      dictated,
      shortcut: p.islandShortcut,
    };
  };

  /** Runs an island action that belongs to these extras; false for any other action. */
  const act = async (a: DesktopAction): Promise<boolean> => {
    switch (a.type) {
      case 'terminal-agent':
        // Enter accepts the option the agent highlights (yes); Escape declines, in Claude Code and Codex alike
        if (a.op === 'show') revealTerminalPane(a.paneId);
        else await writePtyData(a.paneId, a.op === 'yes' ? '\r' : '\x1b');
        return true;
      case 'routine':
        if (a.op === 'run') await team.routineAction(a.id, 'run');
        else { useViewStore.getState().setView('bots'); useTeamStore.getState().showRoutines(); }
        return true;
      case 'workflow':
        if (a.op === 'open') { useViewStore.getState().setView('bots'); useTeamStore.setState({ pane: 'workflows' }); return true; }
        if (!a.step) throw new Error('Falta el paso del workflow');
        await workflows.approve(a.id, a.step, a.op === 'approve');
        await pollWorkflows();
        return true;
      case 'timer': {
        const timer = useIslandTimerStore.getState();
        if (a.op === 'start') timer.start(a.minutes ?? 25, a.pomodoro);
        else if (a.op === 'add') timer.add(a.minutes ?? 1);
        else timer[a.op]();
        return true;
      }
      case 'open-server':
        if (!Number.isInteger(a.port) || a.port < 1 || a.port > 65535) throw new Error('Puerto no válido');
        await openExternalUrl(`http://localhost:${a.port}`);
        return true;
      case 'download-cancel': await useVoiceStore.getState().cancelDownload(a.id); return true;
      case 'dictation-start': {
        if (useVoiceStore.getState().status !== 'idle') throw new Error('Ya hay un dictado en marcha');
        claimIslandDictation((text) => { dictated = { text, at: Date.now() }; changed(); });
        try { await voiceStart(); } catch (e) { claimIslandDictation(null); throw e; }
        return true;
      }
      case 'screen-start': {
        if (useStudioStore.getState().phase !== 'idle') throw new Error('Ya hay una grabación en marcha');
        // the island records the whole screen, whatever the Estudio's last choice was; the rest of its setup stays
        void useStudioStore.getState().start(await studio.sources(), { source: 'monitor' });
        return true;
      }
      case 'voice-start': {
        const agent = useTeamStore.getState().agents.find((x) => x.id === a.id);
        if (!agent) throw new Error('Ese bot ya no existe');
        // the conversation lives with the bot's Voice tab: it opens too, and closing it ends the conversation
        useBotSidePanelStore.getState().openPane(agent.id, 'voice');
        void startConversation({ id: agent.id, name: agent.name });
        return true;
      }
      case 'unwatch-quote': {
        const s = useSettingsStore.getState();
        s.updatePreferences({ desktopOverlays: normalizeDesktopOverlays({ ...s.desktopOverlays, islandQuotes: s.desktopOverlays.islandQuotes.filter((q) => q !== a.symbol) }) });
        return true;
      }
      default: return false;
    }
  };

  const stores = [useTerminalAgentStore, useTerminalCommandsStore, useIslandTimerStore, useVoiceStore, useTerminalViewStore, useWorkspaceStore] as const;
  return {
    extras,
    act,
    subscribe: (fn: () => void) => stores.map((store) => (store as { subscribe: (l: () => void) => () => void }).subscribe(fn)),
    dispose: () => {
      timers.forEach(clearInterval); unsubscribe.forEach((fn) => fn()); void approval.then((fn) => fn());
      voiceStatus(); if (claimRelease) clearTimeout(claimRelease); claimIslandDictation(null);
    },
  };
}
