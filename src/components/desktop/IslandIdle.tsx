import React from 'react';
import {
  Activity, ArrowDown, ArrowUp, Cable, CalendarClock, CalendarDays, Coffee, Cpu, Globe, HardDrive, Hourglass, Mail, MemoryStick,
  MessageSquare, Power, RefreshCw, Server, Signal, Timer, Wifi, WifiOff, Zap,
} from 'lucide-react';
import type { IslandIdleStyle } from '../../lib/desktopOverlays';
import { currentLocale, t } from '../../lib/i18n';
import './islandIdle.css';

/**
 * What the dynamic island does when nothing is going on, chosen in Settings → Desktop: nothing (the empty pill), a
 * quiet animation in the theme's accent colour, or a screen with something useful (the time, the battery, the
 * machine, the bots…): the essentials on the small pill, more on the pill grown under the pointer. The same drawing
 * serves the island (laid over the real pill, with live data) and the previews in Settings (with a pill of its own
 * and sample data).
 */

export interface IslandIdleChoice { id: IslandIdleStyle; label: string; hint: string; kind: 'art' | 'info' }
export const ISLAND_IDLE_STYLES: IslandIdleChoice[] = [
  { id: 'empty', kind: 'art', label: 'Vacía', hint: 'La píldora sola, como en el iPhone.' },
  { id: 'breathe', kind: 'art', label: 'Luz que respira', hint: 'Una luz da vueltas por el borde y un brillo cruza por dentro.' },
  { id: 'edge', kind: 'art', label: 'Solo el borde', hint: 'Una luz finita y lenta recorre el borde. Casi no se nota.' },
  { id: 'aurora', kind: 'art', label: 'Aurora', hint: 'Un halo de colores alrededor que gira despacio.' },
  { id: 'eyes', kind: 'art', label: 'Ojitos', hint: 'Dos ojos que parpadean y miran a los lados.' },
  { id: 'beat', kind: 'art', label: 'Piloto en espera', hint: 'Un puntito de luz con un latido lento.' },
  { id: 'stars', kind: 'art', label: 'Estrellas', hint: 'Puntitos que se encienden y apagan dentro.' },
  { id: 'wave', kind: 'art', label: 'Onda tranquila', hint: 'Barritas que suben y bajan despacio.' },
  { id: 'comet', kind: 'art', label: 'Cometa', hint: 'Un cometa con su estela da vueltas por el borde.' },
  { id: 'ripple', kind: 'art', label: 'Ondas', hint: 'Anillos que salen de la isla, como una gota en el agua.' },
  { id: 'scan', kind: 'art', label: 'Escáner', hint: 'Una franja de luz va de un lado a otro.' },
  { id: 'fireflies', kind: 'art', label: 'Luciérnagas', hint: 'Lucecitas que flotan sin prisa.' },
  { id: 'rain', kind: 'art', label: 'Lluvia', hint: 'Gotas de luz que caen dentro de la isla.' },
  { id: 'dots', kind: 'art', label: 'Puntos', hint: 'Tres puntos que botan, como quien está escribiendo.' },
  { id: 'sunset', kind: 'art', label: 'Atardecer', hint: 'Un brillo cálido que sube y baja desde abajo.' },
  { id: 'shimmer', kind: 'art', label: 'Destello', hint: 'De vez en cuando un reflejo cruza la isla, como el metal.' },
  { id: 'orbit', kind: 'art', label: 'Órbita', hint: 'Dos lunas que giran alrededor del centro.' },
  { id: 'ecg', kind: 'art', label: 'Electro', hint: 'La línea de un latido que se dibuja una y otra vez.' },
  { id: 'clock', kind: 'info', label: 'Reloj', hint: 'La hora y el día de la semana.' },
  { id: 'battery', kind: 'info', label: 'Batería', hint: 'Cuánta batería queda y si está cargando. Se pone roja por debajo del 20 %.' },
  { id: 'clockBattery', kind: 'info', label: 'Hora y batería', hint: 'La hora a un lado y la batería al otro.' },
  { id: 'system', kind: 'info', label: 'Rendimiento', hint: 'El uso de procesador y de memoria, al momento.' },
  { id: 'network', kind: 'info', label: 'Red', hint: 'Velocidad de descarga y de subida.' },
  { id: 'usage', kind: 'info', label: 'Límites de IA', hint: 'Cuánto llevas gastado del límite de Claude Code y de Codex.' },
  { id: 'routine', kind: 'info', label: 'Próxima rutina', hint: 'Cuándo toca la siguiente rutina de tus bots y cuál es.' },
  { id: 'inbox', kind: 'info', label: 'Mensajes', hint: 'Cuántas respuestas de tus bots tienes sin leer.' },
  { id: 'disk', kind: 'info', label: 'Disco', hint: 'Cuánto espacio libre queda en el disco del sistema. Se pone roja por debajo del 10 %.' },
  { id: 'breaks', kind: 'info', label: 'Pausas', hint: 'Cuánto llevas sin descansar. A los 50 minutos te avisa de que toca una pausa.' },
  { id: 'date', kind: 'info', label: 'Fecha', hint: 'El día y el mes, y en qué semana del año estás.' },
  { id: 'utc', kind: 'info', label: 'Hora UTC', hint: 'Tu hora y la hora UTC, la de los servidores y los registros.' },
  { id: 'batteryTime', kind: 'info', label: 'Autonomía', hint: 'Cuánto tiempo te queda de batería sin enchufar.' },
  { id: 'aiReset', kind: 'info', label: 'Renovación de IA', hint: 'Cuándo se renueva el límite de Claude Code o Codex que más llevas gastado.' },
  { id: 'topProcess', kind: 'info', label: 'Qué consume', hint: 'El programa que más procesador está usando ahora.' },
  { id: 'ping', kind: 'info', label: 'Conexión', hint: 'Si hay internet y cuánto tarda en responder (mide hasta 1.1.1.1 cada 10 s).' },
  { id: 'wifi', kind: 'info', label: 'Wi-Fi', hint: 'A qué red Wi-Fi estás conectado y con cuánta señal.' },
  { id: 'servers', kind: 'info', label: 'Servidores', hint: 'Cuántos servidores web locales tienes en marcha y en qué puertos.' },
  { id: 'uptime', kind: 'info', label: 'Encendido', hint: 'Cuánto lleva encendido el equipo. A la semana te sugiere reiniciar.' },
  { id: 'lastReply', kind: 'info', label: 'Último mensaje', hint: 'Qué bot escribió el último y hace cuánto.' },
];
export const isInfoStyle = (style: IslandIdleStyle) => ISLAND_IDLE_STYLES.some(s => s.id === style && s.kind === 'info');

