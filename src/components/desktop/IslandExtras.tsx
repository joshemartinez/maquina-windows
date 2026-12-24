import React, { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { CheckCircle2, CircleX, Clock, Download, Gauge, Globe, Pause, Play, Plus, SquareTerminal, Timer, Workflow, X } from 'lucide-react';
import { IslandProgress, type ActivityOptions } from '../../lib/island';
import { useActivity, useLatest } from './island/use-activity';
import { Spinner } from './island/spinner';
import { TickingTime, formatClock } from './island/ticking-time';
import { IslandButton, IslandRoundButton } from './island/island-button';
import { CompactText } from './island/island-text';
import { islandInk } from './island/theme';
import { ACCENT, AgentGlyph, AgentGlyphs, Buttons, Center, Glyph, Row, Side, amber, green, red, run, useToggle } from './islandParts';
import type { DesktopAction, DesktopIslandState } from '../../lib/desktopOverlayBridge';
import { t } from '../../lib/i18n';

/**
 * The dynamic island's extras: what Maquina does besides the bots' chats. Terminal agents, routines and workflows,
 * usage quota, a timer, long shell commands, new local servers, watched quotes and voice model downloads. Each is one
 * activity; the island shows the two most important at once.
 */

type S = DesktopIslandState;
const accent = 'var(--island-accent)';
const reveal = () => invoke('desktop_overlay_reveal').catch(() => {});
const runAndReveal = async (action: DesktopAction) => { if (await run(action)) await reveal(); };
const bar = (value: number, color = accent) => <IslandProgress value={Math.max(0, Math.min(1, value))} color={color} track="var(--island-track)" height={6} />;
const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/**
 * A notice that shows for `ms` (longer while the pointer is on the island) and then leaves for good. Events older than
 * a minute when the island first sees them are not news any more.
 */
function useFresh(key: string | null, at: number, ms: number, hover: boolean) {
  const [done, setDone] = useState<string | null>(null);
  const fresh = !!key && done !== key && Date.now() - at < ms + 60_000;
  useEffect(() => {
    if (!key || !fresh || hover) return;
    const timer = setTimeout(() => setDone(key), ms);
    return () => clearTimeout(timer);
  }, [key, fresh, hover, ms]);
  return [fresh, () => setDone(key)] as const;
}

/** Re-renders every `ms`, for activities that depend on the time (a routine about to start). */
function useNow(ms: number) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), ms); return () => clearInterval(timer); }, [ms]);
  return now;
}

/* ---------- CLI agents in Maquina's terminals ---------- */

function BlockedAgent({ agent, more }: { agent: S['agents'][number]; more: number }) {
  const id = `agent-blocked:${agent.paneId}`;
  const toggle = useLatest(useToggle(id));
  useActivity((): ActivityOptions => ({
    id, priority: 28, alert: true,
    label: t('{program} espera tu confirmación', { program: agent.program }),
    onPress: () => toggle.current(),
    compact: { leading: <AgentGlyph tool={agent.tool} color={amber} mood="ask" />, trailing: <CompactText color={amber}>{t('Confirmar')}</CompactText> },
    minimal: <AgentGlyph tool={agent.tool} color={amber} mood="ask" />,
    expanded: {
      leading: <Side><AgentGlyph tool={agent.tool} color={amber} size={30} mood="ask" /></Side>,
      center: <Center title={t('{program} espera tu confirmación', { program: agent.program })} subtitle={agent.project || t('Terminal')} />,
      trailing: more > 0 ? <Side><CompactText color={islandInk.secondary}>{`+${more}`}</CompactText></Side> : undefined,
      bottom: <div className="island-bottom"><Row>
        <IslandButton size="compact" onPress={() => void run({ type: 'terminal-agent', paneId: agent.paneId, op: 'no' })}>{t('No (Esc)')}</IslandButton>
        <IslandButton size="compact" tone={{ kind: 'accent', color: green, text: 'var(--island-on-green)' }} onPress={() => void run({ type: 'terminal-agent', paneId: agent.paneId, op: 'yes' })}>{t('Sí (Enter)')}</IslandButton>
        <IslandButton size="compact" onPress={() => void runAndReveal({ type: 'terminal-agent', paneId: agent.paneId, op: 'show' })}>{t('Ver')}</IslandButton>
      </Row></div>,
    },
  }), [agent.paneId, agent.program, agent.tool, agent.project, more]);
  return null;
}

