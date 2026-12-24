import React, { useRef, useState } from "react";
import { ArrowUp, Bot, Check, ChevronDown, Code2, FileCode2, Folder, GitBranch, Globe, Hash, LayoutGrid, Maximize2, MessageSquare, Minus, MoreHorizontal, PanelLeft, Plus, Search, Settings2, Terminal, X } from "lucide-react";
import type { Theme, ThemeMode } from "../../themes/types";
import { ensureTextContrast, resolveThemeAppearance } from "../../themes/applyTheme";
import { useSettingsStore } from "../../store/useSettingsStore";
import { t } from "../../lib/i18n";
import brain from "../../assets/avatar-thumbs/brain.svg";
import cloud from "../../assets/avatar-thumbs/cloud.svg";
import cat from "../../assets/avatar-thumbs/cat.svg";

const VIEWS = [{ id: "terminal", label: "Terminal", icon: Terminal }, { id: "spaces", label: "Espacios", icon: LayoutGrid }, { id: "bots", label: "Bots", icon: Bot }] as const;
type PreviewView = typeof VIEWS[number]["id"];
const BOTS = [{ name: "Atlas", role: "Desarrollo", image: brain }, { name: "Nube", role: "Investigación", image: cloud }, { name: "Milo", role: "Diseño", image: cat }];

const Frame: React.FC<{ title: string; icon?: React.ReactNode; children: React.ReactNode; className?: string }> = ({ title, icon, children, className = "" }) => (
  <div className={`theme-preview-window ${className}`}>
    <div className="theme-preview-window-bar"><span>{icon ?? <Terminal size={12} />}{title}</span><span aria-hidden="true"><Minus size={11} /><Maximize2 size={10} /><X size={11} /></span></div>
    {children}
  </div>
);

const TerminalContent: React.FC<{ compact?: boolean }> = ({ compact = false }) => (
  <div className="theme-preview-terminal">
    <div><span className="tp-green">PS</span> <span className="tp-cyan">D:\maquina</span> <span className="tp-magenta">main</span></div>
    <div><span className="tp-muted">❯</span> <span className="tp-blue">git</span> status</div>
    <div className="tp-gap">On branch <span className="tp-magenta">main</span></div>
    <div>Changes to be committed:</div>
    <div className="tp-green">  new file:   src/tema.ts</div>
    <div className="tp-yellow">  modified:   src/App.tsx</div>
    {!compact && <>
      <div className="tp-gap"><span className="tp-muted">❯</span> <span className="tp-blue">npm</span> run dev</div>
      <div><span className="tp-green">VITE</span> <span className="tp-muted">ready in 248 ms</span></div>
      <div>  Local: <span className="tp-cyan tp-selection">http://localhost:1420/</span></div>
      <div className="tp-gap"><span className="tp-red">error</span> <span className="tp-muted">·</span> <span className="tp-yellow">aviso</span> <span className="tp-muted">·</span> <span className="tp-green">listo</span></div>
      <div className="theme-preview-ansi" aria-label={t("Colores ANSI")}>{Array.from({ length: 16 }, (_, i) => <span key={i} style={{ background: `var(--tp-ansi-${i})` }} />)}</div>
    </>}
    <div className="tp-gap"><span className="tp-green">❯</span> <span className="tp-cursor">a</span></div>
  </div>
);

const TerminalScene = () => (
  <div className="theme-preview-terminal-scene">
    <aside className="theme-preview-sidebar">
      <div className="theme-preview-sidebar-heading"><span>Espacios</span><Plus size={12} /></div>
      <div className="theme-preview-nav-row is-selected"><Folder size={13} /><span>Maquina</span><ChevronDown size={11} /></div>
      <div className="theme-preview-nav-row"><Folder size={13} /><span>Mi sitio web</span></div>
      <div className="theme-preview-sidebar-heading tp-gap"><span>Terminales</span><Plus size={12} /></div>
      <div className="theme-preview-nav-row is-active"><Terminal size={13} /><span>PowerShell</span><span className="theme-preview-dot" /></div>
      <div className="theme-preview-nav-row"><Code2 size={13} /><span>Servidor</span></div>
      <div className="theme-preview-sidebar-heading tp-gap">Archivos</div>
      <div className="theme-preview-nav-row"><ChevronDown size={10} /><Folder size={12} /><span>src</span></div>
      <div className="theme-preview-nav-row is-indented"><FileCode2 size={12} /><span>App.tsx</span></div>
      <div className="theme-preview-nav-row is-indented"><FileCode2 size={12} /><span>tema.ts</span></div>
    </aside>
    <div className="theme-preview-terminal-main">
      <div className="theme-preview-tabs"><span className="is-active"><Terminal size={12} />PowerShell<X size={10} /></span><span><Code2 size={12} />Servidor</span><Plus size={12} /></div>
      <Frame title="PowerShell · Maquina"><TerminalContent /></Frame>
      <div className="theme-preview-status"><span><GitBranch size={11} />main</span><span>UTF-8</span><span>PowerShell</span></div>
    </div>
  </div>
);