/** What the information screens show. A missing value is not known yet; `battery: null` is a machine without one. */
export interface IdleInfo {
  now: number;
  /** `left`: seconds on battery, when Windows knows */
  battery?: { percent: number; plugged: boolean; left?: number | null } | null;
  /** percentages */
  cpu?: number;
  mem?: number;
  /** bytes per second */
  netRx?: number;
  netTx?: number;
  /** time without a pause (ms), and whether a pause is going on now */
  sitting?: number;
  resting?: boolean;
  usage?: { claude: number | null; codex: number | null; claudeReset?: number | null; codexReset?: number | null } | null;
  routine?: { name: string; at: number } | null;
  unread?: number;
  /** the system drive, in bytes */
  disk?: { name: string; free: number; total: number } | null;
  /** seconds since the machine started */
  uptime?: number;
  /** the process using the most CPU (percent of the whole machine) */
  top?: { name: string; cpu: number } | null;
  /** `ms` null: no connection */
  ping?: { ms: number | null } | null;
  /** null: not on Wi-Fi */
  wifi?: { ssid: string; signal: number | null } | null;
  servers?: { port: number; title: string }[] | null;
  lastReply?: { name: string; at: number } | null;
}

/** After this long without a pause the «Pausas» screen asks for one */
export const SIT_LIMIT = 50 * 60_000;
/** After this long switched on the «Encendido» screen suggests a restart */
const UPTIME_LIMIT = 7 * 86_400;

