import { ContextChip } from "./ContextChip";
import { CopyButton } from "../ui/CopyButton";
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AlertCircle, Check, Loader2, MessageSquare, Send, ShieldCheck, Smile, Square, Users, Wrench, X } from "lucide-react";
import { ConversationBar } from "./ConversationBar";
import { MiniSelect } from "../ui/kit";
import { CliModelSelect, ModelSelect } from "../ui/ModelSelect";
import { AGENTS, Logo } from "../layout/AgentLauncher";
import { aiCliAgents, type CliAgentInfo2 } from "../../lib/tauriBridge";
import { useSettingsStore } from "../../store/useSettingsStore";
import { useMascotStore } from "../../store/useMascotStore";
import { MascotMenu } from "../mascot/MascotMenu";
import { DirectorMenu } from "./DirectorMenu";
import { CLI_AGENTS, EFFORT_LABEL } from "./directorOptions";
import { useCliEffortLevels } from "../../lib/useCliEffortLevels";
import { effortFor } from "../../lib/cliEfforts";
import { useShortcutLabel } from "../../lib/useShortcutLabel";
import { useOrchestratorStore, type ChatItem } from "../../store/useOrchestratorStore";
import { providerIds, providerLabel, providerCredentials, providerPatch, type ProviderId } from "../../lib/aiProviders";
import { providerName } from "../ui/ProviderIcon";
import { useCliMenu, type Trigger } from "./useCliMenu";
import type { CliCatalogEntry } from "../../lib/tauriBridge";
import { useTeamStore } from "../../store/useTeamStore";
import { useLeadBotId } from "../../store/useActiveBotStore";
import { useViewStore } from "../../store/useViewStore";
import { TeamChat } from "../team/TeamChat";
import { UsageRings } from "../bots/UsageRings";
import { DirectorContextChips, SaveDirectorResponse } from "./WorkspaceContext";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { useWorkspaceDirectorStore } from "../../store/useWorkspaceDirectorStore";
import { DIRECTOR_CONTEXT_SYSTEM, directorContextPrompt } from "../../lib/workspaceDirector";

const WIDTH = 420;
/** What the assistant is called in the interface */
const NAME = "Director";

const SUGGESTIONS = [
  "¿Qué tengo abierto ahora?",
  "Abre una terminal y ejecuta npm run dev",
  "Ordena el pizarrón",
  "Reparte esta tarea entre 3 agentes Claude: …",
];

const ActionCard: React.FC<{ item: Extract<ChatItem, { kind: "action" }> }> = ({ item }) => {
  const answer = useOrchestratorStore((s) => s.answer);
  const tone =
    item.status === "error" ? "border-red-500/40" : item.status === "pending" ? "border-amber-400/50" : "border-neutral-800";
  return (
    <div className={`rounded-lg border ${tone} bg-neutral-900/60 px-2.5 py-2 text-[11px]`}>
      <div className="flex items-start gap-2">
        <span className="mt-0.5 shrink-0 text-neutral-400">
          {item.status === "running" ? (
            <Loader2 className="h-3 w-3 animate-spin" />
          ) : item.status === "done" ? (
            <Check className="h-3 w-3 text-emerald-400" />
          ) : item.status === "error" ? (
            <AlertCircle className="h-3 w-3 text-red-400" />
          ) : item.status === "denied" ? (
            <X className="h-3 w-3" />
          ) : (
            <Wrench className="h-3 w-3 text-amber-300" />
          )}
        </span>
        <span className={`min-w-0 flex-1 select-text break-words ${item.status === "denied" ? "text-neutral-500 line-through" : "text-neutral-200"}`}>
          {item.desc}
        </span>
      </div>
      {item.status === "pending" && (
        <div className="mt-2 flex items-center gap-2 pl-5">
          <button
            type="button"
            onClick={() => answer(item.id, true)}
            className="h-6 rounded-md bg-white px-2.5 text-[11px] font-medium text-black hover:bg-neutral-200 cursor-pointer"
          >
            Permitir
          </button>
          <button
            type="button"
            onClick={() => answer(item.id, true, true)}
            title="Permite esto y todo lo que haga falta hasta que termine este encargo"
            className="h-6 rounded-md border border-neutral-600 px-2.5 text-[11px] text-neutral-100 hover:bg-neutral-800 cursor-pointer"
          >
            Permitir todo este encargo
          </button>
          <button
            type="button"
            onClick={() => answer(item.id, false)}
            className="h-6 rounded-md border border-neutral-700 px-2.5 text-[11px] text-neutral-300 hover:bg-neutral-800 cursor-pointer"
          >
            Rechazar
          </button>
        </div>
      )}
      {item.result && item.status !== "running" && (
        <p className={`mt-1.5 max-h-24 select-text overflow-y-auto whitespace-pre-wrap break-words pl-5 font-mono text-[10.5px] ${item.status === "error" ? "text-red-300" : "text-neutral-500"}`}>
          {item.result}
        </p>
      )}
    </div>
  );
};

