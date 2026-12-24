import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { Mic, MicOff, Monitor, Pause, Play, Square, SquareTerminal, X } from 'lucide-react';
import { Island, IslandProvider, colourLuma, useIsland, type ActivityOptions } from '../../lib/island';
import { useIslandContext } from '../../lib/island/context';
import { useActivity, useLatest } from './island/use-activity';
import { Spinner } from './island/spinner';
import { LevelMeter } from './island/level-meter';
import { TickingTime } from './island/ticking-time';
import { IslandButton, IslandRoundButton } from './island/island-button';
import { CompactText, TitleStack } from './island/island-text';
import { islandInk } from './island/theme';
import { desktopAction, type DesktopAction, type DesktopIslandState, type DesktopItem, type DesktopSnapshot } from '../../lib/desktopOverlayBridge';
import type { TeamRequest } from '../../lib/team';
import { isTauriEnvironment } from '../../lib/tauriBridge';
import { IS_LINUX } from '../../lib/platform';
import { useLanguage, t } from '../../lib/i18n';
import { CommandActivity, DownloadActivity, NextRoutine, QuotaActivity, QuotesActivity, ServerActivity, TerminalAgents, TimerActivity, Workflows } from './IslandExtras';
import { ComposeActivity, readDropped, type ComposerSeed, type DroppedFile } from './IslandComposer';
import { DictatedActivity, FlashActivity, LauncherActivity, screenshot, type QuickAction } from './IslandLauncher';
import { LiveIslandIdle } from './IslandIdleLive';
import { OptionsActivity } from './IslandOptions';
import { dockItems } from '../../lib/desktopOverlays';
import { ACCENT, Buttons, Center, Face, Glyph, Row, Side, amber, green, openInMaquina, red, run, useToggle } from './islandParts';
import './desktopIsland.css';

/**
 * The dynamic island: a black pill at the top centre of the screen, in its own transparent window, that shows what
 * Maquina is doing while you work elsewhere. Drawn with islandcn (github.com/opencoredev/islandcn, MIT, vendored in
 * src/lib/island). Like the dock it only reads the main window's snapshot and sends actions back to it.
 */

/** The window is sized for the expanded island and its shadow; everything outside the island lets clicks through. */
const WINDOW = { width: 440, height: 260 };
/**
 * A little more height than the phone's 180 pt, so a two-line text and a row of buttons always fit. Every expanded view
 * keeps to that budget: the island clips whatever is taller, and its rounded corners would cut the buttons.
 */
/**
 * At rest the pill is the phone's 95 pt cutout; with the pointer on it, it grows on the island's own spring to 183 pt,
 * as wide as a compact one with a little on each side of the sensor, room for the information screens.
 */
const METRICS = { expanded: { maxHeight: 196 }, keyline: { atRest: 1 } };
const METRICS_WIDE = { ...METRICS, idle: { shapeWidth: 183 } };
/** The pointer has to stay a moment before the pill grows, and be gone a moment before it shrinks, so passing by does not make it flicker */
const GROW_MS = 60;
const SHRINK_MS = 380;
/** How long a finished reply stays on the island */
const REPLY_MS = 8000;

/**
 * The island is cut from the app's own cloth, like the dock: the frame colour of the chosen theme and mode for its shape,
 * the theme's text and muted text for its content, and the theme's accent for the main buttons. The other shades
 * (buttons, tracks, the keyline) are mixed from those in desktopIsland.css.
 */
function themeColours(snapshot: DesktopSnapshot): React.CSSProperties {
  const p = snapshot.palette ?? {};
  const accent = p['--dock-accent'] || snapshot.tint || '#86d5b0';
  const vars: Record<string, string> = { '--island-accent': accent, '--island-accent-ink': (colourLuma(accent) ?? 0) > 0.55 ? '#000' : '#fff' };
  if (p['--dock']) vars['--island-fill'] = p['--dock'];
  if (p['--dock-text']) vars['--island-ink'] = p['--dock-text'];
  if (p['--dock-muted']) vars['--island-ink-2'] = p['--dock-muted'];
  return vars as React.CSSProperties;
}

/* ---------- a bot needs you: a question or a permission ---------- */

