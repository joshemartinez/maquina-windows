import React, { useState } from "react";
import { ArrowLeftRight, ChevronRight, Columns2, FileDiff, Globe, Maximize2, MessageSquareCode, Minimize2, MousePointerClick, Pencil, Rows2, StickyNote, Terminal, X } from "lucide-react";
import { TabContextMenu, TabMenuItem } from "../layout/workspaceIcons";
import { CliAgentIcon } from "../ui/CliToolIcon";
import type { CliToolDefinition } from "../../lib/cliTools";
import { supportsIdeChat } from "../../lib/agentChatCatalog";
import { t } from "../../lib/i18n";

export type SplitDirection = "horizontal" | "vertical";
export type NewPaneKind = "terminal" | "browser" | "notes";

/** Whether the agents list of the pane menu is unfolded; it remembers the last choice (unfolded at first) */
const AGENTS_OPEN_KEY = "maquina_pane_menu_agents_v1";
const readAgentsOpen = () => { try { return localStorage.getItem(AGENTS_OPEN_KEY) !== "0"; } catch { return true; } };

const iconClass = "w-3.5 h-3.5 text-neutral-500";

function Section({ label, children, trailing }: { label: string; children?: React.ReactNode; trailing?: React.ReactNode }) {
  return <>
    <div className="flex items-center gap-2 px-2 pt-2 pb-1 text-[10px] font-medium uppercase tracking-[0.08em] text-neutral-500 select-none">
      <span className="flex-1">{label}</span>{trailing}
    </div>
    {children}
  </>;
}

const Separator = () => <div role="separator" className="my-1 mx-1 h-px bg-neutral-800" />;

/** One kind of new pane: the row opens it to the right, the two small buttons pick right or below */
function NewPaneRow({ icon, label, disabled, onOpen }: { icon: React.ReactNode; label: string; disabled: boolean; onOpen: (direction: SplitDirection) => void }) {
  return <div className={`group flex items-center h-7 rounded-md ${disabled ? "opacity-40" : "hover:bg-neutral-900"}`}>
    <button type="button" role="menuitem" disabled={disabled} onClick={() => onOpen("horizontal")}
      className={`flex-1 min-w-0 h-full flex items-center gap-2 px-2 text-left ${disabled ? "cursor-not-allowed text-neutral-500" : "cursor-pointer text-neutral-200"}`}>
      {icon}<span className="flex-1 truncate">{label}</span>
    </button>
    <div className="flex items-center gap-0.5 pr-1">
      <button type="button" role="menuitem" disabled={disabled} title={t("{name} a la derecha", { name: label })} aria-label={t("{name} a la derecha", { name: label })} onClick={() => onOpen("horizontal")}
        className="w-6 h-6 grid place-items-center rounded text-neutral-500 hover:text-neutral-100 hover:bg-neutral-800 disabled:pointer-events-none"><Columns2 size={13} /></button>
      <button type="button" role="menuitem" disabled={disabled} title={t("{name} abajo", { name: label })} aria-label={t("{name} abajo", { name: label })} onClick={() => onOpen("vertical")}
        className="w-6 h-6 grid place-items-center rounded text-neutral-500 hover:text-neutral-100 hover:bg-neutral-800 disabled:pointer-events-none"><Rows2 size={13} /></button>
    </div>
  </div>;
}

/** An agent: the row opens it in Modo IDE when it has one (else in the terminal); the chips pick the mode */
function AgentRow({ tool, name, disabled, onOpen }: { tool: CliToolDefinition; name: string; disabled: boolean; onOpen: (mode: "ide" | "terminal") => void }) {
  const ide = supportsIdeChat(tool.id) || supportsIdeChat(tool.command);
  const chip = "h-5 px-1.5 rounded text-[10px] font-medium border border-neutral-800 text-neutral-400 hover:text-neutral-100 hover:border-neutral-600 hover:bg-neutral-800 disabled:pointer-events-none";
  return <div className={`flex items-center h-7 rounded-md ${disabled ? "opacity-40" : "hover:bg-neutral-900"}`}>
    <button type="button" role="menuitem" disabled={disabled} onClick={() => onOpen(ide ? "ide" : "terminal")}
      title={t(ide ? "Abrir {name} en modo IDE a la derecha" : "Abrir {name} en la terminal a la derecha", { name })}
      className={`flex-1 min-w-0 h-full flex items-center gap-2 px-2 text-left ${disabled ? "cursor-not-allowed text-neutral-500" : "cursor-pointer text-neutral-200"}`}>
      <CliAgentIcon id={tool.id} icon={tool.icon} className="w-3.5 h-3.5 shrink-0" /><span className="flex-1 truncate">{name}</span>
    </button>
    <div className="flex items-center gap-1 pr-1">
      {ide && <button type="button" role="menuitem" disabled={disabled} className={chip} title={t("Abrir {name} en modo IDE a la derecha", { name })} onClick={() => onOpen("ide")}>{t("IDE")}</button>}
      <button type="button" role="menuitem" disabled={disabled} className={chip} title={t("Abrir {name} en la terminal a la derecha", { name })} onClick={() => onOpen("terminal")}>{t("Terminal")}</button>
    </div>
  </div>;
}

