import React, { useEffect, useRef, useState } from 'react';
import { ArrowUp, Camera, Mic, Monitor, Paperclip, Square, Timer, X } from 'lucide-react';
import type { ActivityOptions } from '../../lib/island';
import { useActivity, useLatest } from './island/use-activity';
import { IslandRoundButton } from './island/island-button';
import { Center, Face, red, run } from './islandParts';
import type { DesktopIslandState, DesktopItem } from '../../lib/desktopOverlayBridge';
import type { QuickAction } from './IslandLauncher';
import { t } from '../../lib/i18n';

/**
 * The island's composer: called up from any app with the island's shortcut, from the launcher, or by dropping files on
 * the island. Pick a bot, write or dictate, Enter sends (with the files); the chips dictate into the field, attach a
 * capture of the screen, record the screen or start a timer. Escape or a click elsewhere closes it.
 */

export interface DroppedFile { name: string; data: string; size: number }
/** Files larger than this are refused: they travel to the main window as one message */
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_FILES = 5;

/** Reads dropped files as base64, within the island's limits. */
export async function readDropped(list: FileList | File[]): Promise<{ files: DroppedFile[]; refused: number }> {
  const files: DroppedFile[] = [];
  let refused = 0;
  for (const file of [...list]) {
    if (files.length >= MAX_FILES || file.size > MAX_FILE_BYTES) { refused++; continue; }
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
    files.push({ name: file.name, data, size: file.size });
  }
  return { files, refused };
}

export interface ComposerSeed { text: string; botId: string | null }
type Dictation = DesktopIslandState['dictation'];

interface ComposerProps {
  bots: DesktopItem[]; files: DroppedFile[]; notice: string; seed: ComposerSeed;
  /** dictated text to add to the field (a new `at` adds it once) */
  inject: { text: string; at: number } | null;
  dictation: Dictation;
  onRemove: (name: string) => void; onClose: () => void;
  onQuick: (action: QuickAction) => void; onTimer: (minutes: number, pomodoro?: boolean) => void;
  onBot: (id: string) => void;
  /** whether something is written in the field (a click outside the island leaves the composer open then) */
  onDraft?: (written: boolean) => void;
}

