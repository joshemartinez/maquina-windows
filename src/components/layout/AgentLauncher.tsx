import React, { useEffect, useRef, useState } from "react";
import { Check, GitFork, MessageSquareCode, Play, SquareTerminal, Terminal, Users, Workflow } from "lucide-react";
import { AnchoredPopover } from "../ui/kit";
import { psQuote, launchTerminals } from "../../lib/launchAgents";
import { launchTerminalAgent } from "../../lib/terminalLaunch";
import { supportsIdeChat } from "../../lib/agentChatCatalog";
import { workspaceKind } from "../../lib/workspaceKinds";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { useViewStore } from "../../store/useViewStore";
import { useUiStore } from "../../store/useUiStore";
import { useTeamStore } from "../../store/useTeamStore";
import { CliAgentIcon, CliMonoIcon, CliToolIcon, hasCliMonoMark } from "../ui/CliToolIcon";

export interface AgentDef {
  id: string;
  label: string;
  /** Builds the command that starts the agent already holding a task, for agents that take the prompt as an argument */
  withTask?: (command: string, task: string) => string;
  /** What gets typed into the shell when the terminal starts. Empty = just a shell. */
  command: string;
  /** SVG URL; built-in agents use their shared brand icon. */
  logo?: string;
}

export const AGENTS: AgentDef[] = [
  { id: "shell", label: "Terminal", command: "" },

  { id: "claude", label: "Claude Code", command: "claude", logo: "/integrations/clis/claude.svg", withTask: (c, t) => `${c} ${psQuote(t)}` },
  { id: "codex", label: "Codex", command: "codex", logo: "/integrations/clis/codex.svg", withTask: (c, t) => `${c} ${psQuote(t)}` },
  { id: "antigravity", label: "Antigravity", command: "agy", logo: "/integrations/clis/antigravity.svg" },
  { id: "opencode", label: "OpenCode", command: "opencode", logo: "/integrations/clis/opencode.svg" },
  { id: "mistral", label: "Mistral Vibe", command: "vibe", logo: "/integrations/clis/mistral.svg" },
  { id: "grok", label: "Grok", command: "grok", logo: "/integrations/clis/grok.svg" },
  { id: "pi", label: "Pi", command: "pi", logo: "/integrations/clis/pi.svg" },
];

/** Name used for the new widgets: "Claude Code" opens "Claude #1", not "Claude Code #1". */
export const SHORT_LABEL: Record<string, string> = { claude: "Claude", shell: "Terminal" };

const COUNTS = [1, 2, 3, 4] as const;

/** How many cells each choice draws in its preview, laid out as columns × rows. */
const LAYOUTS: Record<number, [number, number]> = { 1: [1, 1], 2: [2, 1], 3: [3, 1], 4: [2, 2] };

const STORAGE_KEY = "maquina_agent_launcher_v1";

interface Remembered {
  agent: string;
  count: number;
  commands: Record<string, string>;
  isolate: boolean;
}

function loadRemembered(): Remembered {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
    if (raw && typeof raw === "object") {
      return {
        agent: AGENTS.some((a) => a.id === raw.agent) ? raw.agent : "claude",
        count: [1, 2, 3, 4].includes(raw.count) ? raw.count : 1,
        commands: raw.commands && typeof raw.commands === "object" ? raw.commands : {},
        isolate: raw.isolate === true,
      };
    }
  } catch {
    // storage unavailable or corrupted: start from the defaults
  }
  return { agent: "claude", count: 1, commands: {}, isolate: false };
}

/** `mono`: the single-colour mark that follows the text colour (the usage rings), not the brand colours.
 * `terminal`: an agent to open in the terminal, Clawd for Claude Code. */
export const Logo: React.FC<{ agent: AgentDef; className?: string; mono?: boolean; terminal?: boolean }> = ({ agent, className = "", mono, terminal }) =>
  agent.logo && mono && hasCliMonoMark(agent.id) ? (
    <CliMonoIcon id={agent.id} className={className} />
  ) : agent.logo && terminal ? (
    <CliAgentIcon id={agent.id} icon={agent.logo} className={className} />
  ) : agent.logo ? (
    <CliToolIcon id={agent.id} icon={agent.logo} className={className} />
  ) : (
    <SquareTerminal aria-hidden className={`shrink-0 ${className}`} strokeWidth={1.7} />
  );

/** A tiny picture of how the chosen number of terminals will sit next to each other. */
const LayoutGlyph: React.FC<{ count: number }> = ({ count }) => {
  const [cols, rows] = LAYOUTS[count];
  return (
    <span
      aria-hidden
      className="grid h-3.5 w-5 gap-px"
      style={{ gridTemplateColumns: `repeat(${cols}, 1fr)`, gridTemplateRows: `repeat(${rows}, 1fr)` }}
    >
      {Array.from({ length: count }, (_, i) => (
        <span key={i} className="rounded-[1.5px] bg-current opacity-80" />
      ))}
    </span>
  );
};

