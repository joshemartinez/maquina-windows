import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { IS_LINUX } from '../../lib/platform';
import { ArrowUp, Check, ExternalLink, Hash, Loader2, Mic, Minus, Plus, Settings, Square, X } from 'lucide-react';
import { BotAvatar } from '../mascot/BotAvatar';
import { obaIds, prewarmObaBots, usePrewarmRunner } from '../../lib/mascot/prewarmAvatars';
import { MarketQuoteCard } from '../bots/MarketQuoteCard';
import { Bot } from 'lucide-react';
import { desktopAction, type DesktopAction, type DesktopItem, type DesktopSnapshot } from '../../lib/desktopOverlayBridge';
import { ACTIVITY_LABEL, dockItems } from '../../lib/desktopOverlays';
import { isTauriEnvironment } from '../../lib/tauriBridge';
import { useLanguage, t } from '../../lib/i18n';
import { DockChatTools } from './DockChatTools';
import { laneKey } from '../../lib/team';
import './desktopOverlays.css';
import { Halo } from '../ui/Halo';

/** What a dock item is doing, in the words the avatar engines understand */
const statusOf = (item: DesktopItem) => item.activity === 'working' ? 'working' as const : item.activity === 'waiting' ? 'waiting' as const : 'idle' as const;

/** Room beside the rail for its keyline, so the window does not cut it off */
const KEYLINE_ROOM = 2;

/**
 * A bot's face in the dock, live with Open Bot Avatar like in the app: it greets and follows the pointer on hover,
 * works while it works and waits while it waits for you. `still` keeps long lists (the picker) as pictures only.
 */
function Face({ item, size = 34, still = false }: { item: DesktopItem; size?: number; still?: boolean }) {
  return <span className="desktop-face" style={{ width: size, height: size }}>
    {item.avatar ? <BotAvatar source={item.avatar} size={size} label={item.name} agentId={item.id} still={still} status={still ? undefined : statusOf(item)} interactive={!still} /> : item.id.startsWith('channel:') ? <Hash size={size * 0.6} /> : <Bot size={size * 0.7} />}
    <i className={`desktop-status ${item.activity}`} aria-label={t(ACTIVITY_LABEL[item.activity])}>
      {item.activity === 'working' && <Halo kind="swell" size={12} grow={3} under={1} color="color-mix(in srgb, #8fd3ff 35%, transparent)" />}
    </i>
  </span>;
}

/** The floating bots dock: a separate, deliberately small webview on a screen edge (left, right or top).
 *  It never initializes team providers or notifications. */
