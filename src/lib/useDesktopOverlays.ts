import { invoke } from '@tauri-apps/api/core';
import { emitTo, listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { useEffect } from 'react';
import { useSettingsStore } from '../store/useSettingsStore';
import { useTeamStore } from '../store/useTeamStore';
import { useBotsSeen } from '../store/useBotsSeen';
import { useViewStore } from '../store/useViewStore';
import { useLanguage } from './i18n';
import { team, laneKey, CLI_LABEL } from './team';
import { isTauriEnvironment } from './tauriBridge';
import { normalizeDesktopOverlays, overlayActivity, plainPreview, type OverlayActivity } from './desktopOverlays';
import type { DesktopSnapshot, DesktopItem, DesktopAction, DesktopIslandState } from './desktopOverlayBridge';
import { toast } from './toast';
import { useVoiceConversation, endConversation, toggleConversationMute, interruptConversation } from './voiceConversation';
import { useVoiceStore } from '../store/useVoiceStore';
import { useStudioStore } from '../store/useStudioStore';
import { useRecorderStore } from '../store/useRecorderStore';
import { useBotSidePanelStore } from '../store/useBotSidePanelStore';
import { voiceStart, voiceStop } from './voiceBridge';
import { claimIslandDictation } from './voiceSink';
import { desktopRuntimeKey, loadDesktopChatModels } from './desktopChatModels';
import { botModelPatch } from './botModelChoice';
import { providerLabel } from './aiProviders';
import type { DesktopModelCatalog } from './desktopOverlayBridge';
import { createIslandFeed } from './islandFeed';

const isChannel = (id: string) => id.startsWith('channel:');

/** The main window's colour mode: soft is the light variant toned down to warm paper. */
const colourMode = (): 'dark' | 'light' | 'soft' => {
  const root = document.documentElement.classList;
  return root.contains('dark') ? 'dark' : root.contains('soft') ? 'soft' : 'light';
};

let probe: HTMLElement | null = null;
/** A theme variable resolved to a concrete colour (the dock window has none of the main window's variables). */
const resolveColour = (value: string) => {
  if (!probe) { probe = document.createElement('i'); probe.style.display = 'none'; document.body.appendChild(probe); }
  probe.style.color = '';
  probe.style.color = value;
  return getComputedStyle(probe).color;
};
const alphaOf = (colour: string) => {
  if (!colour || colour === 'transparent') return 0;
  const slash = /\/\s*([\d.]+%?)\s*\)$/.exec(colour);
  if (slash) return slash[1].endsWith('%') ? parseFloat(slash[1]) / 100 : parseFloat(slash[1]);
  const rgba = /^rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+)\)$/.exec(colour);
  return rgba ? parseFloat(rgba[1]) : 1;
};

/** The dock is cut from the same cloth as the app: its frame, cards, text and lines in the chosen theme and mode. */
function dockPalette(): Record<string, string> {
  const v = (name: string) => resolveColour(`var(${name})`);
  const root = document.querySelector('.app-root');
  const frame = root ? getComputedStyle(root).backgroundColor : '';
  return {
    '--dock': alphaOf(frame) >= 0.999 ? frame : v('--background'),
    '--dock-surface': v('--card'),
    '--dock-raised': v('--secondary'),
    '--dock-line': v('--border'),
    '--dock-text': v('--foreground'),
    '--dock-muted': v('--muted-foreground'),
    '--dock-error': v('--destructive'),
    '--dock-invert': v('--primary'),
    '--dock-invert-ink': v('--primary-foreground'),
    '--dock-accent': v('--tint'),
  };
}
const rawId = (id: string) => id.replace(/^channel:/, '');

