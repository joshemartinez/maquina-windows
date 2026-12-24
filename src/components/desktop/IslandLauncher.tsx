import React, { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { AppWindow, ArrowLeft, AudioLines, Camera, Check, Copy, Mic, MessageSquare, Monitor, Timer, X } from 'lucide-react';
import type { ActivityOptions } from '../../lib/island';
import { useActivity, useLatest } from './island/use-activity';
import { IslandButton, IslandRoundButton } from './island/island-button';
import { CompactText } from './island/island-text';
import { ACCENT, Center, Face, Glyph, Row, Side, green, red, useToggle } from './islandParts';
import type { DesktopItem } from '../../lib/desktopOverlayBridge';
import { t } from '../../lib/i18n';

/**
 * The island at rest is not just a black pill: a tap on it opens the launcher, a row of quick actions. Write to a bot,
 * dictate (the text comes back to the island to copy or send), talk to a bot, record the whole screen, take a capture
 * and ask a bot about it, or start a focus timer. The face on the left picks the bot that writing and talking go to.
 */

export type QuickAction = 'write' | 'dictate' | 'talk' | 'record' | 'capture' | 'timer';
/** What a timer tile starts */
export interface TimerChoice { minutes: number; pomodoro?: boolean }

const TILES: { id: QuickAction; icon: typeof Mic; label: string; hint: string; bot?: boolean }[] = [
  { id: 'write', icon: MessageSquare, label: 'Escribir', hint: 'Escribir a {name}', bot: true },
  { id: 'dictate', icon: Mic, label: 'Dictar', hint: 'Dictar texto para copiarlo o enviarlo' },
  { id: 'talk', icon: AudioLines, label: 'Hablar', hint: 'Hablar con {name}', bot: true },
  { id: 'record', icon: Monitor, label: 'Grabar', hint: 'Grabar toda la pantalla' },
  { id: 'capture', icon: Camera, label: 'Captura', hint: 'Capturar la pantalla y preguntar a un bot' },
  { id: 'timer', icon: Timer, label: 'Enfoque', hint: 'Temporizador o pomodoro' },
];
const TIMERS: (TimerChoice & { label: string; unit: string })[] = [
  { minutes: 5, label: '5', unit: 'min' },
  { minutes: 15, label: '15', unit: 'min' },
  { minutes: 25, label: '25', unit: 'min' },
];

/** Re-renders when the minute changes, so the launcher's clock stays right while it is open. */
function useMinute() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 10_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}
const greeting = (hour: number) => t(hour < 6 ? 'Buenas noches' : hour < 13 ? 'Buenos días' : hour < 21 ? 'Buenas tardes' : 'Buenas noches');

// presses inside the launcher are its own: they must not reach the island's press handling
export const own = { onPointerDown: (e: React.PointerEvent) => e.stopPropagation(), onClick: (e: React.MouseEvent) => e.stopPropagation() };

export function Tile({ icon: Icon, text, label, title, disabled, onPress }: { icon?: typeof Mic; text?: string; label: string; title: string; disabled?: boolean; onPress: () => void }) {
  return <button type="button" className="island-tile" title={title} aria-label={title} disabled={disabled}
    onPointerDown={own.onPointerDown} onClick={(e) => { e.stopPropagation(); onPress(); }}>
    <span className="island-tile-icon">{Icon ? <Icon size={19} strokeWidth={2.2} /> : <span className="island-tile-number">{text}</span>}</span>
    <span className="island-tile-label">{label}</span>
  </button>;
}