const SpacesScene = () => (
  <div className="theme-preview-spaces-scene">
    <div className="theme-preview-spaces-toolbar"><span className="is-active"><Folder size={12} />Maquina</span><span>Mi sitio web</span><Plus size={12} /><span className="theme-preview-spacer" /><span>100%</span><LayoutGrid size={13} /></div>
    <div className="theme-preview-canvas">
      <Frame title="PowerShell" className="theme-preview-canvas-terminal"><TerminalContent compact /></Frame>
      <Frame title="Vista del proyecto" icon={<Globe size={12} />} className="theme-preview-canvas-browser">
        <div className="theme-preview-address"><Globe size={10} />localhost:1420</div>
        <div className="theme-preview-project"><span className="theme-preview-project-mark"><LayoutGrid size={20} /></span><strong>Mi próximo proyecto</strong><p>Un espacio para tus ideas.</p><span className="theme-preview-primary">Abrir proyecto <ArrowUp size={11} /></span><div className="theme-preview-project-cards"><span /><span /><span /></div></div>
      </Frame>
      <Frame title="Atlas" icon={<Bot size={12} />} className="theme-preview-canvas-bot">
        <div className="theme-preview-mini-bot"><img src={brain} alt="Atlas" /><div><strong>Todo listo para continuar</strong><p>Organicé las tareas de tu espacio.</p></div><span className="theme-preview-soft"><Check size={11} />Listo</span></div>
      </Frame>
    </div>
    <div className="theme-preview-status"><span><LayoutGrid size={11} />3 ventanas</span><span className="theme-preview-spacer" /><span>Espacio de trabajo</span></div>
  </div>
);

const BotsScene = () => (
  <div className="theme-preview-bots-scene">
    <aside className="theme-preview-sidebar theme-preview-bots-sidebar">
      <div className="theme-preview-sidebar-heading"><span>Bots</span><Plus size={12} /></div>
      <div className="theme-preview-search"><Search size={11} />Buscar bot</div>
      <div className="theme-preview-sidebar-heading">Tu equipo</div>
      {BOTS.map((bot, i) => <div key={bot.name} className={`theme-preview-bot-row ${i === 0 ? "is-active" : ""}`}><img src={bot.image} alt="" /><div><strong>{bot.name}</strong><span>{bot.role}</span></div>{i === 0 && <span className="theme-preview-dot" />}</div>)}
      <div className="theme-preview-sidebar-heading tp-gap">Canales</div>
      <div className="theme-preview-nav-row"><Hash size={12} /><span>general</span></div>
      <div className="theme-preview-nav-row"><Hash size={12} /><span>proyecto</span></div>
    </aside>
    <div className="theme-preview-chat">
      <div className="theme-preview-chat-header"><img src={brain} alt="Atlas" /><div><strong>Atlas</strong><span>Desarrollo · Disponible</span></div><MoreHorizontal size={16} /></div>
      <div className="theme-preview-thread"><MessageSquare size={11} />Nuevo hilo<ChevronDown size={10} /></div>
      <div className="theme-preview-messages">
        <div className="theme-preview-user-message">¿Cómo va el proyecto?</div>
        <div className="theme-preview-bot-message"><img src={brain} alt="" /><div><strong>Atlas <small>Ahora</small></strong><p>La estructura está lista. Preparé los componentes y revisé los cambios.</p><div className="theme-preview-code"><span className="tp-magenta">const</span> proyecto = <span className="tp-green">"Maquina"</span>;<br /><span className="tp-blue">iniciar</span>(proyecto);</div><span className="theme-preview-soft"><Check size={11} />Cambios revisados</span></div></div>
      </div>
      <div className="theme-preview-composer"><span>Escribe a Atlas…</span><div><Plus size={13} /><span>Modelo <ChevronDown size={10} /></span><span className="theme-preview-primary"><ArrowUp size={14} /></span></div></div>
    </div>
  </div>
);

