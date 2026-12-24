import React, { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { ArrowDown, ArrowUp, Keyboard, Monitor } from 'lucide-react';
import { comboFromEvent } from '../voice/ShortcutCapture';
import { useSettingsStore } from '../../store/useSettingsStore';
import { useTeamStore } from '../../store/useTeamStore';
import { DEFAULT_DESKTOP_OVERLAYS, dockItems, type DesktopOverlaysPreferences } from '../../lib/desktopOverlays';
import { isTauriEnvironment } from '../../lib/tauriBridge';
import { AvatarImage } from '../mascot/AvatarImage';
import { useIslandTimerStore } from '../../store/useIslandTimerStore';
import { ISLAND_IDLE_STYLES, IslandIdleArt, type IslandIdleChoice } from '../desktop/IslandIdle';
import type { IslandIdleStyle } from '../../lib/desktopOverlays';

/** A text preference saved when the field is left or Enter is pressed, not on every key (the shortcut registers on save). */
function CommitInput({ value, onCommit, label, placeholder, width = 200 }: { value: string; onCommit: (v: string) => void; label: string; placeholder?: string; width?: number }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const commit = () => { if (draft.trim() !== value) onCommit(draft.trim()); };
  return <input aria-label={label} placeholder={placeholder} className={inputClass} style={{ ...inputStyle, width }} value={draft} onChange={e => setDraft(e.target.value)} onBlur={commit} onKeyDown={e => { if (e.key === 'Enter') { commit(); (e.target as HTMLInputElement).blur(); } }} />;
}

/**
 * A global shortcut recorded by pressing it: click, press the combination, done (Esc cancels). While recording, the
 * island's current shortcut is released so pressing it again is read here instead of calling the island up.
 */
function ShortcutField({ value, active, label, onCommit }: { value: string; active: boolean; label: string; onCommit: (v: string) => void }) {
  const [capturing, setCapturing] = useState(false);
  const [hint, setHint] = useState('');
  const latest = useRef({ value, active, onCommit });
  latest.current = { value, active, onCommit };
  useEffect(() => {
    if (!capturing) return;
    const register = (accelerator: string) => isTauriEnvironment()
      ? invoke('desktop_island_shortcut', { accelerator: latest.current.active ? accelerator : '' }).catch(() => {}) : Promise.resolve();
    void register('');
    let next: string | null = null;
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') { setCapturing(false); return; }
      if (['Control', 'Shift', 'Alt', 'Meta', 'OS'].includes(e.key)) return;
      const combo = comboFromEvent(e);
      // a global shortcut with only Shift would take capitals away from every app
      if (!combo || (!/^F\d+$/.test(combo.split('+').pop()!) && !(e.ctrlKey || e.altKey || e.metaKey))) {
        setHint('Usa una letra, número, Espacio o tecla F junto con Ctrl, Alt o Win');
        return;
      }
      next = combo;
      setCapturing(false);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      const chosen = next ?? latest.current.value;
      // put a shortcut back explicitly: saving the same value again would not re-register it
      void register(chosen);
      if (next !== null && next !== latest.current.value) latest.current.onCommit(next);
    };
  }, [capturing]);
  return <span className="flex flex-col items-end gap-1">
    <span className="flex items-center gap-1.5">
      <button type="button" aria-label={label} aria-pressed={capturing} title="Haz clic y pulsa la combinación (Esc para cancelar)"
        className={smallButtonClass} style={capturing ? { boxShadow: '0 0 0 1px var(--tint)' } : undefined}
        onClick={() => { setHint(''); setCapturing(c => !c); }}
        onBlur={() => setCapturing(false)}>
        <Keyboard size={13} />{capturing ? 'Pulsa la combinación…' : (value || 'Sin atajo')}
      </button>
      {value && !capturing && <button type="button" className={smallButtonClass} aria-label={`Quitar ${label.toLowerCase()}`} onClick={() => onCommit('')}>Quitar</button>}
    </span>
    {hint && capturing && <span className="text-[10px]" style={{ color: 'var(--muted-foreground)' }}>{hint}</span>}
  </span>;
}

/** The island's colours in a preview: the app's own background, text and accent, as the real island takes them */
const islandPreviewColours = { '--island-fill': 'var(--background)', '--island-ink': 'var(--foreground)', '--island-accent': 'var(--tint)' } as React.CSSProperties;