function WorkingAgents({ agents }: { agents: S['agents'] }) {
  // the most recently started agent leads, so a new Claude Code turn is not hidden behind an older Codex one
  const sorted = [...agents].sort((a, b) => b.since - a.since);
  const first = sorted[0]!;
  const tools = sorted.map((a) => a.tool);
  const one = agents.length === 1;
  const toggle = useLatest(useToggle('agents'));
  const title = one ? `${first.program}${first.project ? ` · ${first.project}` : ''}` : t('{n} agentes en la terminal', { n: agents.length });
  useActivity((): ActivityOptions => ({
    id: 'agents', priority: 9, label: title,
    onPress: () => toggle.current(),
    compact: { leading: <AgentGlyphs tools={tools} mood="work" />, trailing: one ? <Spinner size={16} /> : <span className="island-count"><CompactText>{agents.length}</CompactText><Spinner size={14} /></span> },
    minimal: <AgentGlyph tool={first.tool} mood="work" />,
    expanded: {
      leading: <Side><AgentGlyphs tools={tools} size={30} mood="work" /></Side>,
      center: <Center title={title} subtitle={one ? t('Trabajando') : agents.map((a) => a.program).join(', ')} />,
      trailing: <Side><CompactText color={islandInk.secondary}><TickingTime source={{ kind: 'elapsed', since: Math.min(...agents.map((a) => a.since)) }} /></CompactText></Side>,
      bottom: <div className="island-bottom"><Row>
        <IslandButton size="compact" tone={ACCENT} onPress={() => void runAndReveal({ type: 'terminal-agent', paneId: first.paneId, op: 'show' })}>{t('Ver terminal')}</IslandButton>
      </Row></div>,
    },
  }), [agents.map((a) => `${a.paneId}:${a.since}:${a.project}:${a.tool}`).join('|')]);
  return null;
}

function DoneAgent({ agent, onDone }: { agent: S['agents'][number]; onDone: () => void }) {
  const done = useLatest(onDone);
  const toggle = useLatest(useToggle('agent-done'));
  useActivity((): ActivityOptions => ({
    id: 'agent-done', priority: 19, alert: true,
    label: t('{program} ha terminado', { program: agent.program }),
    onPress: () => toggle.current(),
    compact: { leading: <AgentGlyph tool={agent.tool} color={green} mood="done" />, trailing: <CompactText color={green}>{t('Listo')}</CompactText> },
    minimal: <AgentGlyph tool={agent.tool} color={green} mood="done" />,
    expanded: {
      leading: <Side><AgentGlyph tool={agent.tool} color={green} size={30} mood="done" /></Side>,
      center: <Center title={t('{program} ha terminado', { program: agent.program })} subtitle={agent.project || t('Terminal')} />,
      bottom: <div className="island-bottom"><Row>
        <IslandButton size="compact" tone={ACCENT} onPress={() => { void runAndReveal({ type: 'terminal-agent', paneId: agent.paneId, op: 'show' }); done.current(); }}>{t('Ver terminal')}</IslandButton>
      </Row></div>,
    },
  }), [agent.paneId, agent.since, agent.tool]);
  return null;
}

export function TerminalAgents({ agents, hover }: { agents: S['agents']; hover: boolean }) {
  const blocked = agents.filter((a) => a.status === 'blocked');
  const working = agents.filter((a) => a.status === 'working');
  const done = [...agents].filter((a) => a.status === 'done').sort((a, b) => b.since - a.since)[0];
  const [fresh, dismiss] = useFresh(done ? `${done.paneId}:${done.since}` : null, done?.since ?? 0, 8000, hover);
  return <>
    {blocked[0] && <BlockedAgent key={blocked[0].paneId} agent={blocked[0]} more={blocked.length - 1} />}
    {working.length > 0 && <WorkingAgents agents={working} />}
    {done && fresh && <DoneAgent key={`${done.paneId}:${done.since}`} agent={done} onDone={dismiss} />}
  </>;
}

/* ---------- routines and workflows ---------- */