/** Isolated, read-only examples. No real terminals, conversations or workspace mutations are mounted. */
export const ThemePreview: React.FC<{ theme: Theme; mode: ThemeMode | "soft" }> = ({ theme, mode }) => {
  const [view, setView] = useState<PreviewView>("terminal");
  const tabs = useRef<HTMLDivElement>(null);
  const fontFamily = useSettingsStore(s => s.terminalFontFamily);
  const v = resolveThemeAppearance(theme, mode)!;
  const c = v.colors!, term = v.terminal!;
  const variables = {
    "--tp-background": c.background, "--tp-foreground": c.foreground,
    "--tp-card": c.card, "--tp-card-foreground": c.cardForeground,
    "--tp-secondary": c.secondary, "--tp-secondary-foreground": c.secondaryForeground,
    "--tp-muted": c.mutedForeground, "--tp-border": c.border,
    "--tp-primary": c.primary, "--tp-primary-ink": c.primaryForeground,
    "--tp-sidebar": c.sidebar, "--tp-sidebar-foreground": c.sidebarForeground,
    "--tp-sidebar-accent": c.sidebarAccent, "--tp-sidebar-accent-ink": c.sidebarAccentForeground,
    "--tp-sidebar-border": c.sidebarBorder,
    "--tp-tint": c.sidebarPrimary || c.primary, "--tp-tint-ink": c.sidebarPrimaryForeground || c.primaryForeground,
    "--tp-tint-soft": `color-mix(in srgb, ${c.sidebarPrimary || c.primary} ${mode === "dark" ? 20 : 14}%, transparent)`,
    "--tp-terminal-bg": term.background, "--tp-terminal-fg": term.foreground,
    "--tp-cursor": term.cursor, "--tp-cursor-ink": term.cursorAccent, "--tp-selection": term.selection,
    "--tp-terminal-font": fontFamily,
    ...Object.fromEntries(term.ansi!.map((color, i) => [`--tp-ansi-${i}`, color])),
    ...Object.fromEntries(term.ansi!.map((color, i) => [`--tp-ink-${i}`, ensureTextContrast(color, term.background!, mode === "dark" ? 1 : 4.5)])),
    colorScheme: mode === "dark" ? "dark" : "light",
  } as React.CSSProperties;

  return <div className="theme-preview">
    <div className="theme-preview-heading"><span>Vista previa de Maquina</span><span>{mode === "dark" ? "Variante oscura" : mode === "soft" ? "Modo suave · variante clara" : "Variante clara"}</span></div>
    <div ref={tabs} className="theme-preview-view-switch" role="tablist" aria-label={t("Vista previa de Maquina")} onKeyDown={e => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
      e.preventDefault();
      const index = VIEWS.findIndex(item => item.id === view);
      const next = e.key === "Home" ? 0 : e.key === "End" ? VIEWS.length - 1 : (index + (e.key === "ArrowRight" ? 1 : -1) + VIEWS.length) % VIEWS.length;
      setView(VIEWS[next].id);
      tabs.current?.querySelectorAll<HTMLButtonElement>("button")[next].focus();
    }}>{VIEWS.map(item => <button id={`theme-preview-tab-${item.id}`} key={item.id} type="button" role="tab" aria-controls="theme-preview-scene" aria-selected={view === item.id} tabIndex={view === item.id ? 0 : -1} onClick={() => setView(item.id)}><item.icon size={14} />{item.label}</button>)}</div>
    <div id="theme-preview-scene" className="theme-preview-scene" style={variables} role="tabpanel" aria-labelledby={`theme-preview-tab-${view}`} tabIndex={0}>
      <div className="theme-preview-appbar"><span className="theme-preview-brand">M</span><strong>Maquina</strong><div className="theme-preview-app-nav">{VIEWS.map(item => <span key={item.id} className={view === item.id ? "is-active" : ""}><item.icon size={11} />{item.label}</span>)}</div><span className="theme-preview-spacer" /><Settings2 size={12} /><PanelLeft size={12} /></div>
      {view === "terminal" ? <TerminalScene /> : view === "spaces" ? <SpacesScene /> : <BotsScene />}
    </div>
    <div className="theme-preview-palette-strip" aria-label={t("Colores principales")}>
      {[{ label: "Fondo", color: c.background }, { label: "Tarjetas", color: c.card }, { label: "Paneles", color: c.secondary }, { label: "Texto", color: c.foreground }, { label: "Acento", color: c.primary }, { label: "Acento lateral", color: c.sidebarPrimary }].map(item => <span key={item.label}><i style={{ background: item.color }} />{item.label}</span>)}
    </div>
  </div>;
};