function NeedActivity({ request, item, more }: { request: TeamRequest; item: DesktopItem | null; more: number }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const id = `need:${request.id}`;
  const toggle = useLatest(useToggle(id));
  const answer = async (value: { text?: string; allow?: boolean }) => {
    setBusy(true); setFailed(false);
    if (!await run({ type: 'answer', id: request.id, answer: value })) { setFailed(true); setBusy(false); }
  };
  const handlers = useLatest({ answer });
  const name = item?.name ?? 'Maquina';
  const approve = request.kind === 'approve';
  const question = request.question || request.tool || t('Quiere tu permiso para continuar');
  useActivity((): ActivityOptions => ({
    id, priority: 30, alert: true,
    label: approve ? `${name}: ${t('pide permiso')}` : `${name}: ${t('te pregunta')}`,
    onPress: () => toggle.current(),
    compact: { leading: <Face item={item} size={22} status="waiting" />, trailing: <CompactText color={amber}>{t(approve ? 'Permiso' : 'Pregunta')}</CompactText> },
    minimal: <Face item={item} size={22} status="waiting" />,
    expanded: {
      leading: <Side><Face item={item} size={44} status="waiting" /></Side>,
      center: <Center title={name} subtitle={failed ? <span style={{ color: red }}>{t('No se pudo enviar. Inténtalo de nuevo.')}</span> : question} lines={2} />,
      trailing: more > 0 ? <Side><CompactText color={islandInk.secondary}>{`+${more}`}</CompactText></Side> : undefined,
      bottom: <div className="island-bottom">
        <Row>{approve
          ? <><IslandButton size="compact" disabled={busy} onPress={() => void handlers.current.answer({ allow: false })}>{t('Denegar')}</IslandButton>
              <IslandButton size="compact" disabled={busy} tone={{ kind: 'accent', color: green, text: 'var(--island-on-green)' }} onPress={() => void handlers.current.answer({ allow: true })}>{t('Permitir')}</IslandButton></>
          : request.options.length
            ? request.options.slice(0, 3).map(option => <IslandButton key={option} size="compact" disabled={busy} onPress={() => void handlers.current.answer({ text: option })}>{option}</IslandButton>)
            : <IslandButton size="compact" tone={ACCENT} onPress={() => void openInMaquina(request.agentId)}>{t('Responder en Maquina')}</IslandButton>}
        </Row>
      </div>,
    },
  }), [request.id, question, busy, failed, more, item?.avatar, name]);
  return null;
}

/* ---------- bots at work ---------- */

function WorkActivity({ items, since }: { items: DesktopItem[]; since: number }) {
  const first = items[0]!;
  const toggle = useLatest(useToggle('work'));
  const one = items.length === 1;
  const key = items.map(i => `${i.id}:${i.preview}`).join('|');
  useActivity((): ActivityOptions => ({
    id: 'work', priority: 10,
    label: one ? `${first.name}: ${t('Trabajando')}` : `${items.length} ${t('bots trabajando')}`,
    onPress: () => toggle.current(),
    compact: {
      leading: <Face item={first} size={22} status="working" />,
      trailing: one ? <Spinner size={16} label={t('Trabajando')} /> : <span className="island-count"><CompactText>{items.length}</CompactText><Spinner size={14} /></span>,
    },
    minimal: <Face item={first} size={22} status="working" />,
    expanded: {
      leading: <Side>{one ? <Face item={first} size={44} status="working" /> : <span className="island-stack">{items.slice(0, 3).map(i => <Face key={i.id} item={i} size={30} status="working" />)}</span>}</Side>,
      center: <Center title={one ? first.name : `${items.length} ${t('bots trabajando')}`} subtitle={one ? first.preview || t('Trabajando') : items.map(i => i.name).join(', ')} lines={2} />,
      trailing: <Side><CompactText color={islandInk.secondary}><TickingTime source={{ kind: 'elapsed', since }} /></CompactText></Side>,
      bottom: <div className="island-bottom"><Row>
        {one && !first.id.startsWith('channel:') && <IslandButton size="compact" onPress={() => void run({ type: 'stop', id: first.id })}>{t('Detener')}</IslandButton>}
        <IslandButton size="compact" tone={ACCENT} onPress={() => void openInMaquina(first.id)}>{t('Abrir en Maquina')}</IslandButton>
      </Row></div>,
    },
  }), [key, since]);
  return null;
}

/* ---------- a reply just arrived ---------- */

function ReplyActivity({ item, onDone }: { item: DesktopItem; onDone: () => void }) {
  const toggle = useLatest(useToggle('reply'));
  const done = useLatest(onDone);
  useActivity((): ActivityOptions => ({
    id: 'reply', priority: 20, alert: true,
    label: `${item.name}: ${t('Respuesta nueva')}`,
    onPress: () => toggle.current(),
    compact: { leading: <Face item={item} size={22} />, trailing: <CompactText color={green}>{t('Listo')}</CompactText> },
    minimal: <Face item={item} size={22} />,
    expanded: {
      leading: <Side><Face item={item} size={44} /></Side>,
      center: <Center title={item.name} subtitle={item.preview} lines={2} />,
      bottom: <div className="island-bottom"><Row>
        <IslandButton size="compact" onPress={() => { void run({ type: 'read', id: item.id }); done.current(); }}>{t('Marcar como leída')}</IslandButton>
        <IslandButton size="compact" tone={ACCENT} onPress={() => { void openInMaquina(item.id); done.current(); }}>{t('Abrir')}</IslandButton>
      </Row></div>,
    },
  }), [item.id, item.at, item.preview]);
  return null;
}

