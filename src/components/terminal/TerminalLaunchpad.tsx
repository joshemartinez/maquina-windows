import React, { useLayoutEffect, useRef, useState } from "react";
import { Bot, Compass, FolderPlus, GitBranch, GitFork, Globe, ListChecks, MessageSquareCode, Plus, Server, Settings2, Shield, StickyNote, Terminal } from "lucide-react";
import type { CliToolDefinition } from "../../lib/cliTools";
import type { Workspace } from "../../types/workspace";
import { isCustomWorkspaceIcon } from "../../lib/customWorkspaceIcons";
import { t } from "../../lib/i18n";
import { workspaceIconColor, workspaceIconForeground } from "../../lib/workspaceIconColor";
import { supportsIdeChat } from "../../lib/agentChatCatalog";
import { CliAgentIcon } from "../ui/CliToolIcon";
import { renderWorkspaceIcon } from "../layout/workspaceIcons";
import { useWebServers } from "../widgets/useWebServers";
import "./terminalLaunchpad.css";

type LaunchSpace = Pick<Workspace, "id" | "name" | "icon" | "iconColor">;

export interface TerminalLaunchpadProps {
  workspace?: LaunchSpace;
  root: string;
  defaultShell: string;
  profiles: { shell: string; label: string }[];
  agents: CliToolDefinition[];
  detectingAgents: boolean;
  agentName: (tool: CliToolDefinition) => string;
  asAdmin: boolean;
  onToggleAdmin: () => void;
  worktreePerAgent: boolean;
  onToggleWorktree: () => void;
  shortcuts: { terminal: string; agents: string; tools: string; guide: string };
  onTerminal: (shell?: string) => void;
  onAgent: (tool: CliToolDefinition, mode: "ide" | "terminal") => void;
  onBrowser: (url?: string) => void;
  onNotes: () => void;
  onNewSpace: () => void;
  onNewWorktree: () => void;
  onPickWorktree: () => void;
  onProjectTools: () => void;
  onAgentCenter: () => void;
  onGuide: () => void;
  onManageAgents: () => void;
  /** Agents that do not fit on the page: the "new tab" menu lists them all */
  onMoreAgents: () => void;
}

const Kbd = ({ combo }: { combo: string }) => combo ? <kbd className="tl-kbd">{combo}</kbd> : null;