/** A strip of desktop wallpaper, the backdrop of every island preview */
const WALLPAPER = 'linear-gradient(160deg, #3b4a6b 0%, #6d5a7a 55%, #c98f6b 100%)';

/**
 * What the island does when nothing is going on: hidden, or resting as a pill with an animation or with a screen of
 * information. One button opens all the choices, each playing live (the information ones with sample data).
 */
function IslandIdleRow({ value, hidden, onChange }: { value: IslandIdleStyle; hidden: boolean; onChange: (choice: { hidden: boolean; style?: IslandIdleStyle }) => void }) {
  const [open, setOpen] = useState(false);
  const current = hidden ? 'Oculta' : (ISLAND_IDLE_STYLES.find(s => s.id === value) ?? ISLAND_IDLE_STYLES[0]!).label;
  const tile = (key: string, on: boolean, label: string, hint: string, art: React.ReactNode, pick: () => void) =>
    <button key={key} role="radio" aria-checked={on} onClick={pick} title={hint}
      className="rounded-xl text-left overflow-hidden cursor-pointer flex flex-col transition-colors"
      style={{ border: `1px solid ${on ? 'var(--tint)' : 'var(--border)'}`, boxShadow: on ? '0 0 0 1px var(--tint)' : undefined, background: 'var(--card)' }}>
      <span className="flex items-center justify-center h-20 w-full" style={{ background: WALLPAPER, ...islandPreviewColours }}>{art}</span>
      <span className="px-2.5 py-2 flex flex-col gap-0.5">
        <span className="text-[12px] font-medium">{label}</span>
        <span className="text-[11px] leading-snug" style={{ color: 'var(--muted-foreground)' }}>{hint}</span>
      </span>
    </button>;
  const choice = (style: IslandIdleChoice) => tile(style.id, !hidden && style.id === value, style.label, style.hint,
    <IslandIdleArt style={style.id} pill className="is-preview" />, () => onChange({ hidden: false, style: style.id }));
  const heading = (text: string) => <span key={text} className="text-[11px] font-medium uppercase tracking-wide pt-1" style={{ gridColumn: '1 / -1', color: 'var(--muted-foreground)' }}>{text}</span>;
  return <>
    <Row label="Sin actividad" hint="Cómo queda la isla cuando no pasa nada. Es pequeña y se agranda al pasar el cursor por encima; la información se ve en los dos tamaños, con más detalle al agrandarse.">
      <span className="text-[12px]" style={{ color: 'var(--muted-foreground)' }}>{current}</span>
      <button className={smallButtonClass} aria-expanded={open} onClick={() => setOpen(o => !o)}>{open ? 'Cerrar' : 'Personalizar'}</button>
    </Row>
    {open && <Block><div role="radiogroup" aria-label="Isla en reposo" className="grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))' }}>
      {heading('Animaciones')}
      {tile('hidden', hidden, 'Oculta', 'Desaparece y vuelve sola cuando hay algo que mostrar. Los accesos rápidos, con el atajo.',
        <span className="text-[11px] opacity-70" style={{ color: '#fff' }}>—</span>, () => onChange({ hidden: true }))}
      {ISLAND_IDLE_STYLES.filter(s => s.kind === 'art').map(choice)}
      {heading('Información')}
      {ISLAND_IDLE_STYLES.filter(s => s.kind === 'info').map(choice)}
    </div></Block>}
  </>;
}

function IslandTimerRow() {
  const timer = useIslandTimerStore(s => s.timer);
  const start = useIslandTimerStore(s => s.start);
  const cancel = useIslandTimerStore(s => s.cancel);
  return <Row label="Temporizador" hint={timer ? (timer.finishedAt ? 'Terminado: la isla lo muestra hasta que lo cierres.' : timer.pomodoro ? 'Pomodoro en marcha: se controla desde la isla.' : 'En marcha: se controla desde la isla.') : 'Cuenta atrás en la isla, o un pomodoro (25 min de concentración y 5 de descanso). También desde el atajo de la isla.'}>
    {timer
      ? <button className={smallButtonClass} onClick={cancel}>Cancelar temporizador</button>
      : <>{[5, 15, 25].map(m => <button key={m} className={smallButtonClass} onClick={() => start(m)}>{m} min</button>)}<button className={smallButtonClass} onClick={() => start(25, true)}>Pomodoro</button></>}
  </Row>;
}
import { Block, Choice, Group, Row, Slider, Toggle, inputClass, inputStyle, smallButtonClass } from './settingsUi';