/* ---------- voice conversation and dictation ---------- */

const PHASE: Record<NonNullable<DesktopIslandState['voice']>['phase'], string> = {
  starting: 'Conectando…', listening: 'Escuchando', thinking: 'Pensando…', speaking: 'Hablando',
};

function VoiceActivity({ voice, tint }: { voice: NonNullable<DesktopIslandState['voice']>; tint: string }) {
  const toggle = useLatest(useToggle('voice'));
  const item = { id: voice.agentId, name: voice.name, avatar: voice.avatar };
  // the bot thinks with its own animation while it prepares an answer, and listens while you talk
  const face = voice.phase === 'thinking' ? 'working' as const : voice.phase === 'listening' && !voice.muted ? 'waiting' as const : undefined;
  const status = voice.error ?? (voice.muted && voice.phase === 'listening' ? t('Micrófono silenciado') : t(PHASE[voice.phase]));
  const meter = (bars: number) => voice.phase === 'thinking' || voice.phase === 'starting'
    ? <Spinner size={16} />
    : <LevelMeter bars={bars} height={16} active={!voice.muted} color={voice.phase === 'speaking' ? tint : islandInk.primary} />;
  useActivity((): ActivityOptions => ({
    id: 'voice', priority: 25,
    label: `${voice.name}: ${status}`,
    onPress: () => toggle.current(),
    compact: { leading: <Face item={item} size={22} status={face} />, trailing: meter(4) },
    minimal: <Face item={item} size={22} status={face} />,
    expanded: {
      leading: <Side><Face item={item} size={44} status={face} /></Side>,
      center: <Center title={voice.name} subtitle={<span style={{ color: voice.error ? red : undefined }}>{status}</span>} />,
      trailing: <Side>{meter(6)}</Side>,
      bottom: <div className="island-bottom"><Row>
        <IslandRoundButton label={t(voice.muted ? 'Activar micrófono' : 'Silenciar micrófono')} onPress={() => void run({ type: 'voice', op: 'mute' })}>{voice.muted ? <MicOff size={20} /> : <Mic size={20} />}</IslandRoundButton>
        <IslandRoundButton label={t('Interrumpir respuesta de voz')} disabled={voice.phase !== 'thinking' && voice.phase !== 'speaking'} onPress={() => void run({ type: 'voice', op: 'interrupt' })}><Square size={18} /></IslandRoundButton>
        <IslandRoundButton label={t('Terminar conversación de voz')} color={red} onPress={() => void run({ type: 'voice', op: 'end' })}><X size={20} /></IslandRoundButton>
      </Row></div>,
    },
  }), [voice.agentId, voice.name, voice.avatar, voice.phase, voice.muted, voice.error, tint]);
  return null;
}

function DictationActivity({ state }: { state: NonNullable<DesktopIslandState['dictation']> }) {
  const toggle = useLatest(useToggle('dictation'));
  const recording = state === 'recording';
  const label = t(recording ? 'Dictando' : state === 'loading' ? 'Preparando el dictado…' : 'Transcribiendo…');
  useActivity((): ActivityOptions => ({
    id: 'dictation', priority: 24, label,
    onPress: () => toggle.current(),
    compact: { leading: <Glyph icon={Mic} color={recording ? red : islandInk.primary} />, trailing: recording ? <LevelMeter bars={4} height={16} color={red} /> : <Spinner size={16} /> },
    minimal: <Glyph icon={Mic} color={recording ? red : islandInk.primary} />,
    expanded: {
      leading: <Side><Glyph icon={Mic} color={recording ? red : islandInk.primary} size={30} /></Side>,
      center: <Center title={t('Dictado')} subtitle={label} />,
      trailing: recording ? <Side><IslandRoundButton label={t('Detener dictado')} color={red} onPress={() => void run({ type: 'dictation-stop' })}><Square size={18} /></IslandRoundButton></Side> : undefined,
    },
  }), [state]);
  return null;
}

/* ---------- recordings ---------- */

