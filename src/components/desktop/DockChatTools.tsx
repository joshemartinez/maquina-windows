import React, { useEffect, useState } from 'react';
import { ChevronDown, Plus, Shrink, X } from 'lucide-react';
import type { DesktopAction, DesktopChatState } from '../../lib/desktopOverlayBridge';
import { t } from '../../lib/i18n';

type Run = (action: DesktopAction) => Promise<boolean>;

/** Inline panels stay inside the dock's native window and its interactive hit region. */
export function DockChatTools({ id, chat, busy, run }: { id: string; chat?: DesktopChatState; busy: boolean; run: Run }) {
  const [panel, setPanel] = useState<'model' | 'context' | null>(null);
  const [confirmNew, setConfirmNew] = useState(false);
  const [key, setKey] = useState(chat?.runtime.key ?? '');
  const [model, setModel] = useState(chat?.runtime.model ?? '');
  const [query, setQuery] = useState('');
  useEffect(() => { setPanel(null); setConfirmNew(false); }, [id, chat?.thread]);
  const catalog = chat?.catalog?.key === key ? chat.catalog : undefined;
  const connection = catalog?.connections.find(c => c.key === key);
  const usage = chat?.context;
  const pct = usage?.window ? Math.min(100, Math.round(usage.tokens / usage.window * 100)) : null;
  const share = pct ?? 0;
  const currentModel = catalog?.models.some(m => m.id === model);
  const showModel = () => {
    if (panel === 'model') { setPanel(null); return; }
    setPanel('model'); setConfirmNew(false); setQuery('');
    setKey(chat?.runtime.key ?? ''); setModel(chat?.runtime.model ?? '');
    void run({ type: 'models-load', id });
  };
  return <div className="desktop-chat-tools" onKeyDown={e => {
    if (e.key === 'Escape' && panel) { e.stopPropagation(); setPanel(null); setConfirmNew(false); }
  }}>
    <div className="desktop-chat-toolbar">
      <button type="button" className="desktop-runtime" aria-label="Cambiar modelo y proveedor" aria-expanded={panel === 'model'} onClick={showModel} disabled={busy}>
        <span data-no-i18n="">{chat ? `${chat.runtime.label} · ${chat.runtime.model === 'default' ? t('Predeterminado') : chat.runtime.model}` : t('Modelo y proveedor')}</span><ChevronDown size={13} />
      </button>
      <button type="button" aria-label="Contexto" title={pct === null ? t('Contexto sin medición disponible') : `${t('Contexto')}: ${pct}%`} aria-expanded={panel === 'context'} onClick={() => { setPanel(panel === 'context' ? null : 'context'); setConfirmNew(false); }}>
        <svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true" className={`desktop-context-ring${share >= 90 ? ' is-danger' : share >= 70 ? ' is-warning' : ''}`}>
          <circle cx="10" cy="10" r="7" fill="none" stroke="currentColor" strokeWidth="2" opacity=".2" />
          <circle cx="10" cy="10" r="7" fill="none" stroke="currentColor" strokeWidth="2" strokeDasharray="44" strokeDashoffset={44 * (1 - share / 100)} transform="rotate(-90 10 10)" />
          {pct === null && <circle cx="10" cy="10" r="1" fill="currentColor" />}
        </svg>{pct !== null && <small>{pct}%</small>}
      </button>
    </div>
    <div className="desktop-thread-bar">
      <select aria-label="Hilo del bot" disabled={busy || !chat} value={chat?.thread ?? ''} onChange={e => void run({ type: 'thread-select', id, thread: e.target.value })}>
        <option value="">{t('Chat principal')}</option>
        {chat?.threads.map(thread => <option key={thread.id} value={thread.id}>{thread.title}{thread.status === 'running' ? ' · …' : ''}</option>)}
        {chat?.thread === 'new' && <option value="new">{t('Hilo nuevo')}</option>}
      </select>
      <button type="button" aria-label="Nuevo hilo" title={t('Hilo nuevo: trabaja aparte, en paralelo al chat')} disabled={busy || !chat || chat.thread === 'new'} onClick={() => void run({ type: 'thread-select', id, thread: 'new' })}><Plus size={15} /><span>{t('Nuevo hilo')}</span></button>
    </div>
    {panel && <section className="desktop-chat-details" aria-label={panel === 'model' ? 'Modelo y proveedor' : 'Contexto'}>
      <div className="desktop-details-title"><strong>{panel === 'model' ? t('Modelo y proveedor') : t('Contexto')}</strong><button type="button" aria-label="Cerrar controles del chat" onClick={() => setPanel(null)}><X size={14} /></button></div>
      {panel === 'model' ? <form onSubmit={e => { e.preventDefault(); void run({ type: 'model-set', id, key, model }).then(ok => { if (ok) setPanel(null); }); }}>
        <label>{t('Proveedor')}<select aria-label="Proveedor de IA" value={key} disabled={busy || !catalog} onChange={e => { const next = e.target.value; setKey(next); setModel(''); setQuery(''); void run({ type: 'models-load', id, key: next }); }}>
          {!catalog && <option value={key}>{chat?.runtime.label ?? t('Cargando…')}</option>}
          {catalog?.connections.map(c => <option key={c.key} value={c.key} disabled={!c.available}>{c.label}{c.hint ? ` · ${t(c.hint)}` : ''}</option>)}
        </select></label>
        {connection?.freeForm ? <label>{t('Modelo')}<input aria-label="Modelo de IA" value={model} onChange={e => setModel(e.target.value)} disabled={busy} placeholder={t('Nombre del modelo')} /></label> : <>
          {!!catalog?.models.length && <input type="search" aria-label="Buscar modelos de IA" placeholder={t('Buscar modelo…')} value={query} onChange={e => setQuery(e.target.value)} />}
          <label>{t('Modelo')}<select aria-label="Modelo de IA" disabled={busy || !catalog?.models.length} value={model} onChange={e => setModel(e.target.value)}>
            {!currentModel && <option value={model}>{model || t('Elegir modelo…')}</option>}
            {catalog?.models.filter(m => m.id === model || `${m.name} ${m.id}`.toLowerCase().includes(query.toLowerCase())).map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
          </select></label>
        </>}
        {catalog?.error && <p role="alert">{catalog.error}</p>}
        <div className="desktop-details-actions"><button type="button" disabled={busy} onClick={() => void run({ type: 'models-load', id, key })}>{t('Actualizar lista')}</button><button type="submit" disabled={busy || !connection?.available || !model.trim() || (!connection.freeForm && !currentModel)}>{t('Aplicar')}</button></div>
      </form> : <>
        <p>{usage ? `${usage.tokens.toLocaleString()} ${usage.window ? `${t('de')} ${usage.window.toLocaleString()} tokens${pct !== null ? ` · ${pct}%` : ''}` : t('tokens usados · límite desconocido')}` : t('Aún no hay una medición de este chat.')}</p>
        {pct !== null && <progress aria-label="Uso del contexto" value={pct} max={100} />}
        {confirmNew ? <div className="desktop-new-chat-confirm"><p>{t('¿Iniciar un nuevo chat? El bot dejará de usar el contexto actual. Los mensajes seguirán visibles.')}</p><div className="desktop-details-actions"><button type="button" disabled={busy} onClick={() => setConfirmNew(false)}>{t('Cancelar')}</button><button type="button" disabled={busy} onClick={() => void run({ type: 'new-chat', id, thread: chat?.thread ?? '' }).then(ok => { if (ok) { setConfirmNew(false); setPanel(null); } })}>{t('Iniciar nuevo chat')}</button></div></div> : <div className="desktop-details-actions">
          <button type="button" disabled={busy || !chat?.canCompact || chat.working} onClick={() => void run({ type: 'compact', id, thread: chat?.thread ?? '' })}><Shrink size={14} />{t('Compactar ahora')}</button>
          <button type="button" disabled={busy || !chat || chat.thread === 'new'} onClick={() => setConfirmNew(true)}>{t('Nuevo chat')}</button>
        </div>}
      </>}
    </section>}
  </div>;
}