/** What the previews in Settings show */
export function sampleIdleInfo(now = Date.now()): IdleInfo {
  return {
    now, battery: { percent: 82, plugged: false, left: 2 * 3600 + 10 * 60 }, cpu: 12, mem: 54, netRx: 1_240_000, netTx: 86_000,
    sitting: 38 * 60_000, resting: false, usage: { claude: 42, codex: 18, claudeReset: now + 2 * 3_600_000 + 40 * 60_000, codexReset: now + 4 * 86_400_000 },
    routine: { name: t('Resumen diario'), at: now + 25 * 60_000 }, unread: 3, disk: { name: 'C:', free: 182e9, total: 512e9 },
    uptime: 2 * 86_400 + 5 * 3600, top: { name: 'chrome', cpu: 14 }, ping: { ms: 24 }, wifi: { ssid: t('Casa'), signal: 82 },
    servers: [{ port: 3000, title: '' }, { port: 5173, title: '' }], lastReply: { name: 'Atlas', at: now - 5 * 60_000 },
  };
}

const STARS = [[18, 30, 0], [34, 62, 1.1], [52, 28, 2.2], [68, 58, 0.6], [82, 36, 1.7], [44, 46, 2.8]] as const;
const FIREFLIES = [[20, 40, 0, 6], [38, 66, 1.4, 7.5], [57, 32, 2.6, 6.5], [74, 60, 0.8, 8], [86, 38, 3.4, 7]] as const;
const DROPS = [[10, 0], [22, 0.7], [33, 1.5], [45, 0.3], [56, 1.1], [67, 1.8], [78, 0.5], [90, 1.3]] as const;

const time = (at: number, timeZone?: string) => new Date(at).toLocaleTimeString(currentLocale(), { hour: '2-digit', minute: '2-digit', timeZone });
const percent = (n: number | null | undefined) => n == null ? '—' : `${Math.round(n)}%`;
function rate(bytes: number | undefined): string {
  if (bytes == null) return '—';
  const n = (v: number) => v.toLocaleString(currentLocale(), { maximumFractionDigits: v < 10 ? 1 : 0 });
  return bytes < 1_000_000 ? `${n(Math.round(bytes / 1000))} KB/s` : `${n(bytes / 1_000_000)} MB/s`;
}
function size(bytes: number): string {
  const tb = bytes >= 1e12;
  const v = tb ? bytes / 1e12 : bytes / 1e9;
  return `${v.toLocaleString(currentLocale(), { maximumFractionDigits: v < 10 ? 1 : 0 })} ${tb ? 'TB' : 'GB'}`;
}
/** A span of time: «3 d 4 h», «2 h 10 min», «25 min»; `short` keeps only the larger unit */
function span(seconds: number, short = false): string {
  const minutes = Math.max(0, Math.floor(seconds / 60));
  if (minutes < 60) return t('{n} min', { n: Math.max(1, minutes) });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return short ? `${hours} h` : `${hours} h ${minutes % 60} min`;
  return short ? `${Math.floor(hours / 24)} d` : `${Math.floor(hours / 24)} d ${hours % 24} h`;
}
/** ISO week of the year */
function week(at: number): number {
  const d = new Date(at);
  const day = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  day.setUTCDate(day.getUTCDate() + 4 - (day.getUTCDay() || 7));
  return Math.ceil(((day.getTime() - Date.UTC(day.getUTCFullYear(), 0, 1)) / 86_400_000 + 1) / 7);
}