function ScreenActivity({ screen }: { screen: NonNullable<DesktopIslandState['screen']> }) {
  const toggle = useLatest(useToggle('screen'));
  // the shown time starts once per recording stretch, so it never jumps with each snapshot
  const since = useMemo(() => screen.since, [screen.phase]);
  const paused = screen.phase === 'paused';
  const time = paused ? <TickingTime source={{ kind: 'fixed', ms: screen.elapsed }} /> : screen.phase === 'recording' ? <TickingTime source={{ kind: 'elapsed', since }} /> : null;
  // the 3-2-1 before the recording: Maquina's own window, where the Estudio shows it, is usually hidden by then
  const count = screen.phase === 'countdown' && screen.count ? screen.count : 0;
  const number = (size: 'compact' | 'big') => <span key={count} className={`island-countdown is-${size}`} style={{ color: red }}>{count}</span>;
  const title = count ? t('La grabación empieza en {n}', { n: count })
    : t(screen.phase === 'countdown' ? 'La grabación empieza ya' : screen.phase === 'saving' ? 'Guardando la grabación…' : paused ? 'Grabación en pausa' : 'Grabando la pantalla');
  const controls = useActivity((): ActivityOptions => ({
    id: 'screen', priority: 22, label: title,
    onPress: () => toggle.current(),
    compact: { leading: <Glyph icon={Monitor} color={paused ? amber : red} />, trailing: count ? number('compact') : time ? <CompactText color={paused ? amber : red}>{time}</CompactText> : <Spinner size={16} /> },
    minimal: <Glyph icon={Monitor} color={paused ? amber : red} />,
    expanded: {
      leading: <Side><Glyph icon={Monitor} color={paused ? amber : red} size={30} /></Side>,
      center: count ? <Center title={t('La grabación empieza en')} subtitle={number('big')} /> : <Center title={title} subtitle={time ?? undefined} />,
      // the countdown can be called off, in case Grabar was pressed by mistake
      trailing: screen.phase === 'countdown' ? <Side><Buttons>
        <IslandRoundButton label={t('Cancelar grabación')} onPress={() => void run({ type: 'screen', op: 'stop' })}><X size={18} /></IslandRoundButton>
      </Buttons></Side> : screen.phase === 'recording' || paused ? <Side><Buttons>
        <IslandRoundButton label={t(paused ? 'Reanudar grabación' : 'Pausar grabación')} onPress={() => void run({ type: 'screen', op: 'pause' })}>{paused ? <Play size={18} /> : <Pause size={18} />}</IslandRoundButton>
        <IslandRoundButton label={t('Detener grabación')} color={red} onPress={() => void run({ type: 'screen', op: 'stop' })}><Square size={18} /></IslandRoundButton>
      </Buttons></Side> : undefined,
    },
  }), [screen.phase, since, screen.elapsed, count]);
  // the countdown opens the island by itself, so its cancel button is at hand; once recording, it folds back
  const { id, expand, collapse } = controls;
  const opened = useRef(false);
  useEffect(() => {
    if (!id) return;
    if (screen.phase === 'countdown' && !opened.current) { opened.current = true; expand(); }
    else if (screen.phase !== 'countdown' && opened.current) { opened.current = false; collapse(); }
  }, [id, screen.phase, expand, collapse]);
  return null;
}

function TerminalActivity({ terminal }: { terminal: NonNullable<DesktopIslandState['terminal']> }) {
  const toggle = useLatest(useToggle('terminal'));
  const time = <TickingTime source={{ kind: 'elapsed', since: terminal.since }} />;
  useActivity((): ActivityOptions => ({
    id: 'terminal', priority: 21, label: t('Grabando la terminal'),
    onPress: () => toggle.current(),
    compact: { leading: <Glyph icon={SquareTerminal} color={red} />, trailing: <CompactText color={red}>{time}</CompactText> },
    minimal: <Glyph icon={SquareTerminal} color={red} />,
    expanded: {
      leading: <Side><Glyph icon={SquareTerminal} color={red} size={30} /></Side>,
      center: <Center title={t('Grabando la terminal')} subtitle={<>{terminal.name} · {time}</>} />,
      trailing: <Side><IslandRoundButton label={t('Detener grabación')} color={red} onPress={() => void run({ type: 'terminal-stop' })}><Square size={18} /></IslandRoundButton></Side>,
    },
  }), [terminal.since, terminal.name]);
  return null;
}

/* ---------- the window ---------- */