export interface PaneContextMenuProps {
  x: number;
  y: number;
  onClose: () => void;
  /** What the clicked pane holds */
  kind: "terminal" | "browser" | "notes" | "agent-chat";
  title: string;
  icon: React.ReactNode;
  /** No more panes fit in this tab */
  full: boolean;
  zoomed: boolean;
  others: { id: string; label: string }[];
  agents: CliToolDefinition[];
  agentName: (tool: CliToolDefinition) => string;
  /** A terminal pane running an agent that also has Modo IDE */
  canOpenIde: boolean;
  sendRightClicks: boolean;
  onNewPane: (kind: NewPaneKind, direction: SplitDirection) => void;
  onAgent: (tool: CliToolDefinition, mode: "ide" | "terminal") => void;
  onOpenIde: () => void;
  onContinueInTerminal: () => void;
  onReviewChanges: () => void;
  onRename: () => void;
  onZoom: () => void;
  onSwap: (otherId: string) => void;
  onToggleRightClicks: () => void;
  onClosePane: () => void;
}

/** The right-click menu of a terminal-view pane (shell, IDE chat, browser or notepad), in groups: new panes, agents, this pane */
export function PaneContextMenu(props: PaneContextMenuProps) {
  const { kind, full, others, agents } = props;
  const [agentsOpen, setAgentsOpen] = useState(readAgentsOpen);
  const [swapOpen, setSwapOpen] = useState(false);
  const toggleAgents = () => {
    const next = !agentsOpen;
    setAgentsOpen(next);
    try { localStorage.setItem(AGENTS_OPEN_KEY, next ? "1" : "0"); } catch { /* the choice still holds while the menu is open */ }
  };
  const run = (fn: () => void) => () => { fn(); props.onClose(); };
  return <TabContextMenu x={props.x} y={props.y} onClose={props.onClose}>
    <div className="w-[17rem]">
      <div className="flex items-center gap-2 px-2 h-7 text-neutral-400 select-none">
        {props.icon}<span className="flex-1 truncate font-medium text-neutral-300">{props.title}</span>
      </div>
      <Separator />

      <Section label={t("Nuevo panel")}>
        <NewPaneRow icon={<Terminal className={iconClass} />} label={t("Terminal")} disabled={full} onOpen={(d) => { props.onNewPane("terminal", d); props.onClose(); }} />
        <NewPaneRow icon={<Globe className={iconClass} />} label={t("Navegador")} disabled={full} onOpen={(d) => { props.onNewPane("browser", d); props.onClose(); }} />
        <NewPaneRow icon={<StickyNote className={iconClass} />} label={t("Bloc de notas")} disabled={full} onOpen={(d) => { props.onNewPane("notes", d); props.onClose(); }} />
      </Section>

      {agents.length > 0 && <>
        <Separator />
        <Section label={t("Agentes")} trailing={
          <button type="button" aria-expanded={agentsOpen} aria-label={t(agentsOpen ? "Ocultar agentes" : "Mostrar agentes")} onClick={toggleAgents}
            className="flex items-center gap-1 normal-case tracking-normal text-[10px] text-neutral-500 hover:text-neutral-200 cursor-pointer">
            <span>{agents.length}</span><ChevronRight size={12} className={`transition-transform duration-150 ${agentsOpen ? "rotate-90" : ""}`} />
          </button>
        }>
          {agentsOpen && agents.map((tool) => {
            const name = props.agentName(tool);
            return <AgentRow key={tool.id} tool={tool} name={name} disabled={full} onOpen={(mode) => { props.onAgent(tool, mode); props.onClose(); }} />;
          })}
        </Section>
      </>}

      <Separator />
      <Section label={t("Este panel")}>
        {kind === "agent-chat" && <TabMenuItem icon={<Terminal className={iconClass} />} label={t("Continuar en terminal")} onClick={run(props.onContinueInTerminal)} />}
        {props.canOpenIde && <TabMenuItem icon={<MessageSquareCode className={iconClass} />} label={t("Abrir en modo IDE")} onClick={run(props.onOpenIde)} />}
        {kind === "terminal" && <TabMenuItem icon={<FileDiff className={iconClass} />} label={t("Ver cambios del agente")} onClick={run(props.onReviewChanges)} />}
        <TabMenuItem icon={<Pencil className={iconClass} />} label={t("Renombrar")} onClick={run(props.onRename)} />
        <TabMenuItem icon={props.zoomed ? <Minimize2 className={iconClass} /> : <Maximize2 className={iconClass} />} label={t("Zoom")} checked={props.zoomed} onClick={run(props.onZoom)} />
        {others.length === 1 && <TabMenuItem icon={<ArrowLeftRight className={iconClass} />} label={`${t("Intercambiar con")} ${others[0].label}`} onClick={run(() => props.onSwap(others[0].id))} />}
        {others.length > 1 && <>
          <button type="button" role="menuitem" aria-expanded={swapOpen} onClick={() => setSwapOpen((open) => !open)}
            className="w-full flex items-center gap-2 h-7 px-2 rounded-md text-left cursor-pointer text-neutral-200 hover:bg-neutral-900">
            <ArrowLeftRight className={iconClass} /><span className="flex-1">{t("Intercambiar con")}</span>
            <ChevronRight size={12} className={`text-neutral-500 transition-transform duration-150 ${swapOpen ? "rotate-90" : ""}`} />
          </button>
          {swapOpen && <div className="ml-3 pl-1 border-l border-neutral-800">
            {others.map((other) => <TabMenuItem key={other.id} icon={<span className="w-3.5 h-3.5" />} label={other.label} onClick={run(() => props.onSwap(other.id))} />)}
          </div>}
        </>}
        {kind === "terminal" && <TabMenuItem icon={<MousePointerClick className={iconClass} />} label={t("Enviar clics derechos al panel")} checked={props.sendRightClicks} onClick={run(props.onToggleRightClicks)} />}
      </Section>

      <Separator />
      <TabMenuItem danger icon={<X className="w-3.5 h-3.5" />} label={t("Cerrar panel")} onClick={run(props.onClosePane)} />
    </div>
  </TabContextMenu>;
}