function BatteryGlyph({ battery }: { battery: IdleInfo['battery'] }) {
  const level = battery?.percent ?? 0;
  const tone = !battery ? '' : battery.plugged ? 'is-green' : low(battery) ? 'is-red' : '';
  return <span className={`island-idle-battery ${tone}`}>
    <i style={{ width: `${battery ? Math.max(6, level) : 0}%` }} />
    {battery?.plugged && <Zap className="island-idle-bolt" strokeWidth={2.6} />}
  </span>;
}
const low = (battery: IdleInfo['battery']) => !!battery && !battery.plugged && battery.percent < 20;
const batteryText = (battery: IdleInfo['battery']) => battery === undefined ? '—' : battery === null ? t('Enchufado') : `${battery.percent}%`;

/** The screens that show two values of the same kind: the small pill shows one, then the other (`turn`) */
export const TAKES_TURNS: IslandIdleStyle[] = ['system', 'network', 'usage'];

/**
 * An information screen: on the grown pill one side each side of the sensor; on the small one (`compact`) the
 * essentials in a single centred line, over the sensor.
 */
function Info({ style, info, compact = false, turn = 0 }: { style: IslandIdleStyle; info: IdleInfo; compact?: boolean; turn?: number }) {
  const side = (content: React.ReactNode, extra = '') => <span className={`island-idle-side ${extra}`}>{content}</span>;
  const label = (text: string) => <small className="island-idle-k">{text}</small>;
  const icon = { className: 'island-idle-icon', strokeWidth: 2.4 } as const;
  const name = (text: string) => <span className="island-idle-name">{text}</span>;
  /** lead and trail on the grown pill; `one` on the small one (the lead when not given) */
  let lead: React.ReactNode = null, trail: React.ReactNode = null, one: React.ReactNode = undefined;
  switch (style) {
    case 'clock':
      lead = <b>{time(info.now)}</b>;
      trail = new Date(info.now).toLocaleDateString(currentLocale(), { weekday: 'short', day: 'numeric' });
      break;
    case 'battery':
      lead = <BatteryGlyph battery={info.battery} />;
      trail = <b className={low(info.battery) ? 'is-red' : ''}>{batteryText(info.battery)}</b>;
      one = <>{lead}{trail}</>;
      break;
    case 'clockBattery':
      lead = <b>{time(info.now)}</b>;
      trail = <>{info.battery !== null && <BatteryGlyph battery={info.battery} />}<b className={low(info.battery) ? 'is-red' : ''}>{batteryText(info.battery)}</b></>;
      one = <>{lead}<b className={low(info.battery) ? 'is-red' : ''}>{batteryText(info.battery)}</b>{info.battery?.plugged && <Zap {...icon} />}</>;
      break;
    case 'system':
      lead = <><Cpu {...icon} aria-label={t('Procesador')} /><b>{percent(info.cpu)}</b></>;
      trail = <><MemoryStick {...icon} aria-label={t('Memoria')} /><b>{percent(info.mem)}</b></>;
      break;
    case 'network':
      lead = <><ArrowDown {...icon} /><b>{rate(info.netRx)}</b></>;
      trail = <><ArrowUp {...icon} /><b>{rate(info.netTx)}</b></>;
      break;
    case 'usage': {
      const tone = (n: number | null | undefined) => n == null ? '' : n >= 90 ? 'is-red' : n >= 75 ? 'is-amber' : '';
      lead = <>{label('Claude')}<b className={tone(info.usage?.claude)}>{percent(info.usage?.claude)}</b></>;
      trail = <>{label('Codex')}<b className={tone(info.usage?.codex)}>{percent(info.usage?.codex)}</b></>;
      break;
    }
    case 'routine': {
      const r = info.routine;
      const left = r ? r.at - info.now : 0;
      const sameDay = r && new Date(r.at).toDateString() === new Date(info.now).toDateString();
      lead = <><CalendarClock {...icon} /><b>{!r ? '—' : left < 60 * 60_000 ? t('en {n} min', { n: Math.max(1, Math.ceil(left / 60_000)) })
        : sameDay ? time(r.at) : new Date(r.at).toLocaleDateString(currentLocale(), { weekday: 'short' })}</b></>;
      trail = name(r ? r.name : t('Sin rutinas'));
      break;
    }
    case 'inbox': {
      const n = info.unread ?? 0;
      lead = <><Mail {...icon} /><b>{n}</b></>;
      trail = <span>{n ? t('sin leer') : t('al día')}</span>;
      break;
    }
    case 'disk': {
      const d = info.disk;
      const free = <b className={d && d.free / d.total < 0.1 ? 'is-red' : ''}>{d ? size(d.free) : '—'}</b>;
      lead = <><HardDrive {...icon} /><b>{d ? d.name : '—'}</b></>;
      trail = <>{free}{label(t('libres'))}</>;
      one = <><HardDrive {...icon} />{free}</>;
      break;
    }
    case 'breaks': {
      if (info.resting) { lead = <Coffee {...icon} />; trail = <span>{t('De descanso')}</span>; break; }
      const sat = info.sitting ?? 0;
      const over = sat >= SIT_LIMIT;
      lead = <><Timer {...icon} className={`island-idle-icon ${over ? 'is-amber' : ''}`} /><b className={over ? 'is-amber' : ''}>{info.sitting == null ? '—' : t('{n} min', { n: Math.floor(sat / 60_000) })}</b></>;
      trail = over ? <span className="is-amber">{t('Descansa')}</span>
        : <span className="island-idle-meter"><i style={{ width: `${Math.min(100, (sat / SIT_LIMIT) * 100)}%` }} /></span>;
      break;
    }
    case 'date': {
      const day = new Date(info.now).toLocaleDateString(currentLocale(), { day: 'numeric', month: 'short' });
      lead = <><CalendarDays {...icon} /><b>{day}</b></>;
      trail = <>{label(t('Semana'))}<b>{week(info.now)}</b></>;
      one = <b>{day}</b>;
      break;
    }
    case 'utc':
      lead = <b>{time(info.now)}</b>;
      trail = <><Globe {...icon} />{label('UTC')}<b>{time(info.now, 'UTC')}</b></>;
      one = <>{label('UTC')}<b>{time(info.now, 'UTC')}</b></>;
      break;
    case 'batteryTime': {
      const b = info.battery;
      lead = <><BatteryGlyph battery={b} /><b className={low(b) ? 'is-red' : ''}>{batteryText(b)}</b></>;
      trail = b === undefined ? <span>—</span> : b === null ? <span>{t('Sin batería')}</span> : b.plugged ? <span className="is-green">{t('Cargando')}</span>
        : b.left ? <><Hourglass {...icon} /><b className={low(b) ? 'is-red' : ''}>{span(b.left)}</b></> : <span>{t('Calculando')}</span>;
      one = b?.plugged ? <><Zap {...icon} className="island-idle-icon is-green" /><b>{b.percent}%</b></>
        : <><Hourglass {...icon} /><b className={low(b) ? 'is-red' : ''}>{b?.left ? span(b.left, true) : b === null ? '—' : batteryText(b)}</b></>;
      break;
    }
    case 'aiReset': {
      const u = info.usage;
      const which = !u ? null : (u.codex ?? -1) > (u.claude ?? -1) ? 'codex' : 'claude';
      const at = which && u ? u[`${which}Reset`] ?? null : null;
      const pct = which && u ? u[which] : null;
      lead = <>{label(which === 'codex' ? 'Codex' : 'Claude')}<b className={pct != null && pct >= 90 ? 'is-red' : ''}>{percent(pct)}</b></>;
      trail = <><RefreshCw {...icon} /><b>{at ? span((at - info.now) / 1000) : '—'}</b></>;
      one = <><RefreshCw {...icon} /><b>{at ? span((at - info.now) / 1000, true) : '—'}</b></>;
      break;
    }
    case 'topProcess': {
      const p = info.top;
      lead = <><Activity {...icon} />{name(p ? p.name : '—')}</>;
      trail = <b className={p && p.cpu >= 50 ? 'is-amber' : ''}>{p ? percent(p.cpu) : '—'}</b>;
      one = <><b className={p && p.cpu >= 50 ? 'is-amber' : ''}>{p ? percent(p.cpu) : '—'}</b>{name(p ? p.name : '')}</>;
      break;
    }
    case 'ping': {
      const ms = info.ping === undefined || info.ping === null ? undefined : info.ping.ms;
      const tone = ms === null ? 'is-red' : ms === undefined ? '' : ms > 400 ? 'is-red' : ms > 150 ? 'is-amber' : 'is-green';
      lead = ms === null ? <WifiOff {...icon} className="island-idle-icon is-red" /> : <Signal {...icon} />;
      trail = ms === null ? <span className="is-red">{t('Sin conexión')}</span> : <b className={tone}>{ms === undefined ? '—' : `${ms} ms`}</b>;
      lead = <>{lead}{ms !== null && label(t('internet'))}</>;
      one = ms === null ? <><WifiOff {...icon} className="island-idle-icon is-red" /><span className="is-red">{t('Sin red')}</span></>
        : <><Signal {...icon} /><b className={tone}>{ms === undefined ? '—' : `${ms} ms`}</b></>;
      break;
    }
    case 'wifi': {
      const w = info.wifi;
      lead = w === null ? <><Cable {...icon} /><span>{t('Por cable')}</span></> : <><Wifi {...icon} />{name(w ? w.ssid : '—')}</>;
      trail = w?.signal != null ? <b className={w.signal < 30 ? 'is-amber' : ''}>{w.signal}%</b> : null;
      break;
    }
    case 'servers': {
      const list = info.servers ?? null;
      lead = <><Server {...icon} /><b>{list ? list.length : '—'}</b></>;
      trail = !list ? null : list.length ? name(list.map(s => `:${s.port}`).join(' ')) : <span>{t('ninguno')}</span>;
      one = <><Server {...icon} /><b>{list ? list.length : '—'}</b>{list?.length ? name(`:${list[0]!.port}`) : null}</>;
      break;
    }
    case 'uptime': {
      const up = info.uptime;
      const old = up != null && up >= UPTIME_LIMIT;
      lead = <><Power {...icon} className={`island-idle-icon ${old ? 'is-amber' : ''}`} /><b className={old ? 'is-amber' : ''}>{up == null ? '—' : span(up)}</b></>;
      trail = old ? <span className="is-amber">{t('Reinicia')}</span> : <span>{t('encendido')}</span>;
      one = <><Power {...icon} className={`island-idle-icon ${old ? 'is-amber' : ''}`} /><b className={old ? 'is-amber' : ''}>{up == null ? '—' : span(up, true)}</b></>;
      break;
    }
    case 'lastReply': {
      const r = info.lastReply;
      const ago = r ? span((info.now - r.at) / 1000, true) : '—';
      lead = <><MessageSquare {...icon} />{name(r ? r.name : t('Nadie aún'))}</>;
      trail = r ? <span>{t('hace {t}', { t: ago })}</span> : null;
      one = <><MessageSquare {...icon} /><b>{ago}</b></>;
      break;
    }
  }
  if (compact) {
    let key: string = style;
    if (TAKES_TURNS.includes(style)) { key = `${style}-${turn % 2}`; one = turn % 2 ? trail : lead; }
    else if (style === 'breaks' && info.resting) one = lead;
    return <span className="island-idle-info is-compact"><span key={key} className="island-idle-side is-one">{one === undefined ? lead : one}</span></span>;
  }
  return <span className="island-idle-info">{side(lead, 'is-lead')}{trail !== null && side(trail, 'is-trail')}</span>;
}