/** Tells the backend where the island is, so clicks reach it there and pass through to the desktop everywhere else. */
function useHitAreas(root: React.RefObject<HTMLDivElement | null>, shown: boolean) {
  useEffect(() => {
    if (!isTauriEnvironment()) return;
    // Under Wayland the overlay window is always interactive and nothing consumes the rectangles, so
    // the sampling loop (measuring hit-areas many times a second, forever) is skipped there.
    let stopped = false;
    let cleanup: () => void = () => {};
    void invoke<boolean>('desktop_overlay_wayland').then(wayland => {
      if (stopped || wayland) return;
      cleanup = startHitAreaLoop();
    }).catch(() => { if (!stopped) cleanup = startHitAreaLoop(); });
    return () => { stopped = true; cleanup(); };
    function startHitAreaLoop() {
      let last = '';
      const report = () => {
        const hits = !shown || !root.current ? [] : [...root.current.querySelectorAll<HTMLElement>('[data-islandcn-hit]')]
          .map(el => el.getBoundingClientRect())
          .filter(r => r.width > 1 && r.height > 1)
          .map(r => ({ x: Math.floor(r.left) - 4, y: Math.floor(r.top) - 4, width: Math.ceil(r.width) + 8, height: Math.ceil(r.height) + 8 }));
        const next = JSON.stringify(hits);
        if (next === last) return;
        last = next;
        void invoke('desktop_overlay_layout', { ...WINDOW, hits }).catch(e => console.error('[island]', e));
      };
      // the shape springs between sizes without React renders, so its outline is sampled while it is on screen: every
      // frame while it moves (clicks reach the growing island at once and pass through the shrinking one), and a few times
      // a second once it has settled
      let frame = 0, timer: ReturnType<typeof setTimeout> | undefined, still = 0;
      const tick = () => {
        const before = last;
        report();
        still = last === before ? still + 1 : 0;
        if (still < 30) frame = requestAnimationFrame(tick);
        else timer = setTimeout(tick, 80);
      };
      tick();
      return () => { cancelAnimationFrame(frame); clearTimeout(timer); };
    }
  }, [root, shown]);
}

function Activities({ snapshot, hover, composing }: { snapshot: DesktopSnapshot; hover: boolean; composing: boolean }) {
  const island = useIsland();
  const items = snapshot.items;
  const byId = useMemo(() => new Map(items.map(i => [i.id, i])), [items]);
  const requests = useMemo(() => [...snapshot.requests].sort((a, b) => a.at - b.at), [snapshot.requests]);
  const asking = new Set(requests.map(r => r.agentId));
  const working = items.filter(i => i.activity === 'working' && !asking.has(i.id));
  const workingKey = working.map(i => i.id).join('|');
  // when the current stretch of work began: the snapshot carries no start time, so the island keeps its own
  const [workSince, setWorkSince] = useState(0);
  useEffect(() => { setWorkSince(since => workingKey ? since || Date.now() : 0); }, [workingKey]);

  // a reply that lands while the island is running (not the ones already waiting when it started)
  const [reply, setReply] = useState<DesktopItem | null>(null);
  const seen = useRef<Map<string, number> | null>(null);
  useEffect(() => {
    const previous = seen.current;
    const next = new Map(items.map(i => [i.id, i.at]));
    seen.current = next;
    if (!previous || !snapshot.preferences.showFinished) return;
    const fresh = items.filter(i => i.activity === 'unread' && i.at > (previous.get(i.id) ?? Infinity)).sort((a, b) => b.at - a.at)[0];
    if (fresh) setReply(fresh);
  }, [items, snapshot.preferences.showFinished]);
  // the reply leaves after a while, but not while the pointer is on the island
  useEffect(() => {
    if (!reply || hover) return;
    const timer = setTimeout(() => setReply(null), REPLY_MS);
    return () => clearTimeout(timer);
  }, [reply, hover]);
  useEffect(() => { if (reply && byId.get(reply.id)?.activity !== 'unread') setReply(null); }, [byId, reply]);

  // moving the pointer away from an open island folds it back (an alert folds back on its own; the composer stays)
  const visited = useRef(false);
  useEffect(() => {
    if (island.presentation !== 'expanded') { visited.current = false; return; }
    if (hover) { visited.current = true; return; }
    if (!visited.current || composing) return;
    const timer = setTimeout(() => { visited.current = false; island.collapse(); }, 1400);
    return () => clearTimeout(timer);
  }, [hover, island, island.presentation, composing]);

  const need = requests[0];
  const extra = snapshot.island;
  return <>
    {need && <NeedActivity key={need.id} request={need} item={byId.get(need.agentId) ?? null} more={requests.length - 1} />}
    {working.length > 0 && <WorkActivity items={working} since={workSince || Date.now()} />}
    {reply && <ReplyActivity key={`${reply.id}:${reply.at}`} item={reply} onDone={() => setReply(null)} />}
    {extra?.voice && <VoiceActivity voice={extra.voice} tint={snapshot.tint} />}
    {extra?.dictation && <DictationActivity state={extra.dictation} />}
    {extra?.screen && <ScreenActivity screen={extra.screen} />}
    {extra?.terminal && <TerminalActivity terminal={extra.terminal} />}
    {extra?.agents?.length ? <TerminalAgents agents={extra.agents} hover={hover} /> : null}
    {extra?.routines?.length ? <NextRoutine routines={extra.routines} /> : null}
    {extra?.workflows?.length ? <Workflows flows={extra.workflows} /> : null}
    {extra?.quota?.length ? <QuotaActivity quota={extra.quota} /> : null}
    {extra?.timer && <TimerActivity timer={extra.timer} />}
    {extra?.command && <CommandActivity command={extra.command} hover={hover} />}
    {extra?.server && <ServerActivity server={extra.server} hover={hover} />}
    {extra?.quotes?.length ? <QuotesActivity quotes={extra.quotes} /> : null}
    {extra?.downloads?.[0] && <DownloadActivity download={extra.downloads[0]} />}
  </>;
}