/** The island's view of voice and recordings. Levels and recording ticks are left out: the island animates those itself. */
function islandState(): Pick<DesktopIslandState, 'voice' | 'dictation' | 'screen' | 'terminal'> {
  const c = useVoiceConversation.getState();
  const agent = c.agentId ? useTeamStore.getState().agents.find(a => a.id === c.agentId) : undefined;
  const dictation = useVoiceStore.getState().status;
  const studio = useStudioStore.getState();
  const recording = useRecorderStore.getState().recording;
  return {
    voice: c.agentId ? { agentId: c.agentId, name: agent?.name ?? 'Maquina', avatar: agent?.avatar ?? null, phase: c.phase, muted: c.muted, error: c.error } : null,
    dictation: dictation === 'idle' ? null : dictation,
    screen: studio.phase === 'idle' ? null : { phase: studio.phase, since: Date.now() - studio.elapsedMs, elapsed: studio.elapsedMs, count: studio.count },
    terminal: recording ? { name: recording.name, since: recording.startedAt } : null,
  };
}
/** Changes when something the island shows changes (not on every voice level or recording tick). */
const islandKey = () => {
  const c = useVoiceConversation.getState();
  return [c.agentId, c.phase, c.muted, c.error, useVoiceStore.getState().status, useVoiceStore.getState().lastNotice?.at, useStudioStore.getState().phase, useStudioStore.getState().count, useRecorderStore.getState().recording?.id].join('|');
};