export function NextRoutine({ routines }: { routines: S['routines'] }) {
  const now = useNow(10_000);
  // a routine shows from ten minutes before it runs until it starts
  const next = routines.find((r) => r.at > now - 5000 && r.at - now <= 10 * 60_000);
  return next ? <RoutineActivity key={next.id} routine={next} /> : null;
}
function RoutineActivity({ routine }: { routine: S['routines'][number] }) {
  const toggle = useLatest(useToggle('routine'));
  const left = <TickingTime source={{ kind: 'remaining', until: routine.at }} />;
  useActivity((): ActivityOptions => ({
    id: 'routine', priority: 5, label: t('Rutina «{name}» a las {time}', { name: routine.name, time: clock(routine.at) }),
    onPress: () => toggle.current(),
    compact: { leading: <Glyph icon={Clock} color={accent} />, trailing: <CompactText color={accent}>{left}</CompactText> },
    minimal: <Glyph icon={Clock} color={accent} />,
    expanded: {
      leading: <Side><Glyph icon={Clock} color={accent} size={30} /></Side>,
      center: <Center title={routine.name} subtitle={<>{t('Rutina a las {time} · en', { time: clock(routine.at) })} {left}</>} />,
      bottom: <div className="island-bottom"><Row>
        <IslandButton size="compact" onPress={() => void runAndReveal({ type: 'routine', id: routine.id, op: 'open' })}>{t('Ver rutinas')}</IslandButton>
        <IslandButton size="compact" tone={ACCENT} onPress={() => void run({ type: 'routine', id: routine.id, op: 'run' })}>{t('Ejecutar ahora')}</IslandButton>
      </Row></div>,
    },
  }), [routine.id, routine.at, routine.name]);
  return null;
}

function WorkflowApproval({ flow }: { flow: S['workflows'][number] }) {
  const step = flow.waiting!.step;
  const id = `workflow-approval:${flow.id}:${step}`;
  const toggle = useLatest(useToggle(id));
  const [busy, setBusy] = useState(false);
  const decide = async (approve: boolean) => { setBusy(true); if (!await run({ type: 'workflow', id: flow.id, step, op: approve ? 'approve' : 'reject' })) setBusy(false); };
  const handlers = useLatest({ decide });
  useActivity((): ActivityOptions => ({
    id, priority: 29, alert: true, label: t('El workflow «{name}» necesita tu aprobación', { name: flow.name }),
    onPress: () => toggle.current(),
    compact: { leading: <Glyph icon={Workflow} color={amber} />, trailing: <CompactText color={amber}>{t('Aprobar')}</CompactText> },
    minimal: <Glyph icon={Workflow} color={amber} />,
    expanded: {
      leading: <Side><Glyph icon={Workflow} color={amber} size={30} /></Side>,
      center: <Center title={flow.name} subtitle={flow.waiting!.question || t('Esperando tu confirmación')} lines={2} />,
      bottom: <div className="island-bottom"><Row>
        <IslandButton size="compact" disabled={busy} onPress={() => void handlers.current.decide(false)}>{t('Rechazar')}</IslandButton>
        <IslandButton size="compact" disabled={busy} tone={{ kind: 'accent', color: green, text: 'var(--island-on-green)' }} onPress={() => void handlers.current.decide(true)}>{t('Aprobar')}</IslandButton>
      </Row></div>,
    },
  }), [flow.id, step, flow.name, flow.waiting!.question, busy]);
  return null;
}

function WorkflowProgress({ flow }: { flow: S['workflows'][number] }) {
  const toggle = useLatest(useToggle('workflow'));
  const steps = t('Paso {n} de {total}', { n: Math.min(flow.total, flow.done + 1), total: flow.total });
  useActivity((): ActivityOptions => ({
    id: 'workflow', priority: 8, label: `${flow.name}: ${steps}`,
    onPress: () => toggle.current(),
    compact: { leading: <Glyph icon={Workflow} color={accent} />, trailing: <CompactText>{`${flow.done}/${flow.total}`}</CompactText> },
    minimal: <Glyph icon={Workflow} color={accent} />,
    expanded: {
      leading: <Side><Glyph icon={Workflow} color={accent} size={30} /></Side>,
      center: <Center title={flow.name} subtitle={steps} />,
      bottom: <div className="island-bottom">
        {bar(flow.done / flow.total)}
        <Row><IslandButton size="compact" tone={ACCENT} onPress={() => void runAndReveal({ type: 'workflow', id: flow.id, op: 'open' })}>{t('Abrir en Maquina')}</IslandButton></Row>
      </div>,
    },
  }), [flow.id, flow.name, flow.done, flow.total]);
  return null;
}