/** Which activity the island holds open, if any (the store knows; the public API only says "expanded"). */
function useExpandedId(): string | null {
  const context = useIslandContext()!;
  const snapshot = useSyncExternalStore(context.store.subscribe, context.store.getSnapshot, context.store.getSnapshot);
  return snapshot.expanded?.id ?? null;
}

/** "captura-17-42-05.png" */
const captureName = () => `${t('captura')}-${new Date().toTimeString().slice(0, 8).replace(/:/g, '-')}.png`;

function Stage({ snapshot, hover }: { snapshot: DesktopSnapshot; hover: boolean }) {
  const island = useIsland();
  const expandedId = useExpandedId();
  const root = useRef<HTMLDivElement>(null);
  const [composing, setComposing] = useState(false);
  const [launcher, setLauncher] = useState(false);
  // the right-click menu: the island's own options
  const [options, setOptions] = useState(false);
  const [seed, setSeed] = useState<ComposerSeed>({ text: '', botId: null });
  const [botId, setBotId] = useState<string | null>(null);
  const [files, setFiles] = useState<DroppedFile[]>([]);
  const [notice, setNotice] = useState('');
  const [capturing, setCapturing] = useState(false);
  const [flash, setFlash] = useState('');
  const idle = island.presentation === 'idle';
  // with nothing going on the island leaves the screen once its dismiss motion is over
  const [gone, setGone] = useState(idle);
  useEffect(() => {
    if (!idle) { setGone(false); return; }
    const timer = setTimeout(() => setGone(true), 700);
    return () => clearTimeout(timer);
  }, [idle]);
  // while it takes a capture the island steps out of the picture
  const hidden = (gone && snapshot.preferences.islandHideIdle && !composing && !launcher && !options) || capturing;
  useHitAreas(root, !hidden);
  // the bots to write and talk to: the dock's pinned ones first
  const bots = useMemo(() => {
    const agents = snapshot.items.filter(i => !i.id.startsWith('channel:'));
    const pinned = dockItems(snapshot.preferences.items, agents);
    return [...pinned, ...agents.filter(a => !pinned.includes(a))];
  }, [snapshot.items, snapshot.preferences.items]);
  const bot = bots.find(b => b.id === botId) ?? bots[0] ?? null;
  const fail = (e: unknown) => setFlash(e instanceof Error ? e.message : String(e));
  const act = async (action: DesktopAction) => { try { await desktopAction(action); return true; } catch (e) { fail(e); return false; } };

  const close = () => {
    setComposing(false); setFiles([]); setNotice(''); drafted.current = false;
    if (isTauriEnvironment()) void invoke('desktop_island_dismiss').catch(() => {});
  };
  const openComposer = (text = '') => { setSeed({ text, botId: bot?.id ?? null }); setLauncher(false); setComposing(true); };
  // the launcher and the composer stay open until the island folds them (a click elsewhere, Escape, the pointer
  // leaving the launcher) or another view takes their place
  const held = useRef({ launcher: false, compose: false, options: false });
  useEffect(() => {
    const h = held.current;
    if (!launcher) h.launcher = false;
    else if (expandedId === 'launcher') h.launcher = true;
    else if (h.launcher) { h.launcher = false; setLauncher(false); }
    if (!options) h.options = false;
    else if (expandedId === 'options') h.options = true;
    else if (h.options) { h.options = false; setOptions(false); }
    if (!composing) h.compose = false;
    else if (expandedId === 'compose') h.compose = true;
    else if (h.compose) { h.compose = false; close(); }
  }, [expandedId, launcher, composing, options]);
  // Escape folds the launcher, and a click anywhere outside the island folds whatever is open (launcher, options, an
  // activity, the composer): a tap on the island gives its window the focus, and a click elsewhere (another app, the
  // desktop, the island's own see-through area) takes it away. The page's blur is not always fired in WebView2, so the
  // native window's focus is followed too. A composer with something written, files or a dictation stays open: a
  // click elsewhere must not throw that away (Escape or sending close it).
  const drafted = useRef(false);
  const away = useRef(() => {});
  away.current = () => {
    if (composing) { if (!drafted.current && !files.length && !snapshot.island?.dictation) close(); return; }
    if (launcher || options || island.presentation === 'expanded') island.collapse();
  };
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape' && (launcher || options)) island.collapse(); };
    // checked a moment later: the native window also reports a loss while its own webview takes the keyboard
    let check: ReturnType<typeof setTimeout> | undefined;
    const blur = () => { clearTimeout(check); check = setTimeout(() => { if (!document.hasFocus()) away.current(); }, 90); };
    window.addEventListener('keydown', key);
    window.addEventListener('blur', blur);
    const native = isTauriEnvironment() ? getCurrentWindow().onFocusChanged(({ payload: focused }) => { if (!focused) blur(); }) : null;
    return () => { clearTimeout(check); window.removeEventListener('keydown', key); window.removeEventListener('blur', blur); void native?.then(fn => fn()); };
  }, [launcher, options, island]);

  useEffect(() => {
    if (!isTauriEnvironment()) return;
    const subscription = listen<boolean>('desktop-island-summon', () => { setLauncher(false); setComposing(true); }, { target: getCurrentWindow().label });
    return () => { void subscription.then(fn => fn()); };
  }, []);

  // dictation started here comes back here: into the composer if it is open, else as text to copy or send
  const dictating = useRef<{ since: number; into: 'composer' | 'island' } | null>(null);
  const [dictated, setDictated] = useState<{ text: string; at: number } | null>(null);
  const [inject, setInject] = useState<{ text: string; at: number } | null>(null);
  const incoming = snapshot.island?.dictated;
  useEffect(() => {
    const started = dictating.current;
    if (!incoming || !started || incoming.at < started.since) return;
    dictating.current = null;
    if (started.into === 'composer' && composing) setInject(incoming);
    else setDictated(incoming);
  }, [incoming?.at]);

  const capture = async () => {
    setLauncher(false);
    setCapturing(true);
    // the island fades out (0.25 s) before the picture is taken
    await new Promise(resolve => setTimeout(resolve, 380));
    try {
      const data = await screenshot();
      const name = captureName();
      setFiles(current => [...current.filter(f => f.name !== name), { name, data, size: Math.round(data.length * 0.75) }].slice(-5));
      if (!composing) { setSeed({ text: '', botId: bot?.id ?? null }); setComposing(true); }
    } catch (e) { fail(e); } finally { setCapturing(false); }
  };
  const quick = (action: QuickAction) => {
    switch (action) {
      case 'write': openComposer(); break;
      case 'dictate':
        dictating.current = { since: Date.now(), into: composing ? 'composer' : 'island' };
        setLauncher(false); setDictated(null);
        void act({ type: 'dictation-start' }).then(ok => { if (!ok) dictating.current = null; });
        break;
      case 'talk':
        setLauncher(false);
        if (bot) void act({ type: 'voice-start', id: bot.id });
        break;
      case 'record':
        setLauncher(false);
        if (composing) close();
        void act({ type: 'screen-start' });
        break;
      case 'capture': void capture(); break;
      case 'timer': break;
    }
  };
  const startTimer = (minutes: number, pomodoro = false) => {
    setLauncher(false);
    if (composing) close();
    void act({ type: 'timer', op: 'start', minutes, pomodoro });
  };
  const cycleBot = () => {
    if (bots.length < 2) return;
    const i = bots.findIndex(b => b.id === bot?.id);
    setBotId(bots[(i + 1) % bots.length]!.id);
  };

  // the chosen animation of the resting pill (Settings → Desktop), laid over it once it has settled at rest; the pointer
  // on it changes nothing (a tap opens the launcher)
  const idleStyle = snapshot.preferences.islandIdleStyle;
  const settled = gone && idle && !hidden && !composing && !launcher && !options;
  // the look follows the pill as it grows and shrinks under the pointer
  const [restingPill, setRestingPill] = useState<DOMRect | null>(null);
  useEffect(() => {
    const pill = settled && idleStyle !== 'empty' ? root.current?.querySelector<HTMLElement>('[data-islandcn-hit="pill"]') : null;
    if (!pill) { setRestingPill(null); return; }
    const read = () => setRestingPill(pill.getBoundingClientRect());
    read();
    const observer = new ResizeObserver(read);
    observer.observe(pill);
    return () => observer.disconnect();
  }, [settled, idleStyle]);

  // a tap on the resting pill opens the launcher (the press must start on the idle island, not on one folding away)
  const pressedIdle = useRef(false);
  const drop = async (e: React.DragEvent) => {
    e.preventDefault();
    if (!e.dataTransfer.files.length) return;
    setLauncher(false); setComposing(true);
    const { files: read, refused } = await readDropped(e.dataTransfer.files);
    setFiles(current => [...current, ...read.filter(f => !current.some(c => c.name === f.name))].slice(0, 5));
    setNotice(refused ? t('Algunos archivos no caben: máximo 5 de 10 MB') : '');
  };
  return <div ref={root} className={`desktop-island ${hidden ? 'is-hidden' : ''}`} data-idle={idle && !composing && !launcher && !options ? '' : undefined}
    data-mode={snapshot.mode ?? 'dark'} style={themeColours(snapshot)}
    onPointerDownCapture={() => { pressedIdle.current = island.presentation === 'idle' && !composing && !launcher && !options; }}
    onContextMenu={e => { e.preventDefault(); if (composing) return; setLauncher(false); setOptions(true); }}
    onClick={() => { if (pressedIdle.current && island.presentation === 'idle') { pressedIdle.current = false; setLauncher(true); } }}
    onDragEnter={e => { if (e.dataTransfer.types.includes('Files')) { setLauncher(false); setComposing(true); } }}
    onDragOver={e => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } }}
    onDrop={e => void drop(e)}>
    <Island placement="viewport" label={t('Actividad de Maquina')} keyline="on" />
    {idleStyle !== 'empty' && !snapshot.preferences.islandHideIdle && <LiveIslandIdle style={idleStyle} snapshot={snapshot} rect={restingPill} />}
    <Activities snapshot={snapshot} hover={hover} composing={composing} />
    {dictated && <DictatedActivity key={dictated.at} text={dictated.text} onDone={() => setDictated(null)} onSend={() => { const text = dictated.text; setDictated(null); openComposer(text); }} />}
    {flash && <FlashActivity text={flash} onDone={() => setFlash('')} />}
    {launcher && <LauncherActivity bot={bot} bots={bots.length} onCycle={cycleBot} onAction={quick} onTimer={c => startTimer(c.minutes, c.pomodoro)}
      onReveal={() => { setLauncher(false); void invoke('desktop_overlay_reveal').catch(fail); }} />}
    {options && <OptionsActivity style={idleStyle} hideIdle={snapshot.preferences.islandHideIdle}
      onStyle={islandIdleStyle => void act({ type: 'preferences', patch: { islandIdleStyle, islandHideIdle: false } })}
      onHideIdle={islandHideIdle => void act({ type: 'preferences', patch: { islandHideIdle } })}
      onLauncher={() => { setOptions(false); setLauncher(true); }}
      onSettings={() => { setOptions(false); void act({ type: 'settings' }).then(ok => { if (ok && isTauriEnvironment()) void invoke('desktop_overlay_reveal').catch(fail); }); }}
      onTurnOff={() => { setOptions(false); void act({ type: 'preferences', patch: { islandEnabled: false } }); }} />}
    {composing && <ComposeActivity bots={bots} files={files} notice={notice} shortcut={snapshot.preferences.islandShortcut} seed={seed} inject={inject}
      dictation={snapshot.island?.dictation ?? null} onQuick={quick} onTimer={startTimer} onBot={setBotId}
      onRemove={name => setFiles(current => current.filter(f => f.name !== name))} onClose={close} onDraft={written => { drafted.current = written; }} />}
  </div>;
}

