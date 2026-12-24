import React, { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ArrowUpRight, Bot, Check, ChevronRight, Download, ExternalLink, Layers3, Loader2, PackageCheck, Plug, Search, ShieldCheck, Sparkles, Store, Trash2, Workflow } from "lucide-react";
import { Modal, Button, TextInput } from "../ui/kit";
import { useMarketplaceStore, type MarketplaceTab } from "../../store/useMarketplaceStore";
import { useTeamStore } from "../../store/useTeamStore";
import { useViewStore } from "../../store/useViewStore";
import { filterMarketplace, groupByCategory, MARKETPLACE_CATEGORIES, pluginFields, type MarketplaceEntry, type InstallReceipt } from "../../lib/marketplace";
import { TEAM_CLIS, CLI_LABEL } from "../../lib/team";
import { isTauriEnvironment, openExternalUrl } from "../../lib/tauriBridge";
import { t, useLanguage } from "../../lib/i18n";
import { toast } from "../../lib/toast";
import { BotAvatar } from "../mascot/BotAvatar";
import { OBA_STATE_LABEL } from "../../lib/mascot/obaBots";
import type { MascotSource } from "../../store/useMascotStore";
import "./marketplace.css";

const CART_HERO_AVATAR: MascotSource = { kind: "oba", id: "cart", color: "#33ab52", eyeColor: "#151515" };
/** The hero bot goes through the engine's own states, one after another */
const HERO_STATES = ["idle", "working", "waiting", "done"] as const;
const HERO_STATUS = { idle: undefined, working: "working", waiting: "waiting", done: "done" } as const;