/** Main owns all team subscriptions, credentials, sounds and notifications. */
export function useDesktopOverlays() {
  useEffect(() => {
    if (!isTauriEnvironment() || getCurrentWindow().label !== 'main') return;
    let alive = true;
    let listening = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let configuring = Promise.resolve();
    let lastConfig = '';
    const openChats = new Map<string, string>();
    const dockThreads = new Map<string, string>();
    const catalogs = new Map<string, DesktopModelCatalog>();
    let dockDictation: DesktopSnapshot['dockDictation'] = null;
    let dockDictationOwner: string | null = null;
    let dictationRelease: ReturnType<typeof setTimeout> | undefined;
    let lastVoiceStatus = useVoiceStore.getState().status;
    const threadOf = (id: string) => dockThreads.get(id) ?? '';
    const checkThread = (id: string, thread: string, allowNew = false) => {
      if (!useTeamStore.getState().agents.some(a => a.id === id)) throw new Error('Este bot ya no existe');
      if (thread && !(allowNew && thread === 'new') && !useTeamStore.getState().threads[id]?.some(t => t.id === thread && !t.archived && t.kind !== 'channel')) throw new Error('Este hilo ya no está disponible');
    };
    // the island's extras (terminal agents, routines, quota, timer…) and their polls
    const feed = createIslandFeed(() => islandChanged());
    const publish = async () => {
      if (!alive) return;
      const visible = new Set(openChats.values());
      const context = [...visible].some(id => !isChannel(id)) ? await team.contextUse().catch(() => ({})) : {};
      if (!alive) return;
      const s = useTeamStore.getState();
      const seen = useBotsSeen.getState().seen;
      const conversations: DesktopSnapshot['conversations'] = {};
      const chats: NonNullable<DesktopSnapshot['chats']> = {};
      for (const a of s.agents.filter(a => visible.has(a.id))) {
        let thread = threadOf(a.id);
        const threads = (s.threads[a.id] ?? []).filter(t => !t.archived && t.kind !== 'channel');
        if (thread && thread !== 'new' && !threads.some(t => t.id === thread)) { dockThreads.delete(a.id); thread = ''; }
        conversations[a.id] = (thread === 'new' ? [] : s.messages[laneKey(a.id, thread)] ?? []).slice(-60).map(m => ({ id: m.id, text: m.text, incoming: m.kind === 'in', error: m.kind === 'error', marketQuotes: m.attachments?.flatMap(a => a.marketQuote ? [a.marketQuote] : []) }));
        chats[a.id] = { thread, threads: threads.map(t => ({ id: t.id, title: t.title, status: t.status })),
          runtime: { key: desktopRuntimeKey(a), label: a.connection === 'cli' ? CLI_LABEL[a.cli] ?? a.cli : providerLabel(a.provider, useSettingsStore.getState().providers), model: a.model },
          context: thread === 'new' ? null : (context as Record<string, { tokens: number; window: number }>)[`${a.id}/${thread || 'main'}`] ?? null,
          canCompact: !!(thread ? threads.find(t => t.id === thread)?.sessionId : a.sessionId),
          working: a.running.includes(thread), catalog: catalogs.get(a.id) };
      }
      for (const c of s.channels.filter(c => visible.has(`channel:${c.id}`))) {
        conversations[`channel:${c.id}`] = (s.channelMessages[c.id] ?? []).slice(-60).map(m => ({ id: m.id, text: m.text, incoming: m.author === 'user', error: m.kind === 'error', author: s.agents.find(a => a.id === m.author)?.name ?? (m.author === 'user' ? '' : 'Maquina'), marketQuotes: m.attachments?.flatMap(a => a.marketQuote ? [a.marketQuote] : []) }));
      }
      const items: DesktopItem[] = s.agents.map(a => {
        const m = s.last[a.id];
        const unread = !!m && m.kind === 'out' && !m.quiet && m.at > (seen[a.id] ?? Infinity);
        const activity = overlayActivity(a, s.requests.some(r => r.agentId === a.id), unread);
        return { id: a.id, name: a.name, avatar: a.avatar, activity: activity === 'idle' && m?.kind === 'error' ? 'error' : activity, preview: m ? plainPreview(m.text) : a.title, at: m?.at ?? 0 };
      });
      items.push(...s.channels.filter(c => !c.archived).map(c => ({
        id: `channel:${c.id}`, name: `# ${c.name}`, avatar: null,
        activity: (c.waitingLead.length || s.requests.some(r => r.thread === `c-${c.id}`) ? 'waiting' : c.working.length || c.routing ? 'working' : c.stopped ? 'error' : c.lastMessageAt > c.readAt ? 'unread' : 'idle') as OverlayActivity,
        preview: (() => { const text = s.channelMessages[c.id]?.slice(-1)[0]?.text; return text ? plainPreview(text) : c.purpose; })(), at: c.lastMessageAt,
      })));
      const snapshot: DesktopSnapshot = {
        preferences: useSettingsStore.getState().desktopOverlays, items, conversations, chats, dockDictation, dockDictationOwner,
        dockDictationNotice: dockDictationOwner ? useVoiceStore.getState().lastNotice : null,
        requests: s.requests, lang: useLanguage.getState().lang, ui: useSettingsStore.getState().uiStyle, dark: document.documentElement.classList.contains('dark'),
        mode: colourMode(), palette: dockPalette(),
        tint: getComputedStyle(document.documentElement).getPropertyValue('--tint').trim() || '#86d5b0',
        island: { ...islandState(), ...feed.extras() },
      };
      await invoke('desktop_overlay_publish', { snapshot });
    };
    let waitingSince = 0;
    const schedule = () => {
      const now = Date.now();
      if (!timer) waitingSince = now;
      // changes that keep coming never hold the panels back for more than a moment
      else if (now - waitingSince > 240) return;
      else clearTimeout(timer);
      timer = setTimeout(() => { timer = undefined; void publish().catch(e => console.error('[desktop panels]', e)); }, 80);
    };
    const configure = () => {
      if (!listening) return;
      const config = useSettingsStore.getState().desktopOverlays;
      const serialized = JSON.stringify(config);
      if (serialized === lastConfig) { schedule(); return; }
      lastConfig = serialized;
      configuring = configuring.then(async () => {
        if (!alive) return;
        await invoke('desktop_overlay_configure', { config });
        // the shortcut that calls the island up from any app
        await invoke('desktop_island_shortcut', { accelerator: config.islandEnabled ? config.islandShortcut : '' })
          .catch(e => toast(`Isla dinámica: ${String(e)}`, 'error'));
        await publish();
      }).catch(e => { lastConfig = ''; toast(`Paneles de escritorio: ${String(e)}`, 'error'); });
    };
    const select = async (id: string, thread = threadOf(id)) => {
      if (isChannel(id)) {
        await useTeamStore.getState().loadChannel(rawId(id));
        await team.channelAction(rawId(id), 'read');
        await useTeamStore.getState().refreshChannels();
      } else {
        const threads = await team.threads(id);
        useTeamStore.setState(s => ({ threads: { ...s.threads, [id]: threads } }));
        checkThread(id, thread, true);
        if (thread === 'new') return;
        const messages = await team.messages(id, undefined, thread);
        useTeamStore.setState(s => ({ messages: { ...s.messages, [laneKey(id, thread)]: messages } }));
        if (thread) await team.threadAction(id, thread, 'read');
        else useBotsSeen.getState().markSeen(id, Date.now());
      }
    };
    const action = async (a: DesktopAction, source: string) => {
      if (await feed.act(a)) { await publish(); return; }
      const s = useTeamStore.getState();
      switch (a.type) {
        case 'select': openChats.set(source, a.id); await select(a.id); break;
        case 'close': openChats.delete(source); break;
        case 'read':
          if (isChannel(a.id)) { await team.channelAction(rawId(a.id), 'read'); await s.refreshChannels(); }
          else if (threadOf(a.id) && threadOf(a.id) !== 'new') await team.threadAction(a.id, threadOf(a.id), 'read');
          else if (!threadOf(a.id)) useBotsSeen.getState().markSeen(a.id, s.last[a.id]?.at ?? Date.now());
          break;
        case 'open':
          useViewStore.getState().setView('bots');
          if (isChannel(a.id)) s.selectChannel(rawId(a.id)); else s.openThread(a.id, threadOf(a.id));
          break;
        case 'send': {
          const files = a.files ?? [];
          if (!a.text.trim() && !files.length) return;
          if (isChannel(a.id)) {
            if (files.length) throw new Error('Los archivos solo se pueden enviar a un bot');
            await team.channelSend(rawId(a.id), a.text.trim());
          } else {
            // files dropped on the island go with the message, like attachments in the chat
            const attachments = [];
            for (const f of files.slice(0, 5)) attachments.push(await team.upload('agent', a.id, f.name, f.data));
            const thread = a.thread ?? '';
            checkThread(a.id, thread, true);
            const message = await s.send(a.id, a.text.trim(), thread, undefined, attachments.length ? attachments : undefined);
            if (thread === 'new' && message.thread && threadOf(a.id) === 'new') dockThreads.set(a.id, message.thread);
          }
          await select(a.id);
          break;
        }
        case 'answer':
          if (!s.requests.some(r => r.id === a.id)) throw new Error('Esta solicitud ya se respondió');
          await team.answer(a.id, a.answer);
          await s.refresh();
          break;
        case 'stop': if (!isChannel(a.id)) { checkThread(a.id, a.thread ?? ''); await team.stop(a.id, a.thread ?? ''); } break;
        case 'thread-select':
          await select(a.id, a.thread);
          dockThreads.set(a.id, a.thread);
          break;
        case 'compact':
        case 'new-chat':
          checkThread(a.id, a.thread);
          if (a.type === 'compact') await team.compact(a.id, a.thread);
          else await team.newSession(a.id, a.thread);
          await s.refresh();
          await select(a.id, a.thread);
          break;
        case 'models-load': {
          const agent = s.agents.find(agent => agent.id === a.id);
          if (!agent) throw new Error('Este bot ya no existe');
          catalogs.set(a.id, await loadDesktopChatModels(agent, a.key));
          break;
        }
        case 'model-set': {
          const agent = s.agents.find(agent => agent.id === a.id);
          const catalog = catalogs.get(a.id);
          const connection = catalog?.connections.find(c => c.key === a.key);
          if (!agent || !catalog || catalog.key !== a.key || !connection?.available) throw new Error('Elige un proveedor disponible');
          const model = a.model.trim();
          if (!model || model.length > 256 || (!connection.freeForm && !catalog.models.some(m => m.id === model))) throw new Error('Elige un modelo de la lista');
          const cli = a.key.startsWith('cli:');
          await team.save({ ...agent, ...botModelPatch({ connection: cli ? 'cli' : 'api', cli: cli ? a.key.slice(4) : agent.cli,
            provider: cli ? agent.provider : a.key.slice(4), model, effort: 'default', endpoint: cli || a.key === desktopRuntimeKey(agent) || a.key === 'api:custom' ? agent.endpoint : '' }) });
          await s.refresh();
          break;
        }
        case 'dock-dictation-start': {
          if (isChannel(a.id)) {
            if (!s.channels.some(c => c.id === rawId(a.id) && !c.archived)) throw new Error('Este canal ya no existe');
          } else checkThread(a.id, a.thread, true);
          if (useVoiceConversation.getState().agentId || useVoiceStore.getState().status !== 'idle') throw new Error('Ya hay una captura de voz activa');
          dockDictationOwner = source;
          useVoiceStore.getState().clearNotice();
          claimIslandDictation(text => {
            dockDictation = { source, id: a.id, thread: a.thread, text, at: crypto.randomUUID() };
            dockDictationOwner = null;
            schedule();
          });
          try { await voiceStart(); }
          catch (e) { dockDictationOwner = null; claimIslandDictation(null); throw e; }
          break;
        }
        case 'dock-dictation-taken':
          if (dockDictation?.source === source && dockDictation.at === a.at) dockDictation = null;
          break;
        case 'preferences': useSettingsStore.getState().updatePreferences({ desktopOverlays: normalizeDesktopOverlays({ ...useSettingsStore.getState().desktopOverlays, ...a.patch }) }); break;
        case 'settings': useSettingsStore.getState().openSettings('desktop'); break;
        case 'refresh': break;
        case 'voice': {
          const agentId = useVoiceConversation.getState().agentId;
          if (a.op === 'mute') toggleConversationMute();
          else if (a.op === 'interrupt') interruptConversation();
          else {
            // closing the voice pane ends its conversation; ending it alone would let the open pane start it again
            if (agentId) useBotSidePanelStore.getState().closePane(agentId, 'voice');
            endConversation();
          }
          break;
        }
        case 'screen': await (a.op === 'stop' ? useStudioStore.getState().stop() : useStudioStore.getState().togglePause()); break;
        case 'dictation-stop': await voiceStop(); break;
        case 'terminal-stop': await useRecorderStore.getState().stop(); break;
      }
      await publish();
    };
    const pending = listen<{ action: DesktopAction; source: string; token: string }>('desktop-overlay-action', e => {
      if (!/^desktop-(dock|island)-\d+$/.test(e.payload.source)) return;
      void action(e.payload.action, e.payload.source).then(
        () => emitTo(e.payload.source, 'desktop-overlay-result', { token: e.payload.token }),
        error => emitTo(e.payload.source, 'desktop-overlay-result', { token: e.payload.token, error: String(error) }),
      );
    }, { target: 'main' });
    const teamChanged = () => {
      const now = Date.now();
      for (const a of useTeamStore.getState().agents) {
        if (useBotsSeen.getState().seen[a.id] === undefined) useBotsSeen.getState().markSeen(a.id, now);
      }
      schedule();
    };
    // Theme, mode (also the system's) and interface style all land on <html>: republish when the dock's colours change.
    let look = '';
    const looks = new MutationObserver(() => {
      const next = colourMode() + JSON.stringify(dockPalette());
      if (next !== look) { look = next; schedule(); }
    });
    looks.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-ui'] });
    const fullKey = () => islandKey() + JSON.stringify(feed.extras());
    let island = fullKey();
    function islandChanged() {
      const status = useVoiceStore.getState().status;
      if (status !== lastVoiceStatus) {
        lastVoiceStatus = status;
        if (dictationRelease) clearTimeout(dictationRelease);
        // Allow the final transcript to arrive after the native idle event, just like the island's dictation claim.
        if (status === 'idle' && dockDictationOwner) dictationRelease = setTimeout(() => { dockDictationOwner = null; schedule(); }, 4000);
      }
      const next = fullKey(); if (next !== island) { island = next; schedule(); }
    }
    const unsub = [() => looks.disconnect(), useSettingsStore.subscribe(configure), useTeamStore.subscribe(teamChanged), useBotsSeen.subscribe(schedule), useLanguage.subscribe(schedule),
      useVoiceConversation.subscribe(islandChanged), useVoiceStore.subscribe(islandChanged), useStudioStore.subscribe(islandChanged), useRecorderStore.subscribe(islandChanged), ...feed.subscribe(islandChanged), () => feed.dispose()];
    // Display topology may change after sleep or when a monitor is unplugged.
    const displays = setInterval(() => { lastConfig = ''; configure(); }, 15000);
    // Tauri listener registration is asynchronous. Never launch a panel that can
    // send requests before the main webview can actually acknowledge them.
    void pending.then(() => {
      if (!alive) return;
      listening = true;
      configure();
      teamChanged();
    }).catch(e => { if (alive) toast(`Paneles de escritorio: ${String(e)}`, 'error'); });
    return () => { alive = false; if (timer) clearTimeout(timer); if (dictationRelease) clearTimeout(dictationRelease); clearInterval(displays); unsub.forEach(fn => fn()); void pending.then(fn => fn()); };
  }, []);
}