export function LauncherActivity({ bot, bots, onCycle, onAction, onTimer, onReveal }: {
  bot: DesktopItem | null; bots: number;
  onCycle: () => void; onAction: (action: QuickAction) => void; onTimer: (choice: TimerChoice) => void; onReveal: () => void;
}) {
  const [page, setPage] = useState<'home' | 'timer'>('home');
  const now = useMinute();
  const handlers = useLatest({ onCycle, onAction, onTimer, onReveal });
  const toggle = useLatest(useToggle('launcher'));
  const clock = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const day = now.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
  const name = bot?.name ?? 'Maquina';
  const controls = useActivity((): ActivityOptions => ({
    id: 'launcher', priority: 38, label: t('Accesos rápidos de Maquina'),
    onPress: () => toggle.current(),
    compact: { leading: <Face item={bot} size={22} />, trailing: <CompactText>{clock}</CompactText> },
    minimal: <Face item={bot} size={22} />,
    expanded: {
      leading: <Side>
        <button type="button" className="island-composer-bot" {...own} onClick={(e) => { e.stopPropagation(); handlers.current.onCycle(); }} disabled={bots < 2}
          title={bots > 1 ? t('{name} · toca para cambiar de bot', { name }) : name} aria-label={t('Cambiar de bot')}>
          <Face item={bot} size={44} />
        </button>
      </Side>,
      center: <Center title={greeting(now.getHours())} subtitle={`${day} · ${clock} · ${name}`} />,
      trailing: <Side><IslandRoundButton label={t('Abrir Maquina')} size={36} onPress={() => handlers.current.onReveal()}><AppWindow size={17} /></IslandRoundButton></Side>,
      bottom: <div className="island-tiles" {...own}>
        {page === 'home'
          ? TILES.map((tile) => <Tile key={tile.id} icon={tile.icon} label={t(tile.label)} title={t(tile.hint, { name })} disabled={tile.bot && !bot}
              onPress={() => tile.id === 'timer' ? setPage('timer') : handlers.current.onAction(tile.id)} />)
          : <>
              <Tile icon={ArrowLeft} label={t('Volver')} title={t('Volver')} onPress={() => setPage('home')} />
              {TIMERS.map((choice) => <Tile key={choice.minutes} text={choice.label} label={t(choice.unit)} title={t('Temporizador de {n} min', { n: choice.minutes })} onPress={() => handlers.current.onTimer(choice)} />)}
              <Tile icon={Timer} label={t('Pomodoro')} title={t('Pomodoro: 25 min de concentración y 5 de descanso')} onPress={() => handlers.current.onTimer({ minutes: 25, pomodoro: true })} />
            </>}
      </div>,
    },
  }), [bot?.id, bot?.avatar, name, bots, page, clock, day]);
  const { expand } = controls;
  // it was opened by a tap, so it opens straight away
  useEffect(() => { if (controls.id) expand(); }, [controls.id, expand]);
  return null;
}

/** Copies in the island's own window, which has the keyboard focus right after the tap. */
async function copyText(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch {
    const area = document.createElement('textarea');
    area.value = text; area.style.position = 'fixed'; area.style.opacity = '0';
    document.body.appendChild(area); area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  }
}

/** Text dictated from the island, waiting to be copied or sent to a bot. */
export function DictatedActivity({ text, onSend, onDone }: { text: string; onSend: () => void; onDone: () => void }) {
  const [copied, setCopied] = useState<boolean | null>(null);
  const handlers = useLatest({ onSend, onDone });
  const toggle = useLatest(useToggle('dictated'));
  const empty = !text.trim();
  useActivity((): ActivityOptions => ({
    id: 'dictated', priority: 26, alert: true,
    label: t('Dictado listo'),
    onPress: () => toggle.current(),
    compact: { leading: <Glyph icon={Mic} color={empty ? red : green} />, trailing: <CompactText color={empty ? red : green}>{t(empty ? 'Sin texto' : 'Listo')}</CompactText> },
    minimal: <Glyph icon={Mic} color={empty ? red : green} />,
    expanded: {
      leading: <Side><Glyph icon={Mic} color={empty ? red : green} size={30} /></Side>,
      center: <Center title={t('Dictado')} subtitle={empty ? t('No se oyó nada. Prueba otra vez.') : `«${text}»`} lines={2} />,
      trailing: <Side><IslandRoundButton label={t('Cerrar')} size={32} onPress={() => handlers.current.onDone()}><X size={16} /></IslandRoundButton></Side>,
      bottom: empty ? undefined : <div className="island-bottom"><Row>
        <IslandButton size="compact" onPress={() => void copyText(text).then(setCopied)}>
          {copied ? <><Check size={16} />{t('Copiado')}</> : copied === false ? t('No se pudo copiar') : <><Copy size={16} />{t('Copiar')}</>}
        </IslandButton>
        <IslandButton size="compact" tone={ACCENT} onPress={() => handlers.current.onSend()}>{t('Enviar a un bot')}</IslandButton>
      </Row></div>,
    },
  }), [text, copied]);
  return null;
}

/** A quick action that failed after the launcher closed: shown for a moment, then gone. */
export function FlashActivity({ text, onDone }: { text: string; onDone: () => void }) {
  const done = useLatest(onDone);
  useEffect(() => { const timer = setTimeout(() => done.current(), 6000); return () => clearTimeout(timer); }, [text]);
  useActivity((): ActivityOptions => ({
    id: 'flash', priority: 27, alert: true, label: text,
    onPress: () => done.current(),
    compact: { leading: <Glyph icon={X} color={red} />, trailing: <CompactText color={red}>{t('Error')}</CompactText> },
    minimal: <Glyph icon={X} color={red} />,
    expanded: {
      leading: <Side><Glyph icon={X} color={red} size={30} /></Side>,
      center: <Center title={t("No se pudo hacer")} subtitle={t(text)} lines={2} />,
    },
  }), [text]);
  return null;
}

/** Takes a capture of the screen as a PNG, base64. The caller hides the island first. */
export const screenshot = () => invoke<string>('desktop_island_screenshot');