export function DesktopOverlaysSection() {
  const p = useSettingsStore(s => s.desktopOverlays);
  const update = useSettingsStore(s => s.updatePreferences);
  const agents = useTeamStore(s => s.agents);
  const channels = useTeamStore(s => s.channels);
  const [displays, setDisplays] = useState<{ id: string; name: string }[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    if (isTauriEnvironment()) void invoke<typeof displays>('desktop_overlay_displays').then(setDisplays).catch(e => setError(String(e)));
  }, []);
  const patch = (value: Partial<DesktopOverlaysPreferences>) => update({ desktopOverlays: { ...p, ...value } });
  const available = [
    ...agents.map(a => ({ id: a.id, name: a.name, avatar: a.avatar })),
    ...channels.filter(c => !c.archived).map(c => ({ id: `channel:${c.id}`, name: `# ${c.name}`, avatar: null })),
  ];
  const pinned = dockItems(p.items, available);
  const move = (id: string, offset: number) => {
    const ids = pinned.map(i => i.id);
    const index = ids.indexOf(id);
    const other = index + offset;
    if (other < 0 || other >= ids.length) return;
    [ids[index], ids[other]] = [ids[other], ids[index]];
    patch({ items: ids });
  };

  const islandRow = (label: string, hint: string, key: 'islandTerminals' | 'islandRoutines' | 'islandQuota' | 'islandCommands' | 'islandServers', toggle: string) =>
    <Row label={label} hint={hint}><Toggle label={toggle} checked={p[key]} onChange={on => patch({ [key]: on })} /></Row>;
  const seat = (i: { id: string; name: string; avatar: typeof available[number]['avatar'] }) =>
    <span key={i.id}>{i.avatar ? <AvatarImage source={i.avatar} size={22} label={i.name} /> : <span className="px-1">#</span>}</span>;

  return <div className="space-y-6">
    {/* where everything sits: one picture of the screen with the island and the dock, and which screen they use */}
    <Group title="Escritorio" description="La isla dinámica y el dock de bots viven en tu escritorio, fuera de la ventana de Maquina. Al cerrar con la X, Maquina sigue activa. Puedes abrirla o salir desde su icono en la bandeja del sistema.">
      <Block><div className="relative h-40 rounded-xl overflow-hidden" style={{ background: WALLPAPER, border: '1px solid var(--border)', ...islandPreviewColours }} aria-hidden="true">
        {p.islandEnabled && <div className="absolute top-2 left-1/2 -translate-x-1/2">
          {p.islandHideIdle
            ? <span className="text-[10px] px-2 py-0.5 rounded-full" style={{ background: 'rgba(0,0,0,.35)', color: '#fff' }}>Isla oculta sin actividad</span>
            : <IslandIdleArt style={p.islandIdleStyle} unit={0.8} pill className="is-preview" />}
        </div>}
        {p.dockEnabled && (p.edge === 'top'
          ? <div className="absolute top-0 -translate-x-1/2 rounded-b-xl bg-neutral-950 text-white px-2 py-1 flex items-center gap-2" style={{ left: `${10 + p.position * 80}%` }}>
              {pinned.slice(0, 3).map(seat)}<span className="text-neutral-400">+</span>
            </div>
          : <div className="absolute -translate-y-1/2 rounded-xl bg-neutral-950 text-white px-1 py-2 flex flex-col gap-2" style={{ [p.edge]: 0, top: `${15 + p.position * 70}%` }}>
              {pinned.slice(0, 3).map(seat)}<span className="text-center text-neutral-400">+</span>
            </div>)}
        {!p.islandEnabled && !p.dockEnabled && <div className="absolute inset-0 flex items-center justify-center text-white/70"><Monitor className="w-8 h-8" /></div>}
      </div></Block>
      <Row label="Pantalla de los paneles"><select aria-label="Pantalla de los paneles" className={inputClass} style={{ ...inputStyle, maxWidth: 280 }} value={p.monitor} onChange={e => patch({ monitor: e.target.value })}>
        <option value="primary">Pantalla principal</option><option value="all">Todas las pantallas</option>
        {displays.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
        {!['primary', 'all', ...displays.map(d => d.id)].includes(p.monitor) && <option value={p.monitor}>Pantalla desconectada (usa la principal)</option>}
      </select></Row>
      {error && <Block><p role="alert">{error}</p></Block>}
    </Group>

    {/* the island: on or off, when it shows, how it rests, and the shortcut */}
    <Group title="Isla dinámica" description="Una píldora arriba en el centro de la pantalla: muestra los bots que trabajan, las preguntas y permisos que esperan tu respuesta, las respuestas nuevas, la voz y las grabaciones. Tócala para abrir sus accesos rápidos: escribir o hablar con un bot, dictar, grabar la pantalla, hacer una captura o empezar un temporizador.">
      <Row label="Mostrar isla dinámica"><Toggle label="Mostrar isla dinámica" checked={p.islandEnabled} onChange={islandEnabled => patch({ islandEnabled })} /></Row>
      {p.islandEnabled && <>
        <Row label="Solo con Maquina minimizada o cerrada" hint={p.islandOnlyWhenAway ? "La isla aparece al minimizar Maquina o cerrarla con la X." : "La isla queda a la vista también con Maquina abierta."}><Toggle label="Isla solo con Maquina minimizada o cerrada" checked={p.islandOnlyWhenAway} onChange={islandOnlyWhenAway => patch({ islandOnlyWhenAway })} /></Row>
        <IslandIdleRow value={p.islandIdleStyle} hidden={p.islandHideIdle} onChange={({ hidden, style }) => patch(style ? { islandHideIdle: hidden, islandIdleStyle: style } : { islandHideIdle: hidden })} />
        <Row label="Atajo para escribir a tus bots" hint="Abre la isla con un campo para escribir a un bot desde cualquier app. También puedes soltar archivos sobre la isla. Haz clic y pulsa la combinación."><ShortcutField label="Atajo para escribir a tus bots" value={p.islandShortcut} active={p.islandEnabled} onCommit={islandShortcut => patch({ islandShortcut, islandShortcutChosen: true })} /></Row>
      </>}
    </Group>

    {/* what else the island follows, each a notice of its own */}
    {p.islandEnabled && <Group title="Avisos de la isla" description="Además de tus bots, la isla puede seguir otras cosas de Maquina y avisarte.">
      {islandRow('Agentes de la terminal', 'Claude Code, Codex y otros agentes en las terminales de Maquina: trabajando, esperando un sí o un no, o terminados.', 'islandTerminals', 'Agentes de la terminal en la isla')}
      {islandRow('Rutinas y workflows', 'Cuenta atrás de la próxima rutina, progreso de los workflows y sus aprobaciones.', 'islandRoutines', 'Rutinas y workflows en la isla')}
      {islandRow('Cuota de uso', 'Aviso cuando Claude Code o Codex pasan del 80 % de su cuota.', 'islandQuota', 'Cuota de uso en la isla')}
      {islandRow('Comandos largos', 'Aviso cuando termina un comando de más de un minuto en una terminal con integración de shell.', 'islandCommands', 'Comandos largos en la isla')}
      {islandRow('Servidores locales nuevos', 'Aviso cuando arranca un servidor web en tu equipo, para abrirlo en el navegador.', 'islandServers', 'Servidores locales nuevos en la isla')}
    </Group>}

    {/* things the island keeps on screen for you */}
    {p.islandEnabled && <Group title="Temporizador y cotizaciones" description="Lo que la isla mantiene a la vista mientras trabajas.">
      <IslandTimerRow />
      <Row label="Cotizaciones vigiladas" stacked hint="Símbolos que la isla muestra siempre, con su precio actualizado cada minuto (por ejemplo BTC-USD, AAPL o EURUSD=X). También desde el botón del ojo de una cotización en el chat.">
        <div className="flex flex-wrap items-center gap-1.5">
          {p.islandQuotes.map(q => <span key={q} className={smallButtonClass + ' inline-flex items-center gap-1'}>{q}<button aria-label={`Dejar de vigilar ${q}`} onClick={() => patch({ islandQuotes: p.islandQuotes.filter(x => x !== q) })}>×</button></span>)}
          {p.islandQuotes.length < 8 && <CommitInput label="Añadir símbolo" placeholder="Añadir símbolo…" width={150} value="" onCommit={symbol => { const v = symbol.toUpperCase(); if (/^[\w.^=:-]{1,24}$/.test(v) && !p.islandQuotes.includes(v)) patch({ islandQuotes: [...p.islandQuotes, v] }); }} />}
        </div>
      </Row>
    </Group>}

    {/* the dock: on or off, then where it sits and how it behaves */}
    <Group title="Dock flotante de bots" description="Tus bots a mano cuando Maquina está minimizada o cerrada en la bandeja del sistema. Abre un chat rápido, responde preguntas y permisos, o salta a la conversación completa en Maquina.">
      <Row label="Mostrar dock flotante"><Toggle label="Mostrar dock flotante" checked={p.dockEnabled} onChange={dockEnabled => patch({ dockEnabled })} /></Row>
      {p.dockEnabled && <>
        <Row label="Solo con Maquina minimizada o cerrada" hint={p.dockOnlyWhenAway ? "El dock aparece al minimizar Maquina o cerrarla con la X, y se oculta al volver a abrirla." : "El dock queda siempre a la vista, también con Maquina abierta."}><Toggle label="Solo con Maquina minimizada o cerrada" checked={p.dockOnlyWhenAway} onChange={dockOnlyWhenAway => patch({ dockOnlyWhenAway })} /></Row>
        <Row label="Borde de la pantalla"><Choice value={p.edge} onChange={edge => patch({ edge })} options={[{ value: 'left', label: 'Izquierda' }, { value: 'top', label: 'Arriba' }, { value: 'right', label: 'Derecha' }]} /></Row>
        <Row label={p.edge === 'top' ? 'Posición horizontal' : 'Posición vertical'} hint="También puedes arrastrar el asa del dock o moverla con las flechas del teclado."><Slider label={p.edge === 'top' ? 'Posición horizontal' : 'Posición vertical'} min={0} max={100} step={1} value={Math.round(p.position * 100)} onChange={v => patch({ position: v / 100 })} format={n => `${n}%`} /></Row>
        <Row label="Tamaño del dock"><Slider label="Tamaño del dock" min={70} max={140} step={5} value={p.dockScale} onChange={dockScale => patch({ dockScale })} format={n => `${n}%`} /></Row>
        <Row label="Ocultar automáticamente" hint="Deja una pequeña pestaña en el borde. Acerca el cursor para mostrar el dock."><Toggle label="Ocultar automáticamente" checked={p.autoHide} onChange={autoHide => patch({ autoHide })} /></Row>
        <Row label="Mostrar respuestas terminadas" hint="Muestra una tarjeta breve junto al dock cuando llega una respuesta nueva."><Toggle label="Mostrar respuestas terminadas" checked={p.showFinished} onChange={showFinished => patch({ showFinished })} /></Row>
      </>}
    </Group>

    {p.dockEnabled && <Group title="Bots y canales del dock" description="Elige cuáles aparecen y en qué orden. También puedes añadirlos con + y arrastrarlos en el dock.">
      {!available.length && <Block>Crea tu primer bot en Maquina.</Block>}
      {available.map(i => {
        const index = pinned.findIndex(x => x.id === i.id);
        return <Row key={i.id} label={i.name} icon={i.avatar ? <AvatarImage source={i.avatar} size={25} label={i.name} /> : undefined}>
          {index >= 0 && <><button aria-label={`Subir ${i.name}`} disabled={index === 0} className={smallButtonClass} onClick={() => move(i.id, -1)}><ArrowUp size={13} /></button><span className="text-[10px] opacity-50">{index + 1}</span><button aria-label={`Bajar ${i.name}`} disabled={index === pinned.length - 1} className={smallButtonClass} onClick={() => move(i.id, 1)}><ArrowDown size={13} /></button></>}
          <Toggle label={`Mostrar ${i.name} en el dock`} checked={index >= 0} onChange={on => patch({ items: on ? [...pinned.map(x => x.id), i.id] : pinned.filter(x => x.id !== i.id).map(x => x.id) })} />
        </Row>;
      })}
    </Group>}

    <button className={smallButtonClass} onClick={() => update({ desktopOverlays: { ...DEFAULT_DESKTOP_OVERLAYS } })}>Restablecer paneles de escritorio</button>
  </div>;
}