/** What an empty project offers: every way to start working in it, not only a terminal */
export function TerminalLaunchpad(props: TerminalLaunchpadProps) {
  const { workspace, root, agents } = props;
  const ownPort = /^(localhost|127\.0\.0\.1)$/.test(window.location.hostname) ? window.location.port : "";
  const servers = useWebServers().filter((server) => String(server.port) !== ownPort).slice(0, 3);
  // agents fill at most two rows, so the whole page fits without scrolling
  const agentGrid = useRef<HTMLDivElement>(null);
  const [agentColumns, setAgentColumns] = useState(4);
  useLayoutEffect(() => {
    const grid = agentGrid.current;
    if (!grid) return;
    const measure = () => setAgentColumns(Math.max(1, getComputedStyle(grid).gridTemplateColumns.split(" ").filter(Boolean).length));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(grid);
    return () => observer.disconnect();
  }, [workspace, agents.length]);
  const agentSlots = agentColumns * 2;
  const shownAgents = agents.length > agentSlots ? agents.slice(0, agentSlots - 1) : agents;
  const hiddenAgents = agents.length - shownAgents.length;

  if (!workspace) return <div className="terminal-launchpad is-blank">
    <div className="tl-inner tl-blank">
      <div className="tl-blank-orb"><FolderPlus size={30} strokeWidth={1.4} /></div>
      <h2>{t("Crea un espacio para empezar")}</h2>
      <p>{t("Un espacio agrupa las terminales, agentes, navegadores y notas de un proyecto.")}</p>
      <button type="button" className="tl-primary" onClick={props.onNewSpace}><Plus size={15} />{t("Nuevo espacio")}</button>
    </div>
  </div>;

  const color = workspaceIconColor(workspace.id, workspace.iconColor);
  const defaultLabel = props.profiles.find((profile) => profile.shell === props.defaultShell)?.label ?? props.defaultShell;
  const more: { key: string; icon: React.ReactNode; title: string; body: string; kbd?: string; onClick: () => void }[] = [
    { key: "browser", icon: <Globe size={16} />, title: t("Navegador"), body: t("Navega o prueba tu app junto al código."), onClick: () => props.onBrowser() },
    { key: "notes", icon: <StickyNote size={16} />, title: t("Bloc de notas"), body: t("Notas en markdown y listas de tareas."), onClick: props.onNotes },
    { key: "worktree", icon: <GitFork size={16} />, title: t("Nuevo worktree"), body: t("Una rama en su propia carpeta."), onClick: props.onNewWorktree },
    { key: "pick", icon: <GitBranch size={16} />, title: t("Abrir un worktree"), body: t("Retoma una rama que ya existe."), onClick: props.onPickWorktree },
    { key: "tools", icon: <ListChecks size={16} />, title: t("Tareas y recetas"), body: t("Scripts, recetas y diseños del proyecto."), kbd: props.shortcuts.tools, onClick: props.onProjectTools },
    { key: "center", icon: <Bot size={16} />, title: t("Centro de agentes"), body: t("Todos tus agentes y lo que hacen."), kbd: props.shortcuts.agents, onClick: props.onAgentCenter },
  ];

  return <div className="terminal-launchpad">
    <div className="tl-inner">
      <header className="tl-hero">
        <span className="tl-avatar" style={{ backgroundColor: color ?? undefined, color: color ? workspaceIconForeground(color) : undefined }}>
          {workspace.icon && workspace.icon !== "terminal"
            ? renderWorkspaceIcon(workspace.icon, isCustomWorkspaceIcon(workspace.icon) ? "w-full h-full" : "w-7 h-7", "cover")
            : workspace.name.trim().charAt(0).toLocaleUpperCase() || "T"}
        </span>
        <div className="tl-hero-text">
          <h2>{workspace.name}</h2>
          {root && <code title={root}>{root}</code>}
        </div>
        <button type="button" className="tl-guide" onClick={props.onGuide} title={props.shortcuts.guide ? `${t("¿Qué puedo hacer aquí?")} (${props.shortcuts.guide})` : undefined}><Compass size={13} />{t("¿Qué puedo hacer aquí?")}</button>
      </header>

      <section className="tl-terminal">
        <button type="button" className="tl-terminal-main" onClick={() => props.onTerminal()}>
          <span className="tl-terminal-glyph">{props.asAdmin ? <Shield size={19} /> : <Terminal size={19} />}</span>
          <span className="tl-terminal-text">
            <strong>{t(props.asAdmin ? "Nueva terminal como administrador" : "Nueva terminal")}</strong>
            <span>{defaultLabel}</span>
          </span>
          <Kbd combo={props.shortcuts.terminal} />
        </button>
        <div className="tl-shells" role="group" aria-label={t("Elegir shell")}>
          {props.profiles.map(({ shell, label }) => <button type="button" key={shell} className={`tl-chip${shell === props.defaultShell ? " is-default" : ""}`} onClick={() => props.onTerminal(shell)}>{label}</button>)}
          <span className="tl-shells-spacer" />
          <button type="button" role="switch" aria-checked={props.asAdmin} className={`tl-chip tl-toggle${props.asAdmin ? " is-on" : ""}`}
            title={t("Solicita permisos de administrador (UAC) al abrir la terminal")} onClick={props.onToggleAdmin}>
            <Shield size={12} />{t("Como administrador")}<i aria-hidden="true" />
          </button>
        </div>
      </section>

      <section className="tl-section">
        <div className="tl-section-head">
          <h3>{t("Lanzar agente")}</h3>
          <button type="button" role="switch" aria-checked={props.worktreePerAgent} className={`tl-chip tl-toggle${props.worktreePerAgent ? " is-on" : ""}`}
            title={t("Cada agente trabaja en su propia rama y carpeta, así no se pisan los cambios")} onClick={props.onToggleWorktree}>
            <GitFork size={12} />{t("En su propio worktree")}<i aria-hidden="true" />
          </button>
        </div>
        {agents.length > 0 ? <div className="tl-agents" ref={agentGrid}>
          {shownAgents.map((tool) => {
            const ide = supportsIdeChat(tool.id) || supportsIdeChat(tool.command);
            const name = props.agentName(tool);
            return <div key={tool.id} className="tl-agent">
              <span className="tl-agent-mark">{tool.icon ? <CliAgentIcon id={tool.id} icon={tool.icon} className="w-[19px] h-[19px]" /> : <Terminal size={16} />}</span>
              <span className="tl-agent-name"><strong>{name}</strong><code>{tool.command}</code></span>
              {ide && <button type="button" className="tl-agent-btn" aria-label={`${name} · ${t("Modo IDE")}`} title={`${t("Modo IDE")}: ${t("Chat estructurado: cambia de modelo y de razonamiento en vivo, aprueba permisos dentro del chat y revisa los archivos modificados.")}`} onClick={() => props.onAgent(tool, "ide")}><MessageSquareCode size={14} /></button>}
              <button type="button" className="tl-agent-btn" aria-label={`${name} · ${t("Modo Terminal")}`} title={`${t("Modo Terminal")}: ${t("La terminal interactiva de siempre, con todos los comandos del agente.")}`} onClick={() => props.onAgent(tool, "terminal")}><Terminal size={14} /></button>
            </div>;
          })}
          {hiddenAgents > 0 && <button type="button" className="tl-agent tl-agent-more" onClick={props.onMoreAgents}><Plus size={14} />{t("{n} agentes más", { n: hiddenAgents })}</button>}
        </div> : props.detectingAgents
          ? <div className="tl-agents-empty">{t("Detectando agentes instalados…")}</div>
          : <button type="button" className="tl-agents-empty is-action" onClick={props.onManageAgents}><Settings2 size={15} />{t("Instalar o gestionar agentes…")}</button>}
      </section>

      <section className="tl-section">
        <div className="tl-section-head"><h3>{t("Más formas de empezar")}</h3>
          {servers.length > 0 && <div className="tl-servers">
            <span className="tl-servers-label"><Server size={12} />{t("Servidores locales")}</span>
            {servers.map((server) => {
              const url = `http://localhost:${server.port}`;
              return <button type="button" key={server.port} className="tl-chip" title={url} onClick={() => props.onBrowser(url)}>
                {(server.title || server.name.replace(/\.exe$/i, "")).slice(0, 18)}<code>:{server.port}</code>
              </button>;
            })}
          </div>}
        </div>
        <div className="tl-more">
          {more.map((item) => <button type="button" key={item.key} className="tl-card" title={item.kbd ? `${item.title} (${item.kbd})` : item.title} onClick={item.onClick}>
            <span className="tl-card-icon">{item.icon}</span>
            <span className="tl-card-text"><strong>{item.title}</strong><span>{item.body}</span></span>
          </button>)}
        </div>
      </section>

    </div>
  </div>;
}