const TABS: { id: MarketplaceTab; label: string; icon: React.ElementType }[] = [
  { id: "discover", label: "Descubrir", icon: Store }, { id: "agent", label: "Bots", icon: Bot },
  { id: "skill", label: "Habilidades", icon: Sparkles }, { id: "plugin", label: "Integraciones", icon: Plug },
  { id: "installed", label: "Instalados", icon: PackageCheck },
];
const kindName = (entry: MarketplaceEntry) => entry.kind === "agent" ? "Bot" : entry.kind === "skill" ? "Habilidad" : "Integración";
const showError = (error: unknown) => String(error).replace(/^Error:\s*/, "");
function visit(url: string) { if (/^https:\/\//.test(url)) void openExternalUrl(url).catch(e => toast(showError(e), "error")); }
function openBot(id: string) { useMarketplaceStore.getState().close(); useViewStore.getState().setView("bots"); useTeamStore.getState().select(id); }

function EntryIcon({ entry, large = false }: { entry: MarketplaceEntry; large?: boolean }) {
  const [failed, setFailed] = useState(false);
  if (entry.kind === "agent") return <span className={`market-icon market-icon-agent ${large ? "market-icon-large" : ""}`} data-market-avatar={entry.avatar?.kind === "oba" ? entry.avatar.id : undefined}><BotAvatar source={entry.avatar} size={large ? 64 : 40} label={entry.name} /></span>;
  const Icon = entry.kind === "skill" ? (entry.skillCount > 1 ? Layers3 : Sparkles) : Plug;
  return <span className={`market-icon market-icon-${entry.kind} ${large ? "market-icon-large" : ""}`}>
    {entry.kind === "plugin" && entry.iconUrl && !failed ? <img src={entry.iconUrl} alt="" onError={() => setFailed(true)} loading="lazy" /> : <Icon aria-hidden="true" size={large ? 28 : 20} strokeWidth={1.5} />}
  </span>;
}
/** Compact card: icon, name and one useful line. The meta line says what is specific to the entry, not who publishes it. */
function EntryCard({ entry, installed, onClick, showCategory = false }: { entry: MarketplaceEntry; installed: boolean; onClick: () => void; showCategory?: boolean }) {
  const meta = entry.kind === "agent" ? t("{count} habilidades", { count: entry.skills.length })
    : entry.kind === "skill" && entry.skillCount > 1 ? t("{count} habilidades", { count: entry.skillCount })
    : showCategory || entry.kind === "skill" ? t(MARKETPLACE_CATEGORIES[entry.category] || entry.category) : "";
  return <button type="button" className="market-card" onClick={onClick} data-market-entry={entry.id}>
    <EntryIcon entry={entry} />
    <span className="market-card-body">
      <span className="market-card-title"><span>{entry.name}</span>{installed ? <span className="market-installed-label" title={t("Instalado")}><Check size={12} aria-label={t("Instalado")} /></span> : <ArrowUpRight size={13} aria-hidden="true" />}</span>
      <span className="market-card-description">{entry.kind === "plugin" ? entry.tagline : entry.description}</span>
      {meta && <span className="market-card-bottom">{meta}</span>}
    </span>
  </button>;
}
function CardGrid({ entries, installedIds, showCategory }: { entries: MarketplaceEntry[]; installedIds: Set<string>; showCategory?: boolean }) {
  return <div className="market-grid">{entries.map(e => <EntryCard key={e.id} entry={e} showCategory={showCategory} installed={installedIds.has(e.id)} onClick={() => useMarketplaceStore.setState({ selected: e.id })} />)}</div>;
}
const KIND_SECTIONS = [["agent", "Bots"], ["plugin", "Integraciones"], ["skill", "Habilidades"]] as const;
const DISCOVER_SIZE = 8;

function InstalledRow({ entry, receipt }: { entry: MarketplaceEntry; receipt: InstallReceipt }) {
  const agent = useTeamStore(s => s.agents.find(a => a.id === receipt.agentId));
  const busy = useMarketplaceStore(s => s.busy);
  const [confirm, setConfirm] = useState(false);
  return <div className="market-installed-row">
    <EntryIcon entry={entry} />
    <button type="button" className="market-installed-info" onClick={() => useMarketplaceStore.setState({ selected: entry.id, targetAgent: receipt.agentId })}>
      <strong>{entry.name}</strong><span>{agent?.name || receipt.agentId} · {receipt.version}{entry.kind === "plugin" ? ` · ${t(receipt.connection === "verified" ? "Conexión verificada" : "Pendiente de comprobar")}` : ""}</span>
    </button>
    {confirm ? <div className="market-remove-confirm"><span>{entry.kind === "agent" ? "Se quitará el bot y sus extensiones." : "Se quitará de este bot."}</span><Button size="sm" variant="danger" disabled={!!busy} onClick={() => void useMarketplaceStore.getState().uninstall(entry, receipt.agentId).then(() => setConfirm(false)).catch(e => toast(showError(e), "error"))}>Quitar</Button><Button size="sm" variant="ghost" onClick={() => setConfirm(false)}>Cancelar</Button></div>
      : <><Button size="sm" variant="ghost" onClick={() => openBot(receipt.agentId)}>Abrir bot <ChevronRight size={13} /></Button><button type="button" className="market-icon-button" disabled={!!busy} aria-label={t("Quitar {name}", { name: entry.name })} onClick={() => setConfirm(true)}><Trash2 size={15} /></button></>}
  </div>;
}

function EntryDetail({ entry }: { entry: MarketplaceEntry }) {
  const catalog = useMarketplaceStore(s => s.catalog)!;
  const receipts = useMarketplaceStore(s => s.receipts);
  const agents = useTeamStore(s => s.agents);
  const target = useMarketplaceStore(s => s.targetAgent);
  const busy = useMarketplaceStore(s => s.busy);
  const [agentId, setAgentId] = useState(() => target || agents.find(a => entry.kind !== "plugin" || a.connection === "cli")?.id || "");
  const [name, setName] = useState(entry.name);
  const [cli, setCli] = useState(agents.find(a => a.connection === "cli")?.cli || "claude");
  const [credentials, setCredentials] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [preview, setPreview] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const candidates = agents.filter(a => entry.kind !== "plugin" || a.connection === "cli");
  const installed = receipts.find(r => r.entryId === entry.id && (entry.kind === "agent" || r.agentId === agentId));
  const allInstalled = receipts.filter(r => r.entryId === entry.id);
  const native = isTauriEnvironment();
  const unsupported = entry.kind === "plugin" && entry.platforms?.includes("macos") && !/Mac/i.test(navigator.platform);
  const fields = entry.kind === "plugin" ? pluginFields(entry) : [];
  const canInstall = native && !unsupported && (entry.kind === "agent" ? name.trim().length > 0 : !!agentId) && fields.every(f => !!credentials[f.key]?.trim());
  const install = async () => {
    setError(""); setSuccess("");
    try {
      const result = await useMarketplaceStore.getState().install(entry, { agentId, cli, name, credentials });
      setCredentials({});
      setSuccess(entry.kind === "agent" ? t("Bot añadido con sus habilidades y rutinas") : entry.kind === "plugin" ? t("Integración configurada. Comprueba la conexión para iniciar sesión.") : t("Habilidad instalada en el bot"));
      if (entry.kind === "agent") setAgentId(result.agentId);
    } catch (e) { setError(showError(e)); }
  };
  return <div className="market-detail">
    <button type="button" className="market-back" onClick={() => useMarketplaceStore.setState({ selected: null })}><ArrowLeft size={15} /> Volver al catálogo</button>
    <div className="market-detail-layout">
      <div className="market-detail-main">
        <div className="market-detail-heading"><EntryIcon entry={entry} large /><div><div className="market-eyebrow">{kindName(entry)} · {t(MARKETPLACE_CATEGORIES[entry.category] || entry.category)}</div><h1>{entry.name}</h1><p>{entry.kind === "plugin" ? entry.tagline : entry.publisher}</p></div></div>
        <p className="market-detail-description">{entry.description}</p>
        {entry.kind === "agent" && <>
          <section><h2>Habilidades incluidas</h2><div className="market-dependencies">{entry.skills.map(slug => {
            const skill = catalog.entries.find(e => e.id === `skill:${slug}`);
            return <button type="button" key={slug} onClick={() => useMarketplaceStore.setState({ selected: `skill:${slug}` })}><Sparkles size={14} />{skill?.name || slug}<ChevronRight size={12} /></button>;
          })}</div></section>
          {entry.routines.length > 0 && <section><h2>Rutinas incluidas</h2><p className="market-muted">Se programan con la hora local de tu equipo.</p><div className="market-routines">{entry.routines.map((r, i) => <div key={i}><Workflow size={16} /><div><strong>{r.name}</strong><span>{r.schedule.time || ""} · {t(r.active ? "Activa al instalar" : "En pausa al instalar")}</span></div></div>)}</div></section>}
          <section><button type="button" className="market-preview-toggle" onClick={() => setPreview(!preview)} aria-expanded={preview}>Ver instrucciones completas <ChevronRight size={14} className={preview ? "market-rotated" : ""} /></button>{preview && <pre className="market-preview" translate="no">{entry.instructions}</pre>}</section>
        </>}
        {entry.kind === "skill" && <section><h2>{entry.skillCount > 1 ? t("Paquete de {count} habilidades", { count: entry.skillCount }) : "Instrucciones de la habilidad"}</h2><p className="market-muted">Incluye sus instrucciones y recursos de referencia.</p><pre className="market-preview" translate="no">{entry.preview}</pre></section>}
        {entry.kind === "plugin" && <>
          {entry.apps.map(app => <section key={app.id}><h2>Conexión</h2>{app.description !== entry.description && <p>{app.description}</p>}{app.server.auth?.map(auth => <div className="market-auth-guide" key={auth.id}>
            {auth.kind === "link" && <p>Inicia sesión en tu navegador al comprobar la conexión. El proveedor gestiona los permisos de tu cuenta.</p>}
            {auth.steps && <ol>{auth.steps.map((step, i) => <li key={i}>{step}</li>)}</ol>}
            {auth.note && <p>{auth.note}</p>}
            {auth.docsUrl && <button type="button" className="market-text-link" onClick={() => visit(auth.docsUrl!)}>Instrucciones del proveedor <ExternalLink size={12} /></button>}
          </div>)}<code className="market-endpoint" translate="no">{app.server.url || `${app.server.command} ${(app.server.args || []).join(" ")}`}</code></section>)}
          {entry.prompts.length > 0 && <section><h2>Qué puedes pedirle</h2><div className="market-prompts">{entry.prompts.map(prompt => <button type="button" key={prompt.id} title={t("Copiar ejemplo")} onClick={() => void navigator.clipboard.writeText(prompt.text).then(() => toast(t("Ejemplo copiado"))).catch(e => setError(showError(e)))}>{prompt.text}<ArrowUpRight size={13} /></button>)}</div></section>}
        </>}
        {entry.kind === "plugin" && <section className="market-source"><h2>Ayuda del servicio</h2>{entry.setupNote && <p>{entry.setupNote}</p>}{entry.sourceUrl && <button type="button" className="market-text-link" onClick={() => visit(entry.sourceUrl!)}>Documentación del servicio <ExternalLink size={12} /></button>}<div className="market-legal-links">{[["Sitio web", entry.websiteUrl], ["Privacidad", entry.privacyPolicyUrl], ["Términos", entry.termsUrl]].map(([label, url]) => url && <button key={label} type="button" onClick={() => visit(url)}>{label}<ExternalLink size={11} /></button>)}</div></section>}
      </div>
      <aside className="market-install-panel">
        <div className="market-install-label"><Download size={16} /><h2>{installed ? "En tu espacio de trabajo" : entry.kind === "agent" ? "Añadir a tu equipo" : "Añadir a un bot"}</h2></div>
        {entry.kind === "agent" ? <>
          {!installed && <><label className="market-field">Nombre del bot<TextInput value={name} maxLength={60} onChange={e => setName(e.target.value)} aria-label={t("Nombre del bot")} /></label><label className="market-field">Motor del bot<select value={cli} onChange={e => setCli(e.target.value)} aria-label={t("Motor del bot")}>{TEAM_CLIS.filter(c => c !== "acp").map(c => <option key={c} value={c}>{CLI_LABEL[c]}</option>)}</select></label><p className="market-muted">Usa la sesión local de la CLI seleccionada. Puedes cambiar el modelo en los ajustes del bot.</p></>}
          <div className="market-permission"><ShieldCheck size={16} /><span>El bot pide permiso para las acciones sensibles.</span></div>
          <p className="market-muted">{entry.avatarReason}</p>
        </> : <label className="market-field">Bot de destino<select value={agentId} onChange={e => { setAgentId(e.target.value); setCredentials({}); setError(""); setSuccess(""); }} aria-label={t("Bot de destino")}><option value="" disabled>Selecciona un bot</option>{candidates.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>}
        {entry.kind !== "agent" && candidates.length === 0 && <div className="market-inline-note"><p>{entry.kind === "plugin" ? "Necesitas un bot CLI para instalar esta integración." : "Añade un bot para instalar esta habilidad."}</p><Button size="sm" onClick={() => useMarketplaceStore.setState({ selected: null, tab: "agent" })}>Explorar bots <ChevronRight size={13} /></Button></div>}
        {entry.kind === "plugin" && !installed && fields.map((field, index) => <label className="market-field" key={field.key}>{field.label}<TextInput type={field.url ? "url" : field.plain ? "text" : "password"} value={credentials[field.key] || ""} placeholder={field.placeholder} autoComplete="off" spellCheck={false} onChange={e => setCredentials({ ...credentials, [field.key]: e.target.value })} aria-label={field.label} />{field.hint && <span className="market-muted">{field.hint}</span>}{field.docsUrl && fields.findIndex(f => f.docsUrl === field.docsUrl) === index && <button type="button" className="market-text-link" onClick={() => visit(field.docsUrl!)}>Obtener credenciales <ExternalLink size={11} /></button>}</label>)}
        {unsupported && <p className="market-inline-note">Esta integración requiere macOS.</p>}
        {!native && <p className="market-inline-note">La instalación está disponible en la aplicación de escritorio.</p>}
        {installed ? <>
          <div className="market-installed-state"><Check size={16} /><span>{entry.kind === "plugin" ? t(installed.connection === "verified" ? "Conexión verificada" : "Configurada en el bot") : t("Instalado")}</span></div>
          {entry.kind === "plugin" && <><Button variant="primary" disabled={!!busy} className="market-action" onClick={() => { setError(""); void useMarketplaceStore.getState().probe(entry, agentId).then(n => setSuccess(t("Conexión verificada: {count} herramientas", { count: n }))).catch(e => setError(showError(e))); }}>{busy === entry.id ? <Loader2 size={14} className="animate-spin" /> : <Plug size={14} />}Conectar y comprobar</Button><p className="market-muted">La primera conexión puede descargar el puente MCP y abrir tu navegador. Requiere Node.js.</p></>}
          {entry.kind === "skill" && installed.version !== entry.version && <Button disabled={!!busy} onClick={() => void install()}>Actualizar habilidad</Button>}
          <Button className="market-action" disabled={!!busy} onClick={() => openBot(installed.agentId)}>Abrir bot <ArrowUpRight size={14} /></Button>
          {confirmRemove ? <div className="market-inline-note"><p>{entry.kind === "agent" ? "Se quitará el bot y sus extensiones." : "Se quitará de este bot."}</p><div className="market-confirm-actions"><Button variant="danger" size="sm" disabled={!!busy} onClick={() => { setError(""); void useMarketplaceStore.getState().uninstall(entry, installed.agentId).then(() => { setConfirmRemove(false); setSuccess(t("Elemento desinstalado")); }).catch(e => setError(showError(e))); }}>Quitar</Button><Button size="sm" variant="ghost" onClick={() => setConfirmRemove(false)}>Cancelar</Button></div></div> : <Button variant="ghost" size="sm" disabled={!!busy} onClick={() => setConfirmRemove(true)}><Trash2 size={13} />Desinstalar</Button>}
        </> : <Button variant="primary" className="market-action" disabled={!!busy || !canInstall} onClick={() => void install()}>{busy === entry.id ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}{entry.kind === "agent" ? "Añadir bot" : "Instalar"}</Button>}
        {busy === entry.id && <p className="market-muted" role="status">{entry.kind === "plugin" ? "Preparando la integración. Completa el inicio de sesión si se abre el navegador." : "Instalando archivos y dependencias…"}</p>}
        {error && <p className="market-error" role="alert">{error}</p>}
        {success && <p className="market-success" role="status">{success}</p>}
        <dl className="market-facts"><div><dt>Versión</dt><dd>{entry.version}</dd></div><div><dt>Publicador</dt><dd>{entry.publisher}</dd></div>{entry.kind === "skill" && <div><dt>Verificación</dt><dd>SHA-256</dd></div>}</dl>
        {allInstalled.length > 0 && entry.kind !== "agent" && <p className="market-muted">{t("Instalado en {count} bots", { count: allInstalled.length })}</p>}
      </aside>
    </div>
  </div>;
}

export const Marketplace: React.FC = () => {
  const open = useMarketplaceStore(s => s.open);
  return open ? <MarketplaceContent /> : null;
};
function MarketplaceContent() {
  useLanguage(s => s.lang);
  const { catalog, tab, selected, receipts, loading, error } = useMarketplaceStore();
  const [query, setQuery] = useState(""); const [category, setCategory] = useState("all");
  const [heroIndex, setHeroIndex] = useState(0);
  const container = useRef<HTMLDivElement>(null);
  const priorFocus = useRef(document.activeElement as HTMLElement | null);

  useEffect(() => {
    if (tab !== "discover") return;
    const interval = setInterval(() => {
      setHeroIndex((i) => (i + 1) % HERO_STATES.length);
    }, 4800);
    return () => clearInterval(interval);
  }, [tab]);
  useEffect(() => {
    const dialog = container.current?.closest('[role="dialog"]');
    const trapFocus = (event: Event) => {
      const e = event as KeyboardEvent;
      if (e.key !== "Tab") return;
      const nodes = Array.from(dialog?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex="0"]') || []).filter(el => el.getClientRects().length > 0);
      const first = nodes[0]; const last = nodes[nodes.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); }
    };
    dialog?.addEventListener("keydown", trapFocus);
    return () => { dialog?.removeEventListener("keydown", trapFocus); priorFocus.current?.focus(); };
  }, []);
  useEffect(() => { container.current?.scrollTo(0, 0); container.current?.querySelector<HTMLElement>(selected ? '.market-back' : 'input[type="search"]')?.focus(); }, [selected, tab, !!catalog]);
  const entry = catalog?.entries.find(e => e.id === selected);
  const kind = tab === "agent" || tab === "skill" || tab === "plugin" ? tab : undefined;
  const installedIds = useMemo(() => new Set(receipts.map(r => r.entryId)), [receipts]);
  // Entries of this tab that match the query, before the category filter: they give the chip counts.
  const scoped = useMemo(() => {
    const all = filterMarketplace(catalog?.entries || [], query, kind);
    return tab === "installed" ? all.filter(e => installedIds.has(e.id)) : all;
  }, [catalog, query, kind, tab, installedIds]);
  const visibleRows = useMemo(() => category === "all" ? scoped : scoped.filter(e => e.category === category), [scoped, category]);
  const chips = useMemo(() => groupByCategory(scoped).map(g => ({ id: g.id, count: g.items.length })), [scoped]);
  const changeTab = (next: MarketplaceTab) => { useMarketplaceStore.setState({ tab: next, selected: null }); setCategory("all"); setQuery(""); };
  const browsing = !query && category === "all";
  return <Modal title={<><Store size={17} />Marketplace</>} width="market-modal" zIndex={1250} onClose={() => useMarketplaceStore.getState().close()}>
    <div className="marketplace">
      <nav className="market-nav" aria-label={t("Secciones del marketplace")}>{TABS.map(item => <button type="button" key={item.id} aria-current={tab === item.id ? "page" : undefined} className={tab === item.id ? "is-active" : ""} onClick={() => changeTab(item.id)}><item.icon size={15} />{item.label}{item.id === "installed" && receipts.length > 0 && <span>{receipts.length}</span>}</button>)}</nav>
      <div className="market-scroll" ref={container}>
        {error && <div className="market-load-error" role="alert"><p>{error}</p><Button size="sm" onClick={() => void useMarketplaceStore.getState().load()}>Reintentar</Button></div>}
        {loading && !catalog ? <div className="market-empty" role="status"><Loader2 className="animate-spin" />Cargando catálogo…</div> : entry ? <EntryDetail key={entry.id} entry={entry} /> : <>
          <header className={tab === "discover" ? "market-header" : "market-header is-compact"}><div><div className="market-eyebrow">MAQUINA / MARKETPLACE</div><h1>{tab === "discover" ? "Dale nuevas capacidades a tu equipo" : tab === "agent" ? "Tu próximo compañero de equipo" : tab === "skill" ? "Una habilidad para cada tarea" : tab === "plugin" ? "Tus herramientas, conectadas" : "Lo que ya forma parte de tu equipo"}</h1><p>{tab === "discover" ? "Bots preparados, habilidades e integraciones para trabajar desde tu espacio." : tab === "agent" ? "Cada bot incluye instrucciones, habilidades y rutinas. Tú eliges cómo trabaja." : tab === "skill" ? "Instala instrucciones especializadas en los bots que tú elijas." : tab === "plugin" ? "Conecta tus servicios mediante MCP y usa tus propias cuentas." : "Gestiona las instalaciones de cada bot desde un solo lugar."}</p></div>{tab === "discover" && <div className="market-hero-mark" role="button" tabIndex={0} aria-label={t("Mascota del marketplace: {state}", { state: OBA_STATE_LABEL[HERO_STATES[heroIndex]] })} title={t("{state} (haz clic para cambiar)", { state: OBA_STATE_LABEL[HERO_STATES[heroIndex]] })} onClick={() => setHeroIndex(i => (i + 1) % HERO_STATES.length)} onKeyDown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setHeroIndex(i => (i + 1) % HERO_STATES.length); } }}><BotAvatar source={CART_HERO_AVATAR} size={112} label="Carrito" interactive follow depth={6} status={HERO_STATUS[HERO_STATES[heroIndex]]} /></div>}</header>
          <div className="market-search-row"><label className="market-search"><Search size={16} /><input type="search" placeholder={t("Buscar bots, habilidades e integraciones…")} aria-label={t("Buscar en el marketplace")} value={query} onChange={e => setQuery(e.target.value)} /><kbd>⌕</kbd></label></div>
          <div className="market-chips" role="group" aria-label={t("Filtrar por categoría")}>
            <button type="button" aria-pressed={category === "all"} onClick={() => setCategory("all")}>Todas<span>{scoped.length}</span></button>
            {[...chips, ...(category !== "all" && !chips.some(c => c.id === category) ? [{ id: category, count: 0 }] : [])].map(chip => <button type="button" key={chip.id} aria-pressed={category === chip.id} onClick={() => setCategory(category === chip.id ? "all" : chip.id)}>{t(MARKETPLACE_CATEGORIES[chip.id] || chip.id)}<span>{chip.count}</span></button>)}
          </div>
          {tab === "installed" ? <>
            <div className="market-section-heading"><h2>Instalaciones</h2><span>{receipts.filter(r => visibleRows.some(e => e.id === r.entryId)).length}</span></div>
            <div className="market-installations">{receipts.filter(r => visibleRows.some(e => e.id === r.entryId)).map(r => <InstalledRow key={`${r.agentId}/${r.entryId}`} entry={visibleRows.find(e => e.id === r.entryId)!} receipt={r} />)}</div>
          </> : tab === "discover" ? KIND_SECTIONS.map(([sectionKind, label]) => {
            const all = visibleRows.filter(e => e.kind === sectionKind);
            if (!all.length) return null;
            const items = browsing ? all.slice(0, DISCOVER_SIZE) : all;
            return <section key={sectionKind} className="market-section">
              <div className="market-section-heading"><h2>{browsing ? (sectionKind === "agent" ? "Bots para empezar" : sectionKind === "skill" ? "Habilidades destacadas" : "Conecta tus herramientas") : label}<span>{all.length}</span></h2>{browsing && <button type="button" onClick={() => changeTab(sectionKind)}>Ver todos <ChevronRight size={13} /></button>}</div>
              <CardGrid entries={items} installedIds={installedIds} showCategory={sectionKind === "plugin" || !browsing} />
            </section>;
          }) : browsing ? groupByCategory(visibleRows).map(group => <section key={group.id} className="market-section">
            <div className="market-section-heading"><h2>{t(MARKETPLACE_CATEGORIES[group.id] || group.id)}<span>{group.items.length}</span></h2></div>
            <CardGrid entries={group.items} installedIds={installedIds} />
          </section>) : <section className="market-section">
            <div className="market-section-heading"><h2>{query ? "Resultados" : t(MARKETPLACE_CATEGORIES[category] || category)}<span>{visibleRows.length}</span></h2></div>
            <CardGrid entries={visibleRows} installedIds={installedIds} showCategory={category === "all"} />
          </section>}
          {visibleRows.length === 0 && <div className="market-empty"><Search size={28} /><strong>{tab === "installed" ? "Todavía no hay instalaciones" : "No encontramos resultados"}</strong><p>{tab === "installed" ? "Explora el catálogo y añade nuevas capacidades a tu equipo." : "Prueba con otro nombre o cambia la categoría."}</p><Button size="sm" onClick={() => { changeTab(tab === "installed" ? "discover" : tab); }}>Explorar catálogo</Button></div>}
        </>}
      </div>
    </div>
  </Modal>;
}