export function Workflows({ flows }: { flows: S['workflows'] }) {
  const waiting = flows.find((f) => f.waiting);
  const running = flows.find((f) => !f.waiting);
  return <>
    {waiting && <WorkflowApproval key={`${waiting.id}:${waiting.waiting!.step}`} flow={waiting} />}
    {running && <WorkflowProgress key={running.id} flow={running} />}
  </>;
}

/* ---------- usage quota ---------- */

export function QuotaActivity({ quota }: { quota: S['quota'] }) {
  const top = quota[0];
  // hidden by hand until the use moves on by another 5 %
  const key = top ? `${top.source}:${top.window}:${Math.floor(top.percent / 5)}` : null;
  const [hidden, setHidden] = useState<string | null>(null);
  return top && hidden !== key ? <QuotaBody key={key!} top={top} rest={quota.slice(1, 2)} onHide={() => setHidden(key)} /> : null;
}
function QuotaBody({ top, rest, onHide }: { top: S['quota'][number]; rest: S['quota']; onHide: () => void }) {
  const toggle = useLatest(useToggle('quota'));
  const hide = useLatest(onHide);
  const color = top.percent >= 95 ? red : amber;
  const renews = (q: S['quota'][number]) => q.resetsAt ? (q.resetsAt - Date.now() < 86_400_000 ? t('se renueva a las {time}', { time: clock(q.resetsAt) }) : t('se renueva el {day}', { day: new Date(q.resetsAt).toLocaleDateString([], { weekday: 'long' }) })) : '';
  useActivity((): ActivityOptions => ({
    id: 'quota', priority: 4, alert: top.percent >= 95, label: t('Cuota de {name} al {percent} %', { name: top.name, percent: top.percent }),
    onPress: () => toggle.current(),
    compact: { leading: <Glyph icon={Gauge} color={color} />, trailing: <CompactText color={color}>{`${top.percent}%`}</CompactText> },
    minimal: <Glyph icon={Gauge} color={color} />,
    expanded: {
      leading: <Side><Glyph icon={Gauge} color={color} size={30} /></Side>,
      center: <Center title={t('Cuota de {name} al {percent} %', { name: top.name, percent: top.percent })} subtitle={[top.window, renews(top)].filter(Boolean).join(' · ')} />,
      trailing: rest[0] ? <Side><CompactText color={islandInk.secondary}>{`${rest[0].name} ${rest[0].percent}%`}</CompactText></Side> : undefined,
      bottom: <div className="island-bottom">
        {bar(top.percent / 100, color)}
        <Row><IslandButton size="compact" onPress={() => hide.current()}>{t('Ocultar')}</IslandButton></Row>
      </div>,
    },
  }), [top.source, top.window, top.percent, top.resetsAt, rest[0]?.percent]);
  return null;
}

/* ---------- timer and pomodoro ---------- */