export function DesktopIsland() {
  const [snapshot, setSnapshot] = useState<DesktopSnapshot | null>(null);
  const [hover, setHover] = useState(false);
  useEffect(() => {
    document.documentElement.classList.add('desktop-overlay-document');
    document.body.classList.add('desktop-overlay-document');
    if (!isTauriEnvironment()) return;
    let alive = true;
    const receive = (value: DesktopSnapshot | null) => {
      if (!alive || !value?.preferences) return;
      setSnapshot(value);
      useLanguage.setState({ lang: value.lang });
    };
    const target = getCurrentWindow().label;
    const subscription = listen<DesktopSnapshot>('desktop-overlay-snapshot', e => receive(e.payload), { target });
    const hoverSubscription = listen<boolean>('desktop-overlay-hover', e => { if (alive) setHover(e.payload); }, { target });
    void subscription.then(() => invoke<DesktopSnapshot>('desktop_overlay_snapshot')).then(receive).catch(e => console.error('[island]', e));
    // Wayland never reports the global cursor, so the backend cannot tell when the pointer is over
    // the island: the window is always interactive there and hover comes from its own pointer events.
    const selfEnter = () => setHover(true);
    const selfLeave = () => setHover(false);
    if (IS_LINUX) {
      document.addEventListener('pointerenter', selfEnter);
      document.addEventListener('pointerleave', selfLeave);
    }
    return () => {
      alive = false;
      void subscription.then(fn => fn()); void hoverSubscription.then(fn => fn());
      document.removeEventListener('pointerenter', selfEnter);
      document.removeEventListener('pointerleave', selfLeave);
    };
  }, []);
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setWide(hover), hover ? GROW_MS : SHRINK_MS);
    return () => clearTimeout(timer);
  }, [hover]);
  if (!snapshot) return null;
  return <IslandProvider metrics={wide ? METRICS_WIDE : METRICS}><Stage snapshot={snapshot} hover={hover} /></IslandProvider>;
}