function ComposerBody({ bots, files, notice, seed, inject, dictation, onRemove, onClose, onQuick, onTimer, onBot, onDraft }: Omit<ComposerProps, 'shortcut'>) {
  const [text, setText] = useState(seed.text);
  useEffect(() => { onDraft?.(Boolean(text.trim())); }, [text]);
  const [index, setIndex] = useState(() => Math.max(0, bots.findIndex((b) => b.id === seed.botId)));
  const [timers, setTimers] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const bot = bots.length ? bots[index % bots.length]! : null;
  useEffect(() => { if (bot) onBot(bot.id); }, [bot?.id]);
  // dictated text lands in the field, after what is already written
  const injected = useRef(inject?.at ?? 0);
  useEffect(() => {
    if (!inject || inject.at <= injected.current) return;
    injected.current = inject.at;
    if (inject.text.trim()) setText((current) => current.trim() ? `${current.trimEnd()} ${inject.text.trim()}` : inject.text.trim());
    input.current?.focus();
  }, [inject?.at]);
  // the window takes the keyboard when the shortcut calls it up; the field follows once it is on screen
  useEffect(() => {
    const timers = [0, 120, 400].map((ms) => setTimeout(() => input.current?.focus(), ms));
    return () => timers.forEach(clearTimeout);
  }, []);
  const send = async () => {
    if (!bot || busy || (!text.trim() && !files.length)) return;
    setBusy(true); setError('');
    if (await run({ type: 'send', id: bot.id, text: text.trim() || t('Te paso estos archivos.'), files: files.map(({ name, data }) => ({ name, data })) })) onClose();
    else { setError(t('No se pudo enviar. Inténtalo de nuevo.')); setBusy(false); }
  };
  const timer = (minutes: number, pomodoro = false) => onTimer(minutes, pomodoro);
  const listening = dictation === 'recording';
  // keys stay in the field: the island itself would take Enter and Space as a press
  const keys = (e: React.KeyboardEvent) => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); void send(); }
    if (e.key === 'Escape') { e.preventDefault(); onClose(); }
    if (e.key === 'Tab' && bots.length > 1) { e.preventDefault(); setIndex((i) => i + (e.shiftKey ? bots.length - 1 : 1)); }
  };
  return <div className="island-composer" onPointerDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()}>
    <div className="island-composer-row">
      <button type="button" className="island-composer-bot" title={bot ? t('Escribir a {name} · Tab cambia de bot', { name: bot.name }) : ''} aria-label={t('Cambiar de bot')} disabled={bots.length < 2} onClick={() => setIndex((i) => i + 1)}>
        <Face item={bot} size={30} />
      </button>
      <input ref={input} className="island-composer-input" value={text} disabled={busy || !bot} onChange={(e) => setText(e.target.value)} onKeyDown={keys}
        placeholder={bot ? t('Escribe a {name}…', { name: bot.name }) : t('Crea un bot en Maquina para escribirle')} aria-label={t('Mensaje para el bot')} />
      <IslandRoundButton label={t('Enviar')} size={36} color="var(--island-accent)" iconColor="var(--island-accent-ink)" disabled={busy || !bot || (!text.trim() && !files.length)} onPress={() => void send()}><ArrowUp size={18} /></IslandRoundButton>
    </div>
    <div className="island-composer-chips">
      {files.map((f) => <span key={f.name} className="island-chip"><Paperclip size={12} />{f.name}<button type="button" aria-label={t('Quitar {name}', { name: f.name })} onClick={() => onRemove(f.name)}><X size={11} /></button></span>)}
      {listening
        ? <button type="button" className="island-chip is-live" onClick={() => void run({ type: 'dictation-stop' })}><Square size={11} />{t('Detener dictado')}</button>
        : dictation
          ? <span className="island-chip is-busy"><Mic size={12} />{t(dictation === 'loading' ? 'Preparando…' : 'Transcribiendo…')}</span>
          : <button type="button" className="island-chip" title={t('Dictar en el campo')} onClick={() => onQuick('dictate')}><Mic size={12} />{t('Dictar')}</button>}
      {!files.length && !dictation && (timers
        ? <>
            <button type="button" className="island-chip" onClick={() => timer(5)}><Timer size={12} />{t('5 min')}</button>
            <button type="button" className="island-chip" onClick={() => timer(25)}><Timer size={12} />{t('25 min')}</button>
            <button type="button" className="island-chip" onClick={() => timer(25, true)}><Timer size={12} />{t('Pomodoro')}</button>
          </>
        : <>
            <button type="button" className="island-chip" title={t('Adjuntar una captura de la pantalla')} onClick={() => onQuick('capture')}><Camera size={12} />{t('Captura')}</button>
            <button type="button" className="island-chip" title={t('Grabar toda la pantalla')} onClick={() => onQuick('record')}><Monitor size={12} />{t('Grabar')}</button>
            <button type="button" className="island-chip" title={t('Temporizador o pomodoro')} aria-label={t('Temporizador o pomodoro')} onClick={() => setTimers(true)}><Timer size={12} /></button>
          </>)}
      {(error || notice) && <span className="island-composer-note" style={{ color: error ? red : undefined }}>{error || notice}</span>}
    </div>
  </div>;
}

export function ComposeActivity({ bots, files, notice, shortcut, seed, inject, dictation, onRemove, onClose, onQuick, onTimer, onBot, onDraft }: ComposerProps & { shortcut: string }) {
  const handlers = useLatest({ onRemove, onClose, onQuick, onTimer, onBot, onDraft });
  const controls = useActivity((): ActivityOptions => ({
    id: 'compose', priority: 40, label: t('Escribir a un bot'),
    compact: { leading: <Face item={bots[0] ?? null} size={22} /> },
    expanded: {
      center: <Center title={t('Pide algo a tus bots')} subtitle={shortcut ? t('{shortcut} desde cualquier app · Esc para cerrar', { shortcut }) : t('Esc para cerrar')} />,
      bottom: <ComposerBody bots={bots} files={files} notice={notice} seed={seed} inject={inject} dictation={dictation}
        onRemove={(name) => handlers.current.onRemove(name)} onClose={() => handlers.current.onClose()}
        onQuick={(action) => handlers.current.onQuick(action)} onTimer={(minutes, pomodoro) => handlers.current.onTimer(minutes, pomodoro)}
        onBot={(id) => handlers.current.onBot(id)} onDraft={(written) => handlers.current.onDraft?.(written)} />,
    },
  }), [bots.map((b) => b.id).join('|'), files.map((f) => f.name).join('|'), notice, shortcut, inject?.at, dictation]);
  const { expand } = controls;
  // it opens straight away and stays open: it is something you write in
  useEffect(() => { if (controls.id) expand(); }, [controls.id, expand]);
  return null;
}