export function TimerActivity({ timer }: { timer: NonNullable<S['timer']> }) {
  const toggle = useLatest(useToggle('timer'));
  const finished = timer.finishedAt !== null;
  const paused = !finished && timer.endsAt === null;
  const color = timer.kind === 'break' ? green : timer.kind === 'focus' ? accent : islandInk.primary;
  const time = finished ? null : paused ? <TickingTime source={{ kind: 'fixed', ms: timer.left }} /> : <TickingTime source={{ kind: 'remaining', until: timer.endsAt! }} />;
  const title = finished ? t('Se acabó el tiempo')
    : timer.kind === 'focus' ? t('Concentración · ronda {n}', { n: timer.round })
    : timer.kind === 'break' ? t('Descanso') : t('Temporizador');
  const op = (o: 'pause' | 'resume' | 'cancel' | 'next') => () => void run({ type: 'timer', op: o });
  useActivity((): ActivityOptions => ({
    id: 'timer', priority: finished ? 35 : 26, alert: finished, label: title,
    onPress: () => toggle.current(),
    compact: { leading: <Glyph icon={Timer} color={finished ? amber : color} />, trailing: finished ? <CompactText color={amber}>{t('¡Tiempo!')}</CompactText> : <CompactText color={paused ? islandInk.secondary : color}>{time}</CompactText> },
    minimal: <Glyph icon={Timer} color={finished ? amber : color} />,
    expanded: {
      leading: <Side><Glyph icon={Timer} color={finished ? amber : color} size={30} /></Side>,
      center: <Center title={title} subtitle={finished ? (timer.pomodoro ? t(timer.kind === 'focus' ? 'Toca descansar' : 'A por la siguiente ronda') : t('Temporizador terminado')) : <>{time}{paused ? ` · ${t('En pausa')}` : ''}</>} />,
      bottom: <div className="island-bottom"><Row>{finished
        ? timer.pomodoro
          ? <><IslandButton size="compact" onPress={op('cancel')}>{t('Terminar')}</IslandButton>
              <IslandButton size="compact" tone={ACCENT} onPress={op('next')}>{t(timer.kind === 'focus' ? 'Empezar descanso' : 'Siguiente ronda')}</IslandButton></>
          : <><IslandButton size="compact" onPress={op('cancel')}>{t('Cerrar')}</IslandButton>
              <IslandButton size="compact" tone={ACCENT} onPress={() => void run({ type: 'timer', op: 'add', minutes: 5 })}>{t('5 min más')}</IslandButton></>
        : <Buttons>
            <IslandRoundButton label={t(paused ? 'Reanudar' : 'Pausar')} onPress={op(paused ? 'resume' : 'pause')}>{paused ? <Play size={18} /> : <Pause size={18} />}</IslandRoundButton>
            <IslandRoundButton label={t('Añadir un minuto')} onPress={() => void run({ type: 'timer', op: 'add', minutes: 1 })}><Plus size={18} /></IslandRoundButton>
            <IslandRoundButton label={t('Cancelar temporizador')} color={red} onPress={op('cancel')}><X size={18} /></IslandRoundButton>
          </Buttons>}
      </Row></div>,
    },
  }), [timer.kind, timer.endsAt, timer.left, timer.finishedAt, timer.round, timer.pomodoro]);
  return null;
}

/* ---------- long shell commands and new local servers ---------- */

export function CommandActivity({ command, hover }: { command: NonNullable<S['command']>; hover: boolean }) {
  const [fresh, dismiss] = useFresh(command.id, command.at, 10_000, hover);
  return fresh ? <CommandBody key={command.id} command={command} onDone={dismiss} /> : null;
}
function CommandBody({ command, onDone }: { command: NonNullable<S['command']>; onDone: () => void }) {
  const toggle = useLatest(useToggle('command'));
  const done = useLatest(onDone);
  const ok = command.exitCode === null || command.exitCode === 0;
  const icon = ok ? CheckCircle2 : CircleX;
  const color = ok ? green : red;
  const title = ok ? t('Comando terminado') : t('El comando falló (código {code})', { code: command.exitCode ?? '' });
  useActivity((): ActivityOptions => ({
    id: 'command', priority: 18, alert: true, label: title,
    onPress: () => toggle.current(),
    compact: { leading: <Glyph icon={icon} color={color} />, trailing: <CompactText color={color}>{formatClock(command.durationMs)}</CompactText> },
    minimal: <Glyph icon={icon} color={color} />,
    expanded: {
      leading: <Side><Glyph icon={icon} color={color} size={30} /></Side>,
      center: <Center title={title} subtitle={`${command.command || command.pane || t('Terminal')} · ${formatClock(command.durationMs)}`} />,
      bottom: <div className="island-bottom"><Row>
        <IslandButton size="compact" tone={ACCENT} onPress={() => { void runAndReveal({ type: 'terminal-agent', paneId: command.paneId, op: 'show' }); done.current(); }}>{t('Ver terminal')}</IslandButton>
      </Row></div>,
    },
  }), [command.id]);
  return null;
}

