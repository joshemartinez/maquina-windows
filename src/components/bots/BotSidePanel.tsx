import { askConfirm, UNSAVED } from "../ui/ask";
import React, { useRef, useState } from "react";
import { Globe, FolderOpen, Settings2, Mic, Plus, X, Maximize2, Minimize2, PanelRightClose } from "lucide-react";
import { useBotSidePanelStore, EMPTY_BOT_PANEL } from "../../store/useBotSidePanelStore";
import { BOT_PANES, type BotPane } from "../../lib/botSidePanel";
import type { TeamAgent } from "../../lib/team";
import { AgentEditor } from "../team/AgentEditor";
import { DockPopupMenu } from "../dock/Dock";
import { BotBrowserPane } from "./BotBrowserPane";
import { BotFilesPane, discardBotFileDraft } from "./BotFilesPane";
import { BotVoicePane } from "./BotVoicePane";

export const PANE_LABEL: Record<BotPane, string> = { browser: "Navegador", files: "Archivos", settings: "Ajustes del agente", voice: "Voz" };
const ICONS = { browser: Globe, files: FolderOpen, settings: Settings2, voice: Mic };
const iconButton = "flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-neutral-400 hover:bg-neutral-800 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--tint)] cursor-pointer";

export function BotSidePanel({ agent, thread, onRoutines, onOverlayChange }: { agent: TeamAgent; thread: string; onRoutines: () => void; onOverlayChange?: (overlay: boolean) => void }) {
  const state = useBotSidePanelStore((s) => s.byBot[agent.id] ?? EMPTY_BOT_PANEL);
  const update = useBotSidePanelStore((s) => s.update);
  const openPane = useBotSidePanelStore((s) => s.openPane);
  const closePane = useBotSidePanelStore((s) => s.closePane);
  const close = async (pane: BotPane) => {
    if (pane === "files") {
      const dirty = document.getElementById(`bot-pane-${agent.id}-files`)?.querySelector("[data-unsaved-file]");
      if (dirty && !(await askConfirm(UNSAVED()))) return;
      discardBotFileDraft(agent.id);
    }
    closePane(agent.id, pane);
  };
  const [menu, setMenu] = useState<DOMRect | null>(null);
  const [overlay, setOverlay] = useState(false);
  const panel = useRef<HTMLElement>(null);
  React.useLayoutEffect(() => {
    const parent = panel.current?.parentElement;
    if (!parent) return;
    const check = () => { const value = state.open && parent.clientWidth < state.width + 320; setOverlay(value); onOverlayChange?.(value); };
    const observer = new ResizeObserver(check); observer.observe(parent); check();
    return () => { observer.disconnect(); onOverlayChange?.(false); };
  }, [state.width, state.open, onOverlayChange]);
  const launcher = useRef<HTMLElement>(null);
  React.useEffect(() => { if (state.open && !state.panes.length) { const t = requestAnimationFrame(() => launcher.current?.querySelector<HTMLButtonElement>("button")?.focus()); return () => cancelAnimationFrame(t); } }, [state.open, state.panes.length]);
  const resizeCleanup = useRef<(() => void) | null>(null);
  React.useEffect(() => () => resizeCleanup.current?.(), []);
  const startResize = (e: React.PointerEvent) => {
    e.preventDefault();
    const x = e.clientX, width = state.width;
    const move = (event: PointerEvent) => update(agent.id, (s) => ({ ...s, width: Math.max(300, Math.min(window.innerWidth - 280, width + x - event.clientX)) }));
    const done = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", done); window.removeEventListener("pointercancel", done); document.body.style.cursor = ""; };
    resizeCleanup.current?.(); resizeCleanup.current = done;
    document.body.style.cursor = "col-resize";
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", done); window.addEventListener("pointercancel", done);
  };
  return <aside ref={panel} id={`bot-side-panel-${agent.id}`} aria-label="Panel lateral" hidden={!state.open}
    className={`bot-settings-panel relative shrink-0 flex-col border-l border-neutral-800 bg-neutral-950 ${state.open ? "flex" : "hidden"}`}
    style={{ width: state.maximized || overlay ? "100%" : `min(${state.width}px, 92vw)`, maxWidth: "100%", ...(overlay ? { position: "absolute", inset: 0, zIndex: 40 } as const : {}) }}>
    {!state.maximized && !overlay && <div role="separator" aria-orientation="vertical" aria-label="Cambiar ancho del panel lateral" aria-valuemin={300} aria-valuemax={1000} aria-valuenow={state.width} tabIndex={0} onPointerDown={startResize}
      onKeyDown={(e) => { if (e.key === "ArrowLeft" || e.key === "ArrowRight") { e.preventDefault(); update(agent.id, (s) => ({ ...s, width: s.width + (e.key === "ArrowLeft" ? 24 : -24) })); } }}
      className="absolute inset-y-0 -left-1 z-50 w-2 cursor-col-resize focus:bg-[var(--tint-soft)]" />}
    <header className="flex h-11 shrink-0 items-center gap-1 border-b border-neutral-800 px-2">
      <div role="tablist" aria-label="Paneles abiertos" className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
        {state.panes.length ? state.panes.map((pane) => { const Icon = ICONS[pane]; return <div key={pane} className={`flex shrink-0 items-center rounded-lg ${state.selected === pane ? "bg-neutral-800" : ""}`}>
          <button type="button" role="tab" aria-selected={state.selected === pane} aria-controls={`bot-pane-${agent.id}-${pane}`} onClick={() => openPane(agent.id, pane)} className="flex h-8 items-center gap-1.5 px-2 text-[11.5px] text-white cursor-pointer"><Icon className="h-3.5 w-3.5" />{PANE_LABEL[pane]}</button>
          <button type="button" aria-label={`Cerrar ${PANE_LABEL[pane]}`} onClick={() => close(pane)} className={`${iconButton} !w-5 mr-1`}><X className="h-3 w-3" /></button>
        </div>; }) : <span className="px-2 text-[13px] font-medium text-white">Panel lateral</span>}
      </div>
      {state.panes.length < BOT_PANES.length && <button type="button" onClick={(e) => setMenu(e.currentTarget.getBoundingClientRect())} aria-label="Añadir panel" aria-haspopup="menu" className={iconButton}><Plus className="h-4 w-4" /></button>}
      {state.panes.length > 0 && <button type="button" aria-label={state.maximized ? "Restaurar panel lateral" : "Maximizar panel lateral"} onClick={() => update(agent.id, (s) => ({ ...s, maximized: !s.maximized }))} className={iconButton}>{state.maximized ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}</button>}
      <button type="button" aria-label="Cerrar panel lateral" onClick={() => update(agent.id, (s) => ({ ...s, open: false, maximized: false }))} className={iconButton}><PanelRightClose className="h-4 w-4" /></button>
    </header>
    {!state.panes.length && <nav ref={launcher} aria-label="Abrir un panel" className="grid gap-3 p-5">{BOT_PANES.map((pane) => { const Icon = ICONS[pane]; return <button key={pane} type="button" onClick={() => openPane(agent.id, pane)} className="btn-soft flex h-11 items-center gap-3 rounded-xl px-4 text-left text-[13px] font-medium cursor-pointer"><Icon className="h-4 w-4" />Abrir {PANE_LABEL[pane]}</button>; })}</nav>}
    {state.panes.map((pane) => {
      const active = state.open && state.selected === pane;
      return <div key={pane} role="tabpanel" id={`bot-pane-${agent.id}-${pane}`} aria-label={PANE_LABEL[pane]} hidden={!active} className={`min-h-0 flex-1 flex-col ${active ? "flex" : "hidden"}`}>
        {pane === "settings" ? <AgentEditor agent={agent} onDone={() => closePane(agent.id, "settings")} onRoutines={onRoutines} />
          : pane === "browser" ? <BotBrowserPane agent={agent} active={active} />
          : pane === "files" ? <BotFilesPane agent={agent} thread={thread} active={active} />
          : <BotVoicePane agent={agent} thread={thread} active={active} onEnd={() => closePane(agent.id, "voice")} />}
      </div>;
    })}
    {menu && <DockPopupMenu anchor={menu} label="Añadir panel" onClose={() => setMenu(null)} rows={BOT_PANES.filter((p) => !state.panes.includes(p)).map((p) => ({ label: `Abrir ${PANE_LABEL[p]}`, onClick: () => openPane(agent.id, p) }))} />}
  </aside>;
}