interface Props {
  anchor: DOMRect | null;
  onClose: () => void;
}

/** Right click on the terminal button of the dock: open 1-4 terminals, optionally each starting an agent CLI. */
export const AgentLauncher: React.FC<Props> = ({ anchor, onClose }) => {
  const [remembered] = useState(loadRemembered);
  const [agentId, setAgentId] = useState(remembered.agent);
  const [count, setCount] = useState(remembered.count);
  const [commands, setCommands] = useState(remembered.commands);
  const [isolate, setIsolate] = useState(remembered.isolate);
  const [askingMode, setAskingMode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const agent = AGENTS.find((a) => a.id === agentId) ?? AGENTS[0];
  const command = commands[agent.id] ?? agent.command;
  const edited = command !== agent.command;
  const isShell = agent.id === "shell";

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ agent: agentId, count, commands, isolate }));
    } catch {
      // not worth failing over
    }
  }, [agentId, count, commands, isolate]);

  const launchInMode = async (mode: "terminal" | "ide") => {
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      if (mode === "ide") {
        const wsState = useWorkspaceStore.getState();
        const active = wsState.getActiveWorkspace();
        const terminalWs =
          wsState.workspaces.find((w) => workspaceKind(w) === "terminal" && w.rootPath === active.rootPath) ||
          wsState.workspaces.find((w) => workspaceKind(w) === "terminal");
        let targetWsId = terminalWs?.id;
        if (!targetWsId) {
          wsState.createWorkspace(active.name || "Terminal", active.rootPath, "terminal", { empty: true, kind: "terminal" });
          targetWsId = useWorkspaceStore.getState().activeWorkspaceId;
        } else {
          wsState.setActiveWorkspace(targetWsId);
        }
        useViewStore.getState().setView("terminal");
        for (let i = 0; i < count; i++) {
          await launchTerminalAgent({
            workspaceId: targetWsId,
            agentId: agent.id,
            command: command.trim(),
            cwd: active.rootPath,
            name: SHORT_LABEL[agent.id] ?? agent.label,
            mode: "ide",
            worktree: isolate,
          });
        }
        onClose();
        return;
      }
      await launchTerminals({
        title: SHORT_LABEL[agent.id] ?? agent.label,
        slug: isShell ? "terminal" : agent.id,
        command: command.trim(),
        count,
        isolate,
      });
      onClose();
    } catch (e) {
      setError(String(e).replace(/^Error:\s*/, ""));
    } finally {
      setBusy(false);
    }
  };

  const launch = async () => {
    if (busy) return;
    if (!isShell && supportsIdeChat(agent.id)) {
      setAskingMode(true);
      return;
    }
    await launchInMode("terminal");
  };

  const label = isShell
    ? count === 1
      ? "Abrir 1 terminal"
      : `Abrir ${count} terminales`
    : count === 1
    ? `Lanzar ${agent.label}`
    : `Lanzar ${count} × ${agent.label}`;

  return (
    <AnchoredPopover
      anchor={anchor}
      label="Lanzar agentes"
      onClose={onClose}
      placement="above"
      width={320}
      onSubmit={(e) => {
        e.preventDefault();
        void launch();
      }}
    >
      <div className="flex items-baseline justify-between">
        <p className="text-sm font-medium text-white">Nueva terminal</p>
        <p className="text-[11px] text-neutral-500">hasta 4 a la vez</p>
      </div>

      <div className="-mx-1 flex flex-col" role="radiogroup" aria-label="Agente">
        {AGENTS.map((a) => {
          const selected = a.id === agentId;
          const shown = commands[a.id] ?? a.command;
          return (
            <button
              key={a.id}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => {
                setAgentId(a.id);
                setAskingMode(false);
                inputRef.current?.focus();
              }}
              className={`group flex h-9 items-center gap-3 rounded-lg px-2 text-left text-xs transition-colors cursor-pointer ${
                selected ? "bg-neutral-800 text-white" : "text-neutral-400 hover:bg-neutral-900 hover:text-white"
              }`}
            >
              <Logo agent={a} className="h-[18px] w-[18px]" terminal />
              <span className="flex-1 truncate">{a.label}</span>
              <span className="truncate font-mono text-[11px] text-neutral-600 group-hover:text-neutral-500">
                {shown ? shown.split(/\s+/)[0] : "shell"}
              </span>
              <Check className={`h-3.5 w-3.5 shrink-0 ${selected ? "opacity-100" : "opacity-0"}`} />
            </button>
          );
        })}
      </div>

      <div className="flex items-center justify-between gap-3">
        <p className="text-[11px] text-neutral-500">Instancias</p>
        <div className="inline-flex rounded-lg border border-neutral-800 bg-neutral-950 p-0.5" role="radiogroup" aria-label="Instancias">
          {COUNTS.map((value) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={count === value}
              aria-label={`${value} ${value === 1 ? "terminal" : "terminales"}`}
              onClick={() => setCount(value)}
              className={`flex h-7 w-[52px] items-center justify-center gap-1.5 rounded-md text-xs transition-colors cursor-pointer ${
                count === value ? "bg-neutral-700 text-white" : "text-neutral-500 hover:text-white"
              }`}
            >
              <LayoutGlyph count={value} />
              <span className="tabular-nums">{value}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="space-y-1.5">
        <div className="relative">
          <span aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 font-mono text-xs text-neutral-600">
            $
          </span>
          <input
            ref={inputRef}
            value={command}
            onChange={(e) => setCommands((c) => ({ ...c, [agent.id]: e.target.value }))}
            placeholder={isShell ? "sin comando: solo la terminal" : agent.command}
            spellCheck={false}
            aria-label="Comando de inicio"
            className="h-9 w-full rounded-lg border border-neutral-800 bg-neutral-950 pl-6 pr-20 font-mono text-xs text-white placeholder:text-neutral-600 focus:border-neutral-500 focus:outline-none"
          />
          {edited && (
            <button
              type="button"
              onClick={() => setCommands((c) => ({ ...c, [agent.id]: agent.command }))}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-[11px] text-neutral-500 hover:text-white cursor-pointer"
            >
              Restablecer
            </button>
          )}
        </div>
        <p className="text-[11px] text-neutral-600">Admite alias y banderas, p. ej. «claude --model sonnet»</p>
      </div>

      <button
        type="button"
        role="switch"
        aria-checked={isolate}
        onClick={() => setIsolate((v) => !v)}
        title="Cada terminal trabaja en su propia rama y carpeta (git worktree), así los agentes no se pisan"
        className="flex w-full items-center gap-2.5 rounded-lg border border-neutral-800 px-2.5 py-2 text-left cursor-pointer hover:bg-neutral-900"
      >
        <GitFork className="h-3.5 w-3.5 shrink-0 text-neutral-400" />
        <span className="flex-1">
          <span className="block text-xs text-neutral-200">Aislar en worktrees</span>
          <span className="block text-[11px] text-neutral-500">Una rama y carpeta por terminal</span>
        </span>
        <span aria-hidden data-on={isolate} className="ios-switch ios-switch--sm"><span className="ios-switch-knob" /></span>
      </button>

      {error && <p className="text-[11px] leading-relaxed text-red-400 break-words">{error}</p>}

      <button
        type="button"
        onClick={() => {
          onClose();
          useUiStore.getState().setPanel("director", true);
        }}
        className="flex w-full items-center gap-2 text-left text-[11px] text-neutral-500 hover:text-white cursor-pointer"
      >
        <Workflow className="h-3 w-3 shrink-0" />
        Tengo un objetivo grande: que un director lo reparta entre agentes
      </button>

      <button
        type="button"
        onClick={() => {
          onClose();
          useTeamStore.getState().setOpen(true);
        }}
        className="flex w-full items-center gap-2 text-left text-[11px] text-neutral-500 hover:text-white cursor-pointer"
      >
        <Users className="h-3 w-3 shrink-0" />
        Equipo persistente: agentes con memoria que colaboran entre sí
      </button>

      {askingMode && !isShell ? (
        <div className="space-y-2 rounded-lg border border-neutral-800 bg-neutral-950 p-2.5">
          <p className="text-[11px] font-medium text-neutral-300">
            ¿Cómo abrir {agent.label}?
          </p>
          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              disabled={busy}
              onClick={() => void launchInMode("ide")}
              className="flex h-9 items-center justify-center gap-1.5 rounded-lg bg-white text-xs font-medium text-black hover:bg-neutral-200 cursor-pointer disabled:opacity-60"
            >
              <MessageSquareCode className="h-3.5 w-3.5" />
              Modo IDE
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void launchInMode("terminal")}
              className="flex h-9 items-center justify-center gap-1.5 rounded-lg border border-neutral-700 bg-neutral-900 text-xs font-medium text-white hover:bg-neutral-800 cursor-pointer disabled:opacity-60"
            >
              <Terminal className="h-3.5 w-3.5" />
              Terminal
            </button>
          </div>
        </div>
      ) : (
        <button
          type="submit"
          disabled={busy}
          className="flex h-9 w-full items-center justify-center gap-2 rounded-lg bg-white text-xs font-medium text-black hover:bg-neutral-200 cursor-pointer disabled:opacity-60"
        >
          {isShell ? <Play className="h-3.5 w-3.5" /> : <Logo agent={agent} className="h-3.5 w-3.5" terminal />}
          {busy ? "Creando worktrees…" : label}
        </button>
      )}
    </AnchoredPopover>
  );
};