export function ServerActivity({ server, hover }: { server: NonNullable<S['server']>; hover: boolean }) {
  const [fresh, dismiss] = useFresh(`${server.port}:${server.at}`, server.at, 10_000, hover);
  return fresh ? <ServerBody key={`${server.port}:${server.at}`} server={server} onDone={dismiss} /> : null;
}
function ServerBody({ server, onDone }: { server: NonNullable<S['server']>; onDone: () => void }) {
  const toggle = useLatest(useToggle('server'));
  const done = useLatest(onDone);
  const title = t('Servidor nuevo en el puerto {port}', { port: server.port });
  useActivity((): ActivityOptions => ({
    id: 'server', priority: 17, alert: true, label: title,
    onPress: () => toggle.current(),
    compact: { leading: <Glyph icon={Globe} color={green} />, trailing: <CompactText color={green}>{`:${server.port}`}</CompactText> },
    minimal: <Glyph icon={Globe} color={green} />,
    expanded: {
      leading: <Side><Glyph icon={Globe} color={green} size={30} /></Side>,
      center: <Center title={title} subtitle={server.title || server.server || `localhost:${server.port}`} />,
      bottom: <div className="island-bottom"><Row>
        <IslandButton size="compact" tone={ACCENT} onPress={() => { void run({ type: 'open-server', port: server.port }); done.current(); }}>{t('Abrir en el navegador')}</IslandButton>
      </Row></div>,
    },
  }), [server.port, server.at, server.title]);
  return null;
}

/* ---------- watched quotes ---------- */

const short = (symbol: string) => symbol.replace(/[-=](USD|X|F)$/, '').replace(/^\^/, '');
const change = (q: S['quotes'][number]) => q.changePercent === null ? '' : `${q.changePercent >= 0 ? '▲' : '▼'} ${Math.abs(q.changePercent).toFixed(2)}%`;
const tone = (q: S['quotes'][number]) => q.changePercent === null ? islandInk.primary : q.changePercent >= 0 ? green : red;

export function QuotesActivity({ quotes }: { quotes: S['quotes'] }) {
  // with several symbols the pill goes through them one by one
  const [index, setIndex] = useState(0);
  useEffect(() => {
    if (quotes.length < 2) return;
    const timer = setInterval(() => setIndex((i) => i + 1), 6000);
    return () => clearInterval(timer);
  }, [quotes.length]);
  const q = quotes[index % quotes.length]!;
  const toggle = useLatest(useToggle('quotes'));
  useActivity((): ActivityOptions => ({
    id: 'quotes', priority: 1, label: `${q.symbol} ${q.price} ${change(q)}`,
    onPress: () => toggle.current(),
    compact: { leading: <CompactText>{short(q.symbol)}</CompactText>, trailing: <CompactText color={tone(q)}>{q.price}</CompactText> },
    minimal: <CompactText color={tone(q)}>{short(q.symbol)}</CompactText>,
    expanded: {
      center: <Center title={t('Cotizaciones')} subtitle={t('Se actualizan cada minuto')} />,
      bottom: <div className="island-bottom island-quotes">{quotes.slice(0, 3).map((item) => <div key={item.symbol} className="island-quote">
        <span className="island-quote-symbol">{item.symbol}</span>
        <span className="island-quote-price">{item.price}</span>
        <span style={{ color: tone(item) }}>{change(item)}</span>
        <button type="button" className="island-quote-remove" aria-label={t('Dejar de vigilar {symbol}', { symbol: item.symbol })} onClick={(e) => { e.stopPropagation(); void run({ type: 'unwatch-quote', symbol: item.symbol }); }}><X size={13} /></button>
      </div>)}</div>,
    },
  }), [quotes.map((x) => `${x.symbol}:${x.price}:${x.changePercent}`).join('|'), index % quotes.length]);
  return null;
}

/* ---------- voice model downloads ---------- */

export function DownloadActivity({ download }: { download: S['downloads'][number] }) {
  const toggle = useLatest(useToggle('download'));
  const pct = Math.round(download.progress * 100);
  const phase = download.phase === 'extract' ? t('Descomprimiendo…') : t('Descargando modelo de voz');
  useActivity((): ActivityOptions => ({
    id: 'download', priority: 6, label: `${download.name}: ${pct}%`,
    onPress: () => toggle.current(),
    compact: { leading: <Glyph icon={Download} color={accent} />, trailing: <CompactText>{`${pct}%`}</CompactText> },
    minimal: <Glyph icon={Download} color={accent} />,
    expanded: {
      leading: <Side><Glyph icon={Download} color={accent} size={30} /></Side>,
      center: <Center title={download.name} subtitle={`${phase} · ${pct}%`} />,
      bottom: <div className="island-bottom">
        {bar(download.progress)}
        <Row><IslandButton size="compact" onPress={() => void run({ type: 'download-cancel', id: download.id })}>{t('Cancelar')}</IslandButton></Row>
      </div>,
    },
  }), [download.id, pct, download.phase, download.name]);
  return null;
}