/** The animation's own parts, inside a box the size and shape of the resting pill. */
function Parts({ style, info, compact, turn }: { style: IslandIdleStyle; info: IdleInfo; compact?: boolean; turn?: number }) {
  switch (style) {
    case 'aurora': return <span className="island-idle-aura"><i /></span>;
    case 'eyes': return <span className="island-idle-row"><i /><i /></span>;
    case 'beat': return <span className="island-idle-beat"><i /></span>;
    case 'stars': return <>{STARS.map(([left, top, delay], n) => <i key={n} className="island-idle-star" style={{ left: `${left}%`, top: `${top}%`, animationDelay: `${delay}s` }} />)}</>;
    case 'wave': return <span className="island-idle-row is-wave">{[0, 1, 2, 3, 4, 5, 6].map(n => <i key={n} style={{ animationDelay: `${n * 0.15}s` }} />)}</span>;
    case 'ripple': return <span className="island-idle-ripple">{[0, 1, 2].map(n => <i key={n} style={{ animationDelay: `${n * 1.2}s` }} />)}</span>;
    case 'scan': return <span className="island-idle-clip"><i className="island-idle-scan" /></span>;
    case 'fireflies': return <span className="island-idle-clip">{FIREFLIES.map(([left, top, delay, dur], n) =>
      <i key={n} className="island-idle-firefly" style={{ left: `${left}%`, top: `${top}%`, animationDelay: `${delay}s, ${delay}s`, animationDuration: `${dur}s, ${dur / 2}s` }} />)}</span>;
    case 'rain': return <span className="island-idle-clip">{DROPS.map(([left, delay], n) => <i key={n} className="island-idle-drop" style={{ left: `${left}%`, animationDelay: `${delay}s` }} />)}</span>;
    case 'dots': return <span className="island-idle-row is-dots">{[0, 1, 2].map(n => <i key={n} style={{ animationDelay: `${n * 0.18}s` }} />)}</span>;
    case 'sunset': return <span className="island-idle-clip"><i className="island-idle-sun" /></span>;
    case 'shimmer': return <span className="island-idle-clip"><i className="island-idle-sheen" /></span>;
    case 'orbit': return <span className="island-idle-orbit"><b /><span><i /><i style={{ animationDelay: '-3s' }} /></span></span>;
    case 'ecg': return <svg className="island-idle-ecg" viewBox="0 0 100 30" preserveAspectRatio="none" aria-hidden="true">
      <path d="M0 15 H34 L38 11 L41 15 H44 L47 3 L51 27 L54 15 H58 L62 10 L66 15 H100" pathLength={100} /></svg>;
    case 'breathe': return <><span className="island-idle-glow"><i /></span><span className="island-idle-ring"><i /></span></>;
    case 'edge': case 'comet': return <span className="island-idle-ring"><i /></span>;
    case 'empty': return null;
    default: return <Info style={style} info={info} compact={compact} turn={turn} />;
  }
}

/**
 * The look at rest. `unit` is one point of the pill (1px on the island, larger in the previews). With `pill` it draws
 * its own pill underneath (the previews); without it, it is laid over the island's real one. Information screens show
 * `info`, or sample data when there is none (the previews); `compact` on the small pill.
 */
export function IslandIdleArt({ style, unit = 1, pill = false, className = '', boxStyle, info, compact, turn }: { style: IslandIdleStyle; unit?: number; pill?: boolean; className?: string; boxStyle?: React.CSSProperties; info?: IdleInfo; compact?: boolean; turn?: number }) {
  return <div className={`island-idle ${className}`} data-style={style} aria-hidden="true" style={{ ['--u' as string]: `${unit}px`, ...boxStyle }}>
    {pill && <i className="island-idle-fill" />}
    {style !== 'empty' && <Parts style={style} info={info ?? sampleIdleInfo()} compact={compact} turn={turn} />}
  </div>;
}