export function DesktopOverlay() {
  const [snapshot, setSnapshot] = useState<DesktopSnapshot | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [picker, setPicker] = useState(false);
  const [menu, setMenu] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [answer, setAnswer] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [hover, setHover] = useState(false);
  const [dragged, setDragged] = useState<string | null>(null);
  const [notice, setNotice] = useState<DesktopItem | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const timeline = useRef<HTMLDivElement>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const previous = useRef<Map<string, number>>(new Map());
  const receivedDictation = useRef<string | null>(null);
  const receivedVoiceNotice = useRef<number | null>(null);
  // the grip drag: while it lasts the backend moves the window with the real cursor
  const drag = useRef<{ frame: number } | null>(null);
  const [dragPosition, setDragPosition] = useState<number | null>(null);

  useEffect(() => {
    document.documentElement.classList.add('desktop-overlay-document');
    document.body.classList.add('desktop-overlay-document');
    let alive = true;
    const receive = (value: DesktopSnapshot | null) => {
      if (!alive || !value?.preferences) return;
      setSnapshot(value);
      useLanguage.setState({ lang: value.lang });
      // follows the main window when the interface style changes there
      if (value.ui) document.documentElement.dataset.ui = value.ui;
    };
    if (!isTauriEnvironment()) return;
    const target = getCurrentWindow().label;
    const subscription = listen<DesktopSnapshot>('desktop-overlay-snapshot', e => receive(e.payload), { target });
    const hoverSubscription = listen<boolean>('desktop-overlay-hover', e => {
      if (!alive) return;
      if (closeTimer.current) clearTimeout(closeTimer.current);
      if (e.payload) setHover(true);
      else closeTimer.current = setTimeout(() => setHover(false), 450);
    }, { target });
    // The backend caches the latest snapshot and main pushes every change. A
    // startup refresh RPC was redundant and could outlive a StrictMode cleanup,
    // displaying a stale timeout even after snapshots had arrived successfully.
    void subscription.then(() => invoke<DesktopSnapshot>('desktop_overlay_snapshot')).then(receive).catch(e => { if (alive) setError(String(e)); });
    // Wayland never reports the global cursor, so the backend cannot tell when the pointer is over
    // the dock: the window is always interactive there and hover comes from its own pointer events.
    let leaveTimer: ReturnType<typeof setTimeout> | undefined;
    const selfEnter = () => { if (leaveTimer) clearTimeout(leaveTimer); setHover(true); };
    const selfLeave = () => { leaveTimer = setTimeout(() => setHover(false), 450); };
    if (IS_LINUX) {
      document.addEventListener('pointermove', selfEnter);
      document.addEventListener('pointerleave', selfLeave);
    }
    return () => {
      alive = false;
      void subscription.then(fn => fn()); void hoverSubscription.then(fn => fn());
      if (closeTimer.current) clearTimeout(closeTimer.current);
      if (leaveTimer) clearTimeout(leaveTimer);
      document.removeEventListener('pointermove', selfEnter);
      document.removeEventListener('pointerleave', selfLeave);
    };
  }, []);

  const p = snapshot?.preferences;
  const items = snapshot?.items ?? [];
  const pinned = p ? dockItems(p.items, items) : [];
  // the dock has its own copy of the avatar library: work out its bots here too, so their first hover does not stall
  usePrewarmRunner(1500);
  const pinnedBots = obaIds(pinned.map(i => i.avatar)).join('|');
  useEffect(() => { if (pinnedBots) prewarmObaBots(pinnedBots.split('|')); }, [pinnedBots]);
  const active = items.find(item => item.id === selected);
  const chatState = selected ? snapshot?.chats?.[selected] : undefined;
  const activeThread = chatState?.thread ?? '';
  const draftKey = selected ? laneKey(selected, activeThread) : '';
  const voiceStatus = snapshot?.island?.dictation;
  const ownDictation = snapshot?.dockDictationOwner === (isTauriEnvironment() ? getCurrentWindow().label : '');
  const voiceLabel = ownDictation && voiceStatus === 'recording' ? 'Terminar dictado' : 'Dictar mensaje';
  const requests = snapshot?.requests.filter(r => selected?.startsWith('channel:')
    ? r.thread === `c-${selected.slice('channel:'.length)}`
    : r.agentId === selected && (r.thread ?? '') === activeThread) ?? [];
  const messages = selected ? snapshot?.conversations[selected] ?? [] : [];
  const scale = (p?.dockScale ?? 100) / 100;
  const top = p?.edge === 'top';
  const position = dragPosition ?? p?.position ?? 0.5;
  // seats are 44 px circles 10 px apart inside 10 px of padding; the add button and the grip close the rail
  const seat = 44 * scale, gap = 10, pad = 10, grip = 12;
  const fillet = Math.round(24 * scale);
  const panelWidth = 380, panelGap = 18;
  // thickness: across the edge; length: along it (vertical on a side, horizontal on top)
  const railThickness = Math.round(seat + 2 * pad);
  const screenLength = (top ? window.screen.availWidth : window.screen.availHeight) - 24 - 2 * fillet;
  const railLength = Math.min(screenLength, Math.round(2 * pad + Math.max(1, pinned.length) * (seat + gap) + seat + gap + grip));
  // a reply that just finished brings an auto-hidden dock out, so the card beside it can be seen
  const hidden = !!p?.autoHide && !hover && !selected && !picker && menu === null && !(notice && p?.showFinished);
  const anyUnread = pinned.some(i => i.activity === 'unread');
  const hasPanel = !!selected || picker || menu !== null || !!(notice && p?.showFinished);
  const panelLength = selected ? Math.min(560, window.screen.availHeight - (top ? railThickness + panelGap : 0) - 30) : hasPanel ? 360 : 0;
  const tabThickness = 6, tabLength = Math.round(railLength * 0.35);
  const along = hidden ? tabLength : railLength + 2 * fillet;
  // On a side the panel sits beside the rail; on top it hangs below it. The window leaves room for the fillets, and
  // across the edge for the rail's keyline (the thin outline drawn just outside it, desktopOverlays.css)
  const width = top
    ? Math.max(along, hasPanel && !hidden ? panelWidth : 0)
    : hidden ? tabThickness + KEYLINE_ROOM : railThickness + (hasPanel ? panelGap + panelWidth : KEYLINE_ROOM);
  const height = top
    ? hidden ? tabThickness + KEYLINE_ROOM : railThickness + (hasPanel ? panelGap + panelLength : KEYLINE_ROOM)
    : Math.max(along, panelLength);
  const offset = (room: number) => room * position + (hidden ? 0 : fillet);
  const railStyle: React.CSSProperties = top
    ? { width: hidden ? tabLength : railLength, height: hidden ? tabThickness : railThickness, marginLeft: offset(width - along) }
    : { width: hidden ? tabThickness : railThickness, height: hidden ? tabLength : railLength, alignSelf: 'flex-start', marginTop: offset(height - along) };
  // the window keeps the rail still on screen while it grows; the panel follows the rail along the top edge
  const panelStyle: React.CSSProperties | undefined = top ? { marginLeft: Math.max(0, (width - panelWidth) * position), height: panelLength, maxHeight: panelLength } : undefined;
  const move = (delta: number) => change({ type: 'preferences', patch: { position: Math.max(0, Math.min(1, position + delta)) } });
  // the rail travels the screen length minus its own length (with its fillets) per unit of position
  const travel = Math.max(1, (top ? window.screen.availWidth : window.screen.availHeight) - along);
  // Wayland exposes no global cursor: the webview rebuilds the screen coordinate from its own pointer
  // (window origin = position × travel + constant, and the constant cancels out in the differences).
  const dragStep = (phase: 'start' | 'move' | 'end', alongClient?: number) => invoke<number>('desktop_overlay_drag', {
    phase, travel,
    along: IS_LINUX && alongClient !== undefined ? position * travel + alongClient : undefined,
  });
  const startDrag = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    drag.current = { frame: 0 };
    void dragStep('start', top ? e.clientX : e.clientY).catch(e => setError(String(e)));
  };
  const dragTo = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d || d.frame) return;
    const alongClient = top ? e.clientX : e.clientY;
    d.frame = requestAnimationFrame(() => {
      d.frame = 0;
      void dragStep('move', alongClient).then(next => { if (drag.current === d) setDragPosition(next); }).catch(e => setError(String(e)));
    });
  };
  const endDrag = () => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    cancelAnimationFrame(d.frame);
    void dragStep('end').then(final => {
      if (Math.abs(final - (p?.position ?? 0.5)) < 0.0005) { setDragPosition(null); return; }
      setDragPosition(final);
      change({ type: 'preferences', patch: { position: final } });
    }).catch(e => { setDragPosition(null); setError(String(e)); });
  };

  useLayoutEffect(() => {
    if (!root.current || !p || !isTauriEnvironment()) return;
    let pending: ReturnType<typeof setTimeout>;
    const update = () => {
      clearTimeout(pending);
      pending = setTimeout(() => {
        if (!root.current) return;
        const hits = [...root.current.querySelectorAll<HTMLElement>('[data-desktop-hit]')].map(el => {
          const r = el.getBoundingClientRect();
          return { x: r.x, y: r.y, width: r.width, height: r.height };
        });
        void invoke('desktop_overlay_layout', { width, height, hits }).catch(e => setError(String(e)));
      }, 0);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(root.current);
    return () => { clearTimeout(pending); observer.disconnect(); };
  }, [width, height, p, selected, picker, menu, notice, hidden, position]);

  useEffect(() => { if (!drag.current) setDragPosition(null); }, [p?.position]);
  useEffect(() => {
    if (timeline.current) timeline.current.scrollTop = timeline.current.scrollHeight;
  }, [selected, activeThread, messages.length, requests.length]);
  useEffect(() => {
    if (selected && active?.at) void desktopAction({ type: 'read', id: selected }).catch(e => setError(String(e)));
  }, [selected, activeThread, active?.at]);

  useEffect(() => {
    const dictated = snapshot?.dockDictation;
    if (!dictated || dictated.at === receivedDictation.current || !isTauriEnvironment() || dictated.source !== getCurrentWindow().label) return;
    receivedDictation.current = dictated.at;
    const key = laneKey(dictated.id, dictated.thread);
    setDrafts(d => ({ ...d, [key]: `${d[key] ?? ''}${d[key]?.trim() ? ' ' : ''}${dictated.text}` }));
    void desktopAction({ type: 'dock-dictation-taken', at: dictated.at }).catch(e => setError(String(e)));
  }, [snapshot?.dockDictation]);

  useEffect(() => {
    const notice = snapshot?.dockDictationNotice;
    if (!ownDictation || !notice || receivedVoiceNotice.current === notice.at) return;
    receivedVoiceNotice.current = notice.at;
    setError(notice.message);
  }, [ownDictation, snapshot?.dockDictationNotice]);

  useEffect(() => {
    if (!snapshot) return;
    for (const item of snapshot.items) {
      const before = previous.current.get(item.id);
      if (before !== undefined && item.at > before && item.activity === 'unread' && selected !== item.id) setNotice(item);
      previous.current.set(item.id, item.at);
    }
  }, [snapshot, selected]);
  useEffect(() => {
    if (!notice || hover) return;
    // long enough to notice from another app; the bot keeps its mark on the rail until you read it
    const timer = setTimeout(() => setNotice(null), 15000);
    return () => clearTimeout(timer);
  }, [notice, hover]);
  useEffect(() => { if (selected && snapshot && !items.some(i => i.id === selected)) setSelected(null); }, [snapshot, selected]);

  const run = async (action: DesktopAction) => {
    setBusy(true); setError('');
    try { await desktopAction(action); return true; }
    catch (e) { setError(String(e).replace(/^Error:\s*/, '')); return false; }
    finally { setBusy(false); }
  };
  const choose = (id: string) => { setSelected(id); setPicker(false); setMenu(null); setNotice(null); setAnswer(''); void run({ type: 'select', id }); };
  const close = () => { setSelected(null); setPicker(false); setMenu(null); setNotice(null); setError(''); void desktopAction({ type: 'close' }).catch(() => {}); };
  const reveal = async (action: DesktopAction) => { if (await run(action)) await invoke('desktop_overlay_reveal'); };
  // a click outside the dock (another app, the desktop, the dock's own see-through area) takes its window's focus
  // away: the right-click menu, the picker and the chat close, as with Escape. Not while dictating into the chat, so
  // the text has somewhere to land; a draft stays for when the chat opens again.
  const dictatingHere = ownDictation && !!voiceStatus;
  const away = useRef(() => {});
  away.current = () => {
    if (dictatingHere) return;
    if (selected) close();
    else { setMenu(null); setPicker(false); }
  };
  useEffect(() => {
    const blur = () => away.current();
    window.addEventListener('blur', blur);
    return () => window.removeEventListener('blur', blur);
  }, []);
  const change = (patch: Parameters<typeof desktopAction>[0] & { type: 'preferences' }) => void run(patch);
  const pin = (id: string, on: boolean) => {
    const ids = pinned.map(i => i.id);
    change({ type: 'preferences', patch: { items: on ? [...ids, id] : ids.filter(x => x !== id) } });
  };
  const enter = () => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
    setHover(true);
  };
  const leave = () => {
    closeTimer.current = setTimeout(() => setHover(false), 450);
  };

  const panelMenu = menu !== null && <div className="desktop-panel desktop-menu" data-desktop-hit>
    <h3>Paneles de Maquina</h3>
    {menu && <button onClick={() => { pin(menu, false); setMenu(null); }}><Minus size={15} /> Quitar del dock</button>}
    <button onClick={() => { void reveal({ type: 'settings' }); setMenu(null); }}><Settings size={15} /> Ajustes de escritorio</button>
    <button onClick={() => change({ type: 'preferences', patch: { dockEnabled: false } })}><X size={15} /> Ocultar el dock</button>
    <p>Puedes volver a activarlo en Ajustes → Escritorio.</p>
    <button onClick={() => setMenu(null)}>Cerrar menú</button>
  </div>;

  const chat = active && <section className="desktop-panel desktop-chat" data-desktop-hit aria-label={active.name}>
    <header><Face item={active} size={30} /><div className="desktop-title"><strong>{active.name}</strong><small>{ACTIVITY_LABEL[active.activity]}</small></div>
      <button title="Abrir en Maquina" aria-label="Abrir en Maquina" onClick={() => void reveal({ type: 'open', id: active.id })}><ExternalLink size={15} /></button>
      <button title="Cerrar chat" aria-label="Cerrar chat" onClick={close}><X size={16} /></button></header>
    {!active.id.startsWith('channel:') && <DockChatTools key={active.id} id={active.id} chat={chatState} busy={busy} run={run} />}
    <div className="desktop-messages" ref={timeline} aria-live="polite" aria-relevant="additions text">
      {!messages.length && <p className="desktop-empty">{activeThread === 'new' ? 'Escribe el primer mensaje del nuevo hilo. Trabajará aparte del chat principal.' : 'Escribe un mensaje para empezar.'}</p>}
      {messages.map(m => <article key={m.id} data-no-i18n="" className={`desktop-message ${m.incoming ? 'from-user' : ''} ${m.error ? 'message-error' : ''}`}>
        {m.author && <strong className="desktop-message-author">{m.author}</strong>}{m.text || (m.marketQuotes?.length ? '' : '…')}
        {m.marketQuotes?.map((quote, i) => <MarketQuoteCard key={`${quote.symbol}-${i}`} quote={quote} />)}
      </article>)}
      {requests.map(req => <section className="desktop-request" key={req.id}>
        <strong>{req.kind === 'approve' ? 'Solicitud de permiso' : 'El bot necesita tu respuesta'}</strong>
        <p data-no-i18n="">{req.question}</p>
        {req.tool && <code data-no-i18n="">{req.tool}</code>}
        {req.input != null && <details><summary>Ver detalles</summary><pre data-no-i18n="">{typeof req.input === 'string' ? req.input : JSON.stringify(req.input, null, 2)}</pre></details>}
        {req.kind === 'approve' ? <div className="desktop-request-options"><button disabled={busy} onClick={() => void run({ type: 'answer', id: req.id, answer: { allow: false } })}>Rechazar</button><button disabled={busy} onClick={() => void run({ type: 'answer', id: req.id, answer: { allow: true } })}><Check size={14} /> Permitir</button></div> : <>
          <div className="desktop-request-options">{req.options.map((option, i) => <button data-no-i18n="" disabled={busy} key={i} onClick={() => void run({ type: 'answer', id: req.id, answer: { text: option } })}>{option}</button>)}</div>
          <form onSubmit={e => { e.preventDefault(); if (answer.trim()) void run({ type: 'answer', id: req.id, answer: { text: answer } }).then(ok => { if (ok) setAnswer(''); }); }}><input aria-label="Tu respuesta" placeholder={t('Tu respuesta')} value={answer} onChange={e => setAnswer(e.target.value)} /><button aria-label="Responder" disabled={busy || !answer.trim()}><ArrowUp size={16} /></button></form>
        </>}
      </section>)}
      {(chatState ? chatState.working : active.activity === 'working') && <p className="desktop-working">El bot está trabajando…</p>}
    </div>
    {error && <p className="desktop-error" role="alert">{error}</p>}
    <form className="desktop-composer" onSubmit={e => {
      e.preventDefault(); const text = drafts[draftKey] ?? '';
      if (text.trim()) void run({ type: 'send', id: active.id, text, thread: activeThread }).then(ok => { if (ok) setDrafts(d => d[draftKey] === text ? { ...d, [draftKey]: '' } : d); });
    }}>
      <textarea aria-label="Mensaje al bot" placeholder={t('Escribe un mensaje…')} value={drafts[draftKey] ?? ''} rows={2} onChange={e => setDrafts(d => ({ ...d, [draftKey]: e.target.value }))}
        onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); e.currentTarget.form?.requestSubmit(); } }} />
      <button type="button" title={t(voiceLabel)} aria-label={voiceLabel} aria-pressed={!!ownDictation && !!voiceStatus} disabled={busy || (!!voiceStatus && (!ownDictation || voiceStatus !== 'recording')) || !!snapshot?.island?.voice} onClick={() => void run(ownDictation && voiceStatus === 'recording' ? { type: 'dictation-stop' } : { type: 'dock-dictation-start', id: active.id, thread: activeThread })}>
        {ownDictation && (voiceStatus === 'loading' || voiceStatus === 'transcribing') ? <Loader2 size={16} className="desktop-spin" /> : ownDictation && voiceStatus === 'recording' ? <Square size={14} /> : <Mic size={16} />}
      </button>
      {(chatState ? chatState.working : active.activity === 'working') && !active.id.startsWith('channel:') && <button type="button" title="Detener bot" aria-label="Detener bot" disabled={busy} onClick={() => void run({ type: 'stop', id: active.id, thread: activeThread })}><Square size={14} /></button>}
      <button title="Enviar mensaje" aria-label="Enviar mensaje" disabled={busy || !(drafts[draftKey] ?? '').trim()}><ArrowUp size={18} /></button>
    </form>
  </section>;

  const addPicker = picker && <section className="desktop-panel desktop-picker" data-desktop-hit>
    <header><strong>Añadir al dock</strong><button aria-label="Cerrar selector" onClick={() => setPicker(false)}><X size={16} /></button></header>
    <input type="search" placeholder={t('Buscar bots y canales')} aria-label="Buscar bots y canales" value={search} onChange={e => setSearch(e.target.value)} />
    <div className="desktop-picker-list">{items.filter(i => i.name.toLowerCase().includes(search.toLowerCase())).map(i => {
      const on = pinned.some(x => x.id === i.id);
      return <button key={i.id} aria-pressed={on} disabled={busy} onClick={() => pin(i.id, !on)}><Face item={i} size={30} still /><span data-no-i18n="">{i.name}</span>{on ? <Check size={16} /> : <Plus size={16} />}</button>;
    })}{!items.length && <p className="desktop-empty">Crea tu primer bot en Maquina.</p>}</div>
    <button onClick={() => void reveal({ type: 'settings' })}><Settings size={14} /> Ajustes de escritorio</button>
  </section>;

  const finished = !selected && !picker && menu === null && notice && p?.showFinished && <button className="desktop-panel desktop-finished" data-desktop-hit onClick={() => choose(notice.id)}>
    <Face item={notice} /><strong data-no-i18n="">{notice.name}</strong><small>Respuesta nueva</small><p data-no-i18n="">{notice.preview}</p>
  </button>;

  return <div ref={root} className={`desktop-overlay desktop-dock ${hidden ? 'is-hidden' : ''} ${anyUnread ? 'has-unread' : ''}`} data-edge={p?.edge ?? 'right'} data-theme={(snapshot?.mode ?? (snapshot?.dark === false ? 'light' : 'dark')) === 'dark' ? 'dark' : 'light'} data-mode={snapshot?.mode}
    style={{ ...snapshot?.palette, width, height, '--desktop-tint': snapshot?.tint ?? '#8bd9b4', '--dock-scale': scale, '--dock-pos': position } as React.CSSProperties}
    onMouseEnter={enter} onMouseLeave={leave} onKeyDown={e => { if (e.key === 'Escape') { close(); e.stopPropagation(); } }}
    onContextMenu={e => { e.preventDefault(); setMenu(''); }}>
    <nav className="desktop-rail" data-desktop-hit aria-label="Dock de bots de Maquina" style={railStyle}>
      {!hidden && <>
        <div className="desktop-rail-items">{pinned.map(i => <button draggable key={i.id} data-activity={i.activity} aria-label={`${i.name}: ${t(ACTIVITY_LABEL[i.activity])}`} title={`${i.name} · ${t(ACTIVITY_LABEL[i.activity])}`} aria-pressed={selected === i.id}
          onClick={() => selected === i.id ? close() : choose(i.id)}
          onContextMenu={e => { e.preventDefault(); e.stopPropagation(); setMenu(i.id); setSelected(null); setPicker(false); }}
          onDragStart={e => { setDragged(i.id); e.dataTransfer.setData('text/plain', i.id); e.dataTransfer.effectAllowed = 'move'; }}
          onDragEnd={() => setDragged(null)} onDragOver={e => e.preventDefault()}
          onDrop={e => { e.preventDefault(); if (!dragged || dragged === i.id) return; const ids = pinned.map(x => x.id).filter(x => x !== dragged); ids.splice(ids.indexOf(i.id), 0, dragged); change({ type: 'preferences', patch: { items: ids } }); setDragged(null); }}>
          {i.activity === 'unread' && <><Halo kind="swell" size={44 * scale} grow={6} color="color-mix(in srgb, #31cf76 22%, transparent)" time="2.4s" /><i className="dock-unread-ring" /></>}
          <Face item={i} size={Math.round(40 * scale)} />
        </button>)}</div>
        <button className="desktop-add" title="Añadir bots y canales" aria-label="Añadir bots y canales" onClick={() => { setPicker(v => !v); setSelected(null); setMenu(null); }}><Plus size={18} /></button>
        <button className="desktop-grip" title="Arrastra para mover el dock" aria-label="Mover dock"
          onPointerDown={e => { if (e.button !== 0) return; e.currentTarget.setPointerCapture(e.pointerId); startDrag(e); }}
          onPointerMove={dragTo}
          onPointerUp={endDrag} onPointerCancel={endDrag} onLostPointerCapture={endDrag}
          onKeyDown={e => {
            const back = top ? 'ArrowLeft' : 'ArrowUp', forward = top ? 'ArrowRight' : 'ArrowDown';
            if (e.key === back || e.key === forward) { e.preventDefault(); move(e.key === back ? -0.05 : 0.05); }
          }} />
      </>}
    </nav>
    {!hidden && hasPanel && <div className="desktop-panel-slot" style={panelStyle}>{panelMenu || chat || addPicker || finished}</div>}
    {error && !selected && <div className="desktop-floating-error" data-desktop-hit role="alert">{error}<button onClick={() => setError('')} aria-label="Cerrar error"><X size={14} /></button></div>}
  </div>;
}
