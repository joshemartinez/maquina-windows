import React, { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, Eye, EyeOff, LayoutGrid, Palette, PowerOff, Settings } from 'lucide-react';
import type { ActivityOptions } from '../../lib/island';
import type { IslandIdleStyle } from '../../lib/desktopOverlays';
import { t } from '../../lib/i18n';
import { useActivity, useLatest } from './island/use-activity';
import { IslandRoundButton } from './island/island-button';
import { CompactText } from './island/island-text';
import { Center, Side, useToggle } from './islandParts';
import { ISLAND_IDLE_STYLES, IslandIdleArt, sampleIdleInfo } from './IslandIdle';
import { Tile, own } from './IslandLauncher';

/**
 * The island's own options, on a right click: how it looks at rest (chosen right there, one look after another with a
 * live preview, without opening Maquina), hiding it while nothing goes on, the quick actions, Maquina's desktop
 * settings, and turning the island off.
 */
export function OptionsActivity({ style, hideIdle, onStyle, onHideIdle, onLauncher, onSettings, onTurnOff }: {
  style: IslandIdleStyle; hideIdle: boolean;
  onStyle: (style: IslandIdleStyle) => void; onHideIdle: (hide: boolean) => void;
  onLauncher: () => void; onSettings: () => void; onTurnOff: () => void;
}) {
  const [page, setPage] = useState<'home' | 'look'>('home');
  // the choice shows here at once; Maquina saves it and sends it back
  const [value, setValue] = useState(style);
  useEffect(() => setValue(style), [style]);
  const [sure, setSure] = useState(false);
  useEffect(() => { if (!sure) return; const timer = setTimeout(() => setSure(false), 3000); return () => clearTimeout(timer); }, [sure]);
  const handlers = useLatest({ onStyle, onHideIdle, onLauncher, onSettings, onTurnOff });
  const toggle = useLatest(useToggle('options'));

  const current = ISLAND_IDLE_STYLES.find(s => s.id === value) ?? ISLAND_IDLE_STYLES[0]!;
  const group = ISLAND_IDLE_STYLES.filter(s => s.kind === current.kind);
  const index = group.findIndex(s => s.id === current.id);
  const pick = (next: IslandIdleStyle) => { setValue(next); handlers.current.onStyle(next); };
  const step = (by: number) => pick(group[(index + by + group.length) % group.length]!.id);
  const kind = (k: 'art' | 'info') => { if (k !== current.kind) pick(ISLAND_IDLE_STYLES.find(s => s.kind === k && s.id !== 'empty')!.id); };
  const shown = hideIdle ? t('Oculta') : t(current.label);

  const controls = useActivity((): ActivityOptions => ({
    id: 'options', priority: 39, label: t('Opciones de la isla'),
    onPress: () => toggle.current(),
    compact: { leading: <Palette size={18} />, trailing: <CompactText>{shown}</CompactText> },
    minimal: <Palette size={18} />,
    expanded: page === 'home' ? {
      center: <Center title={t('Isla dinámica')} subtitle={t('Sin actividad: {look}', { look: shown })} />,
      bottom: <div className="island-tiles" {...own}>
        <Tile icon={Palette} label={t('Aspecto')} title={t('Elegir cómo se ve la isla sin actividad')} onPress={() => setPage('look')} />
        <Tile icon={hideIdle ? Eye : EyeOff} label={t(hideIdle ? 'Mostrar' : 'Ocultar')} title={t(hideIdle ? 'Mostrar la isla cuando no pasa nada' : 'Ocultar la isla cuando no pasa nada')}
          onPress={() => handlers.current.onHideIdle(!hideIdle)} />
        <Tile icon={LayoutGrid} label={t('Accesos')} title={t('Accesos rápidos')} onPress={() => handlers.current.onLauncher()} />
        <Tile icon={Settings} label={t('Ajustes')} title={t('Ajustes de escritorio en Maquina')} onPress={() => handlers.current.onSettings()} />
        <Tile icon={PowerOff} label={t(sure ? '¿Seguro?' : 'Apagar')} title={t(sure ? 'Toca otra vez para apagar la isla (se enciende en Ajustes → Escritorio)' : 'Apagar la isla dinámica')}
          onPress={() => { if (sure) handlers.current.onTurnOff(); else setSure(true); }} />
      </div>,
    } : {
      leading: <Side><IslandRoundButton label={t('Anterior')} size={36} onPress={() => step(-1)}><ChevronLeft size={18} /></IslandRoundButton></Side>,
      center: <Center title={t(current.label)} subtitle={t('{n} de {total}', { n: index + 1, total: group.length })} />,
      trailing: <Side><IslandRoundButton label={t('Siguiente')} size={36} onPress={() => step(1)}><ChevronRight size={18} /></IslandRoundButton></Side>,
      bottom: <div className="island-look" {...own}>
        <IslandIdleArt style={current.id} pill className="is-preview" unit={0.82} info={sampleIdleInfo()} />
        <div className="island-look-tabs" role="tablist">
          <button type="button" role="tab" aria-selected={current.kind === 'art'} onClick={(e) => { e.stopPropagation(); kind('art'); }}>{t('Animaciones')}</button>
          <button type="button" role="tab" aria-selected={current.kind === 'info'} onClick={(e) => { e.stopPropagation(); kind('info'); }}>{t('Información')}</button>
          <button type="button" className="is-done" onClick={(e) => { e.stopPropagation(); setPage('home'); }}>{t('Listo')}</button>
        </div>
      </div>,
    },
  }), [page, value, hideIdle, sure, shown]);
  const { expand } = controls;
  // it was opened by a right click, so it opens straight away
  useEffect(() => { if (controls.id) expand(); }, [controls.id, expand]);
  return null;
}