/** Chat with an AI that can run the panel: open windows, read and type into terminals, launch agents… */
let cachedCliAgents: CliAgentInfo2[] | null = null;

export const DirectorChat: React.FC = () => {
  const open = useOrchestratorStore((s) => s.open);
  const setOpen = useOrchestratorStore((s) => s.setOpen);
  const items = useOrchestratorStore((s) => s.items);
  const busy = useOrchestratorStore((s) => s.busy);
  const provider = useOrchestratorStore((s) => s.provider);
  const setProvider = useOrchestratorStore((s) => s.setProvider);
  const ask = useOrchestratorStore((s) => s.ask);
  const setAsk = useOrchestratorStore((s) => s.setAsk);
  const send = useOrchestratorStore((s) => s.send);
  const stop = useOrchestratorStore((s) => s.stop);
  const backend = useOrchestratorStore((s) => s.backend);
  const setBackend = useOrchestratorStore((s) => s.setBackend);
  const cliAgent = useOrchestratorStore((s) => s.cliAgent);
  const setCliAgent = useOrchestratorStore((s) => s.setCliAgent);
  const cliModels = useOrchestratorStore((s) => s.cliModels);
  const setCliModel = useOrchestratorStore((s) => s.setCliModel);
  const cliEffort = useOrchestratorStore((s) => s.cliEffort);
  const setCliEffort = useOrchestratorStore((s) => s.setCliEffort);
  // the levels this CLI and model accept, read from the CLI itself
  const effortLevels = useCliEffortLevels(backend === "cli" ? cliAgent : null, cliModels[cliAgent] || "default") ?? [];
  const shownEffort = effortFor(effortLevels, cliEffort[cliAgent] || "default");
  const providers = useSettingsStore((s) => s.providers);
  const updateProviders = useSettingsStore((s) => s.updateProviders);
  const leadId = useLeadBotId();
  const teamDirector = useTeamStore((s) => s.agents.find((a) => a.id === leadId));
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId);
  const pendingContext = useWorkspaceDirectorStore((s) => s.context);
  const teamRequests = useWorkspaceDirectorStore((s) => s.teamRequests);
  const attached = pendingContext?.workspaceId === activeWorkspaceId ? pendingContext : null;
  const teamPending = useTeamStore((s) => s.requests.length);
  const openTeam = useTeamStore((s) => s.setOpen);
  const initTeam = useTeamStore((s) => s.init);
  const onTeam = backend === "team";
  const teamBusy = onTeam && !!teamDirector && teamDirector.status !== "idle";

  useEffect(() => {
    if (onTeam) void initTeam();
  }, [onTeam, initTeam]);

  const [draft, setDraft] = useState("");
  // the little arrow under the chat points at the middle of the button, wherever it ends up
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [tailX, setTailX] = useState<number | null>(null);
  const mascotOn = useMascotStore((s) => s.enabled);
  const toggleMascot = useMascotStore((s) => s.toggle);
  const mascotKeys = useShortcutLabel("toggleMascot");
  const [mascotMenu, setMascotMenu] = useState<DOMRect | null>(null);
  const [directorMenu, setDirectorMenu] = useState<DOMRect | null>(null);
  useLayoutEffect(() => {
    if (!open) return;
    const measure = () => {
      const r = buttonRef.current?.getBoundingClientRect();
      if (r) setTailX(r.left + r.width / 2);
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [open]);
  const [caret, setCaret] = useState(0);
  const [agents, setAgents] = useState<CliAgentInfo2[]>([]);
  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open, pendingContext?.workspaceId]);

  // which agent CLIs are installed (checked each time the panel opens, in case one was just installed)
  useEffect(() => {
    if (!open) return;
    let alive = true;
    if (cachedCliAgents) setAgents(cachedCliAgents);
    void aiCliAgents().then((list) => {
      cachedCliAgents = list;
      if (alive) setAgents(list);
    });
    return () => {
      alive = false;
    };
  }, [open]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [items, busy]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !(e.target instanceof HTMLElement && e.target.closest("[role=listbox]"))) setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, setOpen]);

  const menu = useCliMenu(cliAgent, open && backend === "cli", draft, caret);

  /** Puts `text` in the box and the caret right after `at` */
  const setText = (text: string, at: number) => {
    setDraft(text);
    setCaret(at);
    requestAnimationFrame(() => {
      const t = inputRef.current;
      if (!t) return;
      t.focus();
      t.setSelectionRange(at, at);
    });
  };

  const pick = (entry: CliCatalogEntry) => {
    if (!menu.token) return;
    const insert = `${entry.trigger}${entry.name} `;
    setText(draft.slice(0, menu.token.start) + insert + draft.slice(caret), menu.token.start + insert.length);
  };

  /** The "/", "@" and "$" buttons: start a word with that character so the list opens */
  const startWord = (trigger: Trigger) => {
    const before = draft.slice(0, caret);
    const gap = before && !/\s$/.test(before) ? " " : "";
    setText(before + gap + trigger + draft.slice(caret), before.length + gap.length + 1);
  };

  const submit = (text = draft) => {
    if (!text.trim() || busy) return;
    setDraft("");
    const contextStore = useWorkspaceDirectorStore.getState();
    if (attached && contextStore.context === attached) contextStore.setContext(null);
    void send(text, attached ?? undefined);
  };

  // Same little floating pill as the zoom controls on the right, here on the left
  // two separate little pills side by side: the Director's, and the mascot's to its right
  const pill = (
    <div className="pointer-events-none fixed bottom-4 left-4 z-40 flex items-center gap-2 text-xs text-white">
      <div
        onMouseDown={(e) => e.stopPropagation()}
        data-native-overlay="clip"
        className="hud-glass pointer-events-auto flex items-center gap-0.5 rounded-xl border border-neutral-800 p-1"
      >
        <button
          ref={buttonRef}
          type="button"
          onClick={() => {
            setOpen(false);
            if (leadId) openTeam(true, leadId);
            else useViewStore.getState().setView("bots");
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            setDirectorMenu(e.currentTarget.getBoundingClientRect());
          }}
          aria-pressed={false}
          aria-haspopup="menu"
          title="Director: abre el chat de tus bots. Clic derecho: sus ajustes"
          aria-label={NAME}
          className="flex h-8 min-w-8 px-2 items-center justify-center gap-1 rounded-lg text-neutral-300 hover:bg-neutral-900 hover:text-white cursor-pointer"
        >
          <MessageSquare className="h-3.5 w-3.5" />
          {(busy || teamBusy) && <Loader2 className="h-3 w-3 animate-spin text-neutral-400" />}
          {onTeam && teamPending > 0 && <span className="h-1.5 w-1.5 rounded-full bg-amber-400" aria-label="Un agente te espera" />}
        </button>
      </div>
      <div onMouseDown={(e) => e.stopPropagation()} data-native-overlay="clip" className="hud-glass pointer-events-auto flex items-center rounded-xl border border-neutral-800 p-1">
        <button
          type="button"
          onClick={() => toggleMascot()}
          onContextMenu={(e) => {
            e.preventDefault();
            setMascotMenu(e.currentTarget.getBoundingClientRect());
          }}
          aria-pressed={mascotOn}
          aria-label="Bot del Director"
          title={`Bot: mostrar u ocultar (${mascotKeys}). Clic derecho: sus ajustes`}
          className={`flex h-8 w-8 items-center justify-center rounded-lg cursor-pointer ${mascotOn ? "text-[var(--tint)] bg-[var(--tint-soft)]" : "text-neutral-500 hover:bg-neutral-900 hover:text-white"}`}
        >
          <Smile className="h-3.5 w-3.5" />
        </button>
      </div>
      <UsageRings className="pointer-events-auto" buttonClassName="bg-[radial-gradient(circle,var(--card)_0_15px,transparent_15px)]" />
      {mascotMenu && <MascotMenu anchor={mascotMenu} onClose={() => setMascotMenu(null)} />}
      {directorMenu && <DirectorMenu anchor={directorMenu} onClose={() => setDirectorMenu(null)} />}
    </div>
  );

  if (!open) return pill;

  return (
    <>
      {pill}
      {tailX !== null && (
        <svg
          aria-hidden="true"
          data-native-overlay="clip"
          width="20"
          height="10"
          viewBox="0 0 20 10"
          style={{ left: tailX - 10 }}
          className="pointer-events-none fixed bottom-[55px] z-[51] overflow-visible"
        >
          <path d="M 0.5 0 L 8.2 7.4 Q 10 9 11.8 7.4 L 19.5 0 Z" fill="var(--popover)" />
          <path d="M 0.5 0 L 8.2 7.4 Q 10 9 11.8 7.4 L 19.5 0" fill="none" stroke="var(--border)" strokeWidth="1" />
        </svg>
      )}
    <div
      role="dialog"
      aria-label={NAME}
      data-native-overlay="clip"
      onMouseDown={(e) => e.stopPropagation()}
      style={{ width: `min(${WIDTH}px, calc(100vw - 32px))`, height: "min(560px, calc(100vh - 140px))" }}
      className="sheet-enter origin-bottom-left fixed bottom-[64px] left-4 z-50 flex flex-col overflow-hidden rounded-2xl border border-neutral-800 bg-[var(--popover)] text-white shadow-2xl"
    >
      <div className="space-y-2 border-b border-neutral-800 px-3 py-2.5">
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium">{NAME}</span>
          <div role="group" aria-label="De dónde piensa" className="inline-flex rounded-md border border-neutral-800 bg-neutral-900 p-0.5 text-[11px]">
            {(
              [
                ["api", "API", "Usa la clave de API de un proveedor (Anthropic, OpenAI, OpenCode, Ollama…)"],
                ["cli", "CLI", "Usa tus CLIs con la suscripción que ya tienes: Claude Code, Codex, OpenCode, Antigravity"],
                ["team", "Equipo", "Director persistente: recuerda la conversación y reparte el trabajo entre los agentes de tu equipo"],
              ] as const
            ).map(([id, label, hint]) => (
              <button
                key={id}
                type="button"
                title={hint}
                aria-pressed={backend === id}
                onClick={() => setBackend(id)}
                className={`h-5 rounded px-2 cursor-pointer ${backend === id ? "bg-neutral-700 text-white" : "text-neutral-500 hover:text-white"}`}
              >
                {label}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => setOpen(false)}
            title="Cerrar (Esc)"
            aria-label="Cerrar"
            className="ml-auto flex h-6 w-6 items-center justify-center rounded-md text-neutral-500 hover:bg-neutral-800 hover:text-white cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
        {onTeam ? (
          <div className="flex items-center gap-2 text-[11px] text-neutral-500">
            <span className="min-w-0 flex-1 truncate">
              {teamDirector ? `Hablas con ${teamDirector.name}` : "Aún no tienes bots: crea el primero"}
            </span>
            <button
              type="button"
              onClick={() => (leadId ? openTeam(true, leadId) : useViewStore.getState().setView("bots"))}
              className="flex h-6 items-center gap-1.5 rounded-md border border-neutral-800 px-2 text-neutral-300 hover:bg-neutral-900 hover:text-white cursor-pointer"
            >
              <Users className="h-3 w-3" /> Equipo
            </button>
          </div>
        ) : backend === "api" ? (
          <div className="flex items-center gap-1.5">
            <div className="w-[138px] shrink-0">
              <MiniSelect value={provider} onChange={(e) => setProvider(e.target.value as ProviderId)} aria-label="Proveedor de IA" listWidth="auto">
                {providerIds(providers).map((p) => (
                  <option key={p} value={p}>
                    {providerName(p, providerLabel(p, providers))}
                  </option>
                ))}
              </MiniSelect>
            </div>
            <ModelSelect
              compact
              className="flex-1"
              provider={provider}
              value={providerCredentials(provider, providers).model}
              onChange={(model) => updateProviders(providerPatch(provider, { model }, providers))}
              aria-label="Modelo"
            />
          </div>
        ) : (
          <div className="space-y-1.5">
            <div className="flex items-center gap-1.5">
              <div className="w-[138px] shrink-0">
                <MiniSelect value={cliAgent} onChange={(e) => setCliAgent(e.target.value)} aria-label="Agente" listWidth="auto">
                  {CLI_AGENTS.map((id) => {
                    const def = AGENTS.find((a) => a.id === id);
                    const info = agents.find((a) => a.id === id);
                    const missing = info ? !info.installed : false;
                    return (
                      <option key={id} value={id} disabled={missing} title={missing ? "No está instalado o no está en el PATH" : undefined}>
                        <span className={`inline-flex items-center gap-2 ${missing ? "opacity-50" : ""}`}>
                          {def && <Logo agent={def} className="h-3.5 w-3.5" />}
                          {info?.name ?? def?.label ?? id}
                          {missing ? " (no instalado)" : ""}
                        </span>
                      </option>
                    );
                  })}
                </MiniSelect>
              </div>
              <CliModelSelect
                compact
                className="flex-1"
                agent={cliAgent}
                installed={agents.length === 0 || !!agents.find((a) => a.id === cliAgent)?.installed}
                value={cliModels[cliAgent] || "default"}
                onChange={(model) => setCliModel(cliAgent, model)}
                aria-label="Modelo"
              />
            </div>
            {effortLevels.length > 1 && (
              <div className="flex items-center gap-2">
                <span className="w-[138px] shrink-0 text-[11px] text-neutral-500">Esfuerzo</span>
                <div className="min-w-0 flex-1">
                  <MiniSelect value={shownEffort} onChange={(e) => setCliEffort(cliAgent, e.target.value)} aria-label="Esfuerzo">
                    {effortLevels.map((level) => (
                      <option key={level} value={level}>
                        {EFFORT_LABEL[level] ?? level}
                      </option>
                    ))}
                  </MiniSelect>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {onTeam && !leadId ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <p className="text-[13px] font-semibold text-white">Aún no tienes bots</p>
          <p className="max-w-[260px] text-xs leading-relaxed text-neutral-500">Crea tu primer bot en la sección Bots: elige su nombre, su rol y su avatar.</p>
          <button type="button" onClick={() => { setOpen(false); useViewStore.getState().setView("bots"); }} className="btn-tint h-8 rounded-full px-4 text-xs font-medium cursor-pointer">
            Crear un bot
          </button>
        </div>
      ) : onTeam && leadId ? (
        <TeamChat
          agentId={leadId}
          autoFocus
          composerAddon={attached && <DirectorContextChips context={attached} />}
          sendMessage={attached ? async (text) => {
            const previous = attached;
            const contextStore = useWorkspaceDirectorStore.getState();
            if (contextStore.context === previous) contextStore.setContext(null);
            try {
              const message = await useTeamStore.getState().send(leadId,
                directorContextPrompt(`${text}\n\n${DIRECTOR_CONTEXT_SYSTEM}`, previous));
              useWorkspaceDirectorStore.getState().linkTeamRequest(message.id, previous.workspaceId);
            } catch (error) {
              const current = useWorkspaceDirectorStore.getState();
              if (!current.context && useWorkspaceStore.getState().activeWorkspaceId === previous.workspaceId) current.setContext(previous);
              throw error;
            }
          } : undefined}
          renderAfterMessage={(message) => {
            const id = message.replyTo ? teamRequests[message.replyTo] : undefined;
            return id && message.kind === "out" && message.to === "user"
              ? <SaveDirectorResponse workspaceId={id} text={message.text} /> : null;
          }}
          intro={
            <p className="pt-2 text-xs leading-relaxed text-neutral-400">
              {`Escríbele a ${teamDirector?.name ?? "tu bot"}. Recuerda la conversación entre turnos y te pide permiso antes de lo arriesgado.`}
            </p>
          }
        />
      ) : (
      <>
      <ConversationBar />

      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-3 py-3">
        {items.length === 0 && (
          <div className="space-y-3 pt-2">
            <p className="text-xs leading-relaxed text-neutral-400">
              Dime qué quieres y lo hago en el panel: abrir ventanas, leer o escribir en terminales, repartir tareas entre agentes. Si prefieres hacerlo tú, simplemente no lo uses.
            </p>
            <div className="flex flex-wrap gap-1.5">
              {SUGGESTIONS.map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => (s.endsWith("…") ? (setDraft(s.slice(0, -1)), inputRef.current?.focus()) : submit(s))}
                  className="rounded-full border border-neutral-800 px-2.5 py-1 text-[11px] text-neutral-300 hover:bg-neutral-900 cursor-pointer"
                >
                  {s}
                </button>
              ))}
            </div>
          </div>
        )}
        {items.map((item) =>
          item.kind === "action" ? (
            <ActionCard key={item.id} item={item} />
          ) : item.kind === "user" ? (
            <div key={item.id} className="ml-8 space-y-0.5">
              <div className="cursor-text select-text whitespace-pre-wrap break-words rounded-lg bg-neutral-800 px-3 py-2 text-xs text-white">{item.text}</div>
              <div className="flex justify-end">
                <CopyButton text={item.text} label="Copiar el mensaje" />
              </div>
            </div>
          ) : item.kind === "error" ? (
            <div key={item.id} className="space-y-0.5">
              <p className="cursor-text select-text whitespace-pre-wrap break-words rounded-lg border border-red-500/30 bg-red-500/5 px-3 py-2 text-xs text-red-300">{item.text}</p>
              <CopyButton text={item.text} label="Copiar el error" />
            </div>
          ) : (
            <div key={item.id} className="mr-6 space-y-0.5">
              <div className="cursor-text select-text whitespace-pre-wrap break-words px-1 text-xs leading-relaxed text-neutral-200">{item.text}</div>
              <CopyButton text={item.text} label="Copiar la respuesta" />
              {item.workspaceId && <SaveDirectorResponse workspaceId={item.workspaceId} text={item.text} />}
            </div>
          )
        )}
        {busy && !items.some((i) => i.kind === "action" && i.status === "pending") && (
          <div className="flex items-center gap-2 px-1 text-[11px] text-neutral-500">
            <Loader2 className="h-3 w-3 animate-spin" /> Pensando…
          </div>
        )}
        <div ref={endRef} />
      </div>

      <div className="relative space-y-2 border-t border-neutral-800 p-2.5">
        {menu.open && (
          <div
            role="listbox"
            aria-label="Comandos y agentes de la CLI"
            onMouseDown={(e) => e.preventDefault()}
            className="absolute inset-x-2.5 bottom-full z-10 mb-1 flex max-h-72 flex-col overflow-hidden rounded-lg border border-neutral-700 bg-neutral-950 shadow-2xl"
          >
            <div className="min-h-0 flex-1 overflow-y-auto py-1">
              {menu.loading && !menu.items.length && (
                <p className="flex items-center gap-2 px-3 py-2 text-[11px] text-neutral-500">
                  <Loader2 className="h-3 w-3 animate-spin" /> Leyendo lo que ofrece la CLI…
                </p>
              )}
              {menu.error && <p className="px-3 py-2 text-[11px] text-red-300">{menu.error}</p>}
              {!menu.loading && !menu.error && !menu.items.length && (
                <p className="px-3 py-2 text-[11px] text-neutral-500">
                  {menu.total ? "Nada coincide con lo que escribes" : `Esta CLI no tiene nada que mostrar con «${menu.token?.trigger}»`}
                </p>
              )}
              {menu.items.slice(0, 80).map((entry, i) => (
                <button
                  key={`${entry.trigger}${entry.name}${i}`}
                  ref={(el) => {
                    if (el && i === menu.index) el.scrollIntoView({ block: "nearest" });
                  }}
                  type="button"
                  role="option"
                  aria-selected={i === menu.index}
                  onMouseEnter={() => menu.setIndex(i)}
                  onClick={() => pick(entry)}
                  className={`flex w-full items-baseline gap-2 px-3 py-1 text-left text-xs cursor-pointer ${i === menu.index ? "bg-neutral-800" : ""}`}
                >
                  <span className="shrink-0 font-mono text-neutral-100">
                    {entry.trigger}
                    {entry.name}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[11px] text-neutral-500">{entry.description}</span>
                  <span className="shrink-0 text-[10px] text-neutral-600">{entry.group}</span>
                </button>
              ))}
              {menu.items.length > 80 && <p className="px-3 py-1 text-[10px] text-neutral-600">{`Hay ${menu.items.length - 80} más: sigue escribiendo para acotar.`}</p>}
            </div>
            {menu.note && <p className="border-t border-neutral-800 px-3 py-1.5 text-[10px] leading-snug text-neutral-600">{menu.note}</p>}
          </div>
        )}
        {attached && <DirectorContextChips context={attached} />}
        <div className="flex items-end gap-2">
          <textarea
            ref={inputRef}
            value={draft}
            rows={Math.min(5, Math.max(1, draft.split("\n").length))}
            onChange={(e) => {
              setDraft(e.target.value);
              setCaret(e.target.selectionStart);
            }}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
            onKeyDown={(e) => {
              if (menu.open && menu.items.length) {
                const last = Math.min(menu.items.length, 80) - 1;
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  menu.setIndex(e.key === "ArrowDown" ? (menu.index >= last ? 0 : menu.index + 1) : menu.index <= 0 ? last : menu.index - 1);
                  return;
                }
                if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
                  e.preventDefault();
                  pick(menu.items[menu.index]);
                  return;
                }
              }
              if (e.key === "Escape" && menu.open) {
                e.preventDefault();
                e.stopPropagation();
                menu.dismiss();
                return;
              }
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                submit();
              }
            }}
            placeholder={`Pídele algo a ${NAME}…`}
            className="min-w-0 flex-1 resize-none rounded-lg border border-neutral-800 bg-neutral-900 px-3 py-2 text-xs text-white placeholder:text-neutral-600 focus:border-neutral-500 focus:outline-none"
          />
          {busy ? (
            <button
              type="button"
              onClick={stop}
              title="Detener"
              aria-label="Detener"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-neutral-700 text-neutral-200 hover:bg-neutral-800 cursor-pointer"
            >
              <Square className="h-3 w-3 fill-current" />
            </button>
          ) : (
            <button
              type="button"
              onClick={() => submit()}
              disabled={!draft.trim()}
              title="Enviar (Enter)"
              aria-label="Enviar"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white text-black hover:bg-neutral-200 disabled:opacity-40 cursor-pointer"
            >
              <Send className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
        {backend === "cli" && (
          <div className="flex items-center gap-1.5 text-[11px] text-neutral-500">
            {(
              [
                ["/", "comandos"],
                ["@", "agentes"],
                ...(cliAgent === "codex" ? [["$", "skills"]] : []),
              ] as [Trigger, string][]
            ).map(([t, label]) => (
              <button
                key={t}
                type="button"
                onClick={() => startWord(t)}
                title={`Ver los ${label} de la CLI (también al escribir ${t})`}
                className="flex h-6 items-center gap-1 rounded-md border border-neutral-800 px-2 hover:bg-neutral-900 hover:text-white cursor-pointer"
              >
                <span className="font-mono text-neutral-300">{t}</span>
                {label}
              </button>
            ))}
          </div>
        )}
        <ContextChip />
        <button
          type="button"
          role="switch"
          aria-checked={!ask}
          aria-label="Bypass"
          title="Bypass: actúa sin pedir permiso. Desactivado, pregunta antes de ejecutar, escribir en terminales o cerrar."
          onClick={() => setAsk(!ask)}
          className="flex w-full items-center gap-2 text-left text-[11px] text-neutral-400 hover:text-neutral-200 cursor-pointer"
        >
          <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
          <span className="flex-1">Bypass</span>
<span aria-hidden data-on={!ask} className="ios-switch ios-switch--sm"><span className="ios-switch-knob" /></span>
        </button>
      </div>
      </>
      )}
    </div>
    </>
  );
};
