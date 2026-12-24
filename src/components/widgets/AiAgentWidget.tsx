import React, { useEffect, useRef, useState } from "react";
import {
  Send,
  Terminal,
  GitBranch,
  Play,
  Settings2,
  ExternalLink,
  Sparkles,
  Copy,
  Trash2,
  RefreshCw,
} from "lucide-react";
import { AiChatTurn, WorkspaceNode } from "../../types/workspace";
import {
  aiChatCompletion,
  CliAgentInfo,
  detectInstalledCliAgents,
  getGitRepoOverview,
} from "../../lib/tauriBridge";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import {
  ProviderCredentials,
  useSettingsStore,
} from "../../store/useSettingsStore";
import { providerIds, providerLabel, providerCredentials, providerPatch, defaultChatEndpoint, type ProviderId } from "../../lib/aiProviders";
import { ModelSelect } from "../ui/ModelSelect";
import { providerName } from "../ui/ProviderIcon";
import { toast } from "../../lib/toast";
import { ActionButton, EmptyHint, Field, Select, Segmented, StatusDot, TextInput, Toolbar, ToolButton } from "../ui/kit";

const API_KEY_FIELD: Partial<
  Record<string, "openrouterKey" | "anthropicKey" | "openaiKey" | "opencodeKey" | "geminiKey" | "deepseekKey">
> = {
  opencode: "opencodeKey",
  gemini: "geminiKey",
  deepseek: "deepseekKey",
  openrouter: "openrouterKey",
  anthropic: "anthropicKey",
  openai: "openaiKey",
};

/** Most recent turns sent to the model, so a long chat cannot overflow the context window. */
const MAX_TURNS_SENT = 40;

const CLI_FLAG_PRESETS = [
  "--continue",
  "--resume",
  "--dangerously-skip-permissions",
  "--model sonnet",
  "--yes",
];

// Module-level cache so switching tabs or remounting doesn't re-probe CLI binaries repeatedly
let cachedCliAgents: CliAgentInfo[] | null = null;
let cliAgentsInFlight: Promise<CliAgentInfo[]> | null = null;

function loadCliAgents(force = false): Promise<CliAgentInfo[]> {
  if (!force && cachedCliAgents) return Promise.resolve(cachedCliAgents);
  if (!force && cliAgentsInFlight) return cliAgentsInFlight;
  cliAgentsInFlight = detectInstalledCliAgents()
    .then((list) => {
      cachedCliAgents = list;
      cliAgentsInFlight = null;
      return list;
    })
    .catch((err) => {
      cliAgentsInFlight = null;
      throw err;
    });
  return cliAgentsInFlight;
}

type MessageSegment =
  | { kind: "text"; text: string }
  | { kind: "code"; lang: string; code: string };

function parseMessageSegments(content: string): MessageSegment[] {
  const segments: MessageSegment[] = [];
  const re = /\`\`\`([a-zA-Z0-9_-]*)\n?([\s\S]*?)\`\`\`/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(content)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ kind: "text", text: content.slice(lastIndex, match.index) });
    }
    segments.push({
      kind: "code",
      lang: match[1] || "code",
      code: match[2].replace(/\n$/, ""),
    });
    lastIndex = re.lastIndex;
  }
  if (lastIndex < content.length) {
    segments.push({ kind: "text", text: content.slice(lastIndex) });
  }
  return segments.length ? segments : [{ kind: "text", text: content }];
}

interface Props {
  node: WorkspaceNode;
  workspaceRoot: string;
}

export const AiAgentWidget: React.FC<Props> = ({ node, workspaceRoot }) => {
  const [mode, setMode] = useState<"cli" | "api">(
    node.config.agentMode || "cli"
  );
  const [cliAgents, setCliAgents] = useState<CliAgentInfo[]>(cachedCliAgents ?? []);
  const [refreshingCli, setRefreshingCli] = useState(false);
  const [selectedCli, setSelectedCli] = useState<string>(
    node.config.cliTool || "claude"
  );
  // Each console agent keeps its own arguments: "--model sonnet" chosen for Claude must never reach Codex
  const [flagsByAgent, setFlagsByAgent] = useState<Record<string, string>>({});
  const customFlags = flagsByAgent[selectedCli] ?? "";
  const setCustomFlags = (next: string | ((prev: string) => string)) =>
    setFlagsByAgent((all) => {
      const prev = all[selectedCli] ?? "";
      return { ...all, [selectedCli]: typeof next === "function" ? next(prev) : next };
    });
  const commandWithFlags = (command: string) => {
    const flags = (flagsByAgent[command] ?? "").trim();
    return flags ? `${command} ${flags}` : command;
  };

  const [provider, setProvider] = useState<ProviderId>(node.config.apiProvider || "ollama");
  const [endpoint, setEndpoint] = useState(
    node.config.apiEndpoint || defaultChatEndpoint(provider, useSettingsStore.getState().providers)
  );
  const [model, setModel] = useState(
    node.config.apiModel || providerCredentials(provider, useSettingsStore.getState().providers).model
  );
  const [showSettings, setShowSettings] = useState(false);

  const [messages, setMessages] = useState<AiChatTurn[]>(
    node.config.chatHistory || []
  );
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);

  const providers = useSettingsStore((s) => s.providers);
  const updateProviders = useSettingsStore((s) => s.updateProviders);
  const keyField = !["ollama", "lmstudio"].includes(provider);
  const credentials = providerCredentials(provider, providers);
  const apiKey = credentials.apiKey;
  const chatEndRef = useRef<HTMLDivElement>(null);

  const updateNodeConfig = useWorkspaceStore((s) => s.updateNodeConfig);
  const addNode = useWorkspaceStore((s) => s.addNode);
  const addConnection = useWorkspaceStore((s) => s.addConnection);
  const dispatchCommandToTerminal = useWorkspaceStore(
    (s) => s.dispatchCommandToTerminal
  );

  useEffect(() => {
    loadCliAgents(false).then(setCliAgents).catch(() => {});
  }, []);

  const handleRefreshCli = () => {
    setRefreshingCli(true);
    loadCliAgents(true)
      .then(setCliAgents)
      .finally(() => setRefreshingCli(false));
  };

  // Older versions stored the key inside the node (and therefore in the persisted workspace): move it.
  useEffect(() => {
    const legacyKey = node.config.apiKey;
    if (!legacyKey) return;
    const field = API_KEY_FIELD[node.config.apiProvider || provider];
    if (field && !useSettingsStore.getState().providers[field]) {
      updateProviders({ [field]: legacyKey } as Partial<ProviderCredentials>);
    }
    updateNodeConfig(node.id, { apiKey: undefined });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ block: "end" });
  }, [messages.length, sending]);

  // Text arriving from the voice assistant (or any other producer on the bus). Anything dispatched before
  // this widget mounted is ignored.
  const dispatchedAiInput = useWorkspaceStore((s) => s.dispatchedAiInput);
  // nonce is time based: a message younger than 2s was meant for this (just created) widget, an older one
  // is history that must not be replayed
  const handledAiNonce = useRef<number>(
    (() => {
      const last = useWorkspaceStore.getState().dispatchedAiInput?.nonce ?? 0;
      return Date.now() - last > 2000 ? last : 0;
    })()
  );
  const sendAfterInput = useRef(false);

  useEffect(() => {
    if (!dispatchedAiInput || dispatchedAiInput.nonce === handledAiNonce.current) return;
    if (dispatchedAiInput.targetNodeId !== node.id) return;
    handledAiNonce.current = dispatchedAiInput.nonce;
    if (mode !== "api") {
      setMode("api");
      updateNodeConfig(node.id, { agentMode: "api" });
    }
    sendAfterInput.current = dispatchedAiInput.send;
    setInput((prev) =>
      prev.trim() ? `${prev.replace(/\s+$/, "")} ${dispatchedAiInput.text}` : dispatchedAiInput.text
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dispatchedAiInput, node.id]);

  // Sending needs the freshly updated `input`, so it runs after the render that applied the dictated text
  useEffect(() => {
    if (sendAfterInput.current && input.trim()) {
      sendAfterInput.current = false;
      handleSendChat();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [input]);

  useEffect(() => {
    if (node.config.chatHistory && node.config.chatHistory.length > 0) {
      setMessages(node.config.chatHistory);
    }
  }, [node.config.chatHistory]);

  const handleProviderChange = (next: ProviderId) => {
    setProvider(next);
    const defaultUrl = defaultChatEndpoint(next, useSettingsStore.getState().providers);
    const defaultModel = providerCredentials(next, useSettingsStore.getState().providers).model;
    setEndpoint(defaultUrl);
    setModel(defaultModel);
    updateNodeConfig(node.id, {
      apiProvider: next,
      apiEndpoint: defaultUrl,
      apiModel: defaultModel,
    });
  };

  const launchDedicatedCliAgentPty = (cmd: string, agentName: string) => {
    const fullCmd = commandWithFlags(cmd);
    const termId = addNode("terminal", {
      title: agentName,
      x: node.x + node.width + 28,
      y: node.y,
      accent: "cyan",
      config: {
        shell: "powershell",
        cwd: workspaceRoot,
        initCommand: fullCmd,
      },
    });
    addConnection(node.id, termId, fullCmd);
  };

  const toggleFlagPreset = (flag: string) => {
    setCustomFlags((prev) => {
      const tokens = prev.trim().split(/\s+/).filter(Boolean);
      if (prev.includes(flag)) {
        return prev.replace(flag, "").replace(/\s+/g, " ").trim();
      }
      return [...tokens, flag].join(" ");
    });
  };

  // Terminals wired to this agent on the canvas: what they print reaches the model without any copy-paste
  const linkedTerminals = useWorkspaceStore((st) => {
    const ws = st.workspaces.find((w) => w.id === st.activeWorkspaceId);
    if (!ws) return "";
    const ids = new Set<string>();
    for (const c of ws.connections) {
      if (c.fromNodeId === node.id) ids.add(c.toNodeId);
      else if (c.toNodeId === node.id) ids.add(c.fromNodeId);
    }
    return ws.nodes
      .filter((n) => n.type === "terminal" && ids.has(n.id))
      .map((n) => n.id)
      .join(",");
  });
  const linkedTerminalIds = linkedTerminals ? linkedTerminals.split(",") : [];

  const linkedTerminalContext = () => {
    const state = useWorkspaceStore.getState();
    const ws = state.getActiveWorkspace();
    return linkedTerminalIds
      .map((id) => {
        const t = ws.nodes.find((n) => n.id === id);
        const out = (state.terminalBuffers[id] ?? "").slice(-3000).trim();
        return t && out ? `--- Terminal conectada "${t.title}" (salida reciente) ---\n${out}` : "";
      })
      .filter(Boolean)
      .join("\n\n");
  };

  const injectTerminalContext = () => {
    const buffers = useWorkspaceStore.getState().terminalBuffers;
    const entries = Object.entries(buffers);
    if (entries.length === 0) {
      setInput(
        (prev) =>
          `${prev}\n[Contexto Terminal]: Sin salida capturada aún en las terminales activas.`
      );
      return;
    }
    const latest = entries
      .map(([id, text]) => `--- Terminal ${id} ---\n${text.slice(-1200)}`)
      .join("\n");
    setInput(
      (prev) => `${prev}\nAnaliza esta salida de terminal:\n\`\`\`txt\n${latest}\n\`\`\``
    );
  };

  const injectGitContext = async () => {
    const git = await getGitRepoOverview(workspaceRoot);
    const summary = `Rama: ${git.branch} | Archivos modificados (${git.files.length}): ${git.files
      .map((f) => f.path)
      .join(", ")}`;
    setInput((prev) => `${prev}\n[Contexto Git (${workspaceRoot})]: ${summary}`);
  };

  const handleClearChat = () => {
    setMessages([]);
    updateNodeConfig(node.id, { chatHistory: [] });
  };

  const copyToClipboard = async (text: string, label = "Copiado") => {
    try {
      await navigator.clipboard.writeText(text);
      toast(label, "info", 1400);
    } catch {
      // clipboard unavailable
    }
  };

  const handleSendChat = async () => {
    const prompt = input.trim();
    if (!prompt || sending) return;

    const userTurn: AiChatTurn = {
      id: `u-${Date.now()}`,
      role: "user",
      content: prompt,
      timestamp: new Date().toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
      }),
    };

    const nextHistory = [...messages, userTurn];
    setMessages(nextHistory);
    setInput("");
    setSending(true);

    try {
      const apiMessages = [
        {
          role: "system",
          content:
            (node.config.systemPrompt ||
              `Eres el asistente de ingeniería integrado en Maquina (Workspace activo: ${workspaceRoot}). Responde de forma concisa y técnica.`) +
            (linkedTerminalIds.length
              ? `\n\nEl usuario conectó terminales a este agente; esto es lo último que imprimieron:\n${linkedTerminalContext()}`
              : ""),
        },
        ...nextHistory
          .slice(-MAX_TURNS_SENT)
          .map((m) => ({ role: m.role, content: m.content })),
      ];

      const reply = await aiChatCompletion({
        provider,
        protocol: credentials.protocol,
        endpoint,
        apiKey,
        model,
        messages: apiMessages,
      });

      const botTurn: AiChatTurn = {
        id: `a-${Date.now()}`,
        role: "assistant",
        content: reply,
        timestamp: new Date().toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
        }),
      };

      const finalHistory = [...nextHistory, botTurn];
      setMessages(finalHistory);
      updateNodeConfig(node.id, { chatHistory: finalHistory });
    } catch (err) {
      const errTurn: AiChatTurn = {
        id: `err-${Date.now()}`,
        role: "assistant",
        content: `**Error de conexión con ${provider} (${endpoint})**:\n\`${String(
          err
        )}\`\n\nVerifica que Ollama o LM Studio esté corriendo, o configura tu clave de API en el botón de ajustes.`,
        timestamp: "Error",
      };
      setMessages([...nextHistory, errTurn]);
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="flex flex-col h-full w-full bg-black text-white text-xs">
      <Toolbar>
        <Segmented
          value={mode}
          onChange={(next) => {
            setMode(next);
            updateNodeConfig(node.id, { agentMode: next });
          }}
          options={[
            { value: "cli", label: "Consola", title: "Lanza agentes de consola en una terminal" },
            { value: "api", label: "Chat", title: "Conversa con un modelo local o en la nube" },
          ]}
        />

        {mode === "cli" && (
          <ToolButton
            onClick={handleRefreshCli}
            icon={<RefreshCw className={`w-3.5 h-3.5 ${refreshingCli ? "animate-spin" : ""}`} />}
            title="Volver a comprobar agentes instalados"
          >
            Actualizar
          </ToolButton>
        )}

        {mode === "api" && (
          <div className="flex items-center gap-1 min-w-0">
            <span className="hidden sm:block font-mono text-[11px] text-neutral-500 truncate mr-1">{model}</span>
            {messages.length > 0 && (
              <ToolButton
                onClick={handleClearChat}
                icon={<Trash2 className="w-3.5 h-3.5" />}
                title="Limpiar chat"
              />
            )}
            <ToolButton
              active={showSettings}
              onClick={() => setShowSettings((v) => !v)}
              icon={<Settings2 className="w-3.5 h-3.5" />}
              title="Proveedor, modelo y endpoint"
            />
          </div>
        )}
      </Toolbar>

      {/* Console agents */}
      {mode === "cli" && (
        <div className="flex-1 overflow-y-auto p-2.5 space-y-3 bg-black">
          <p className="px-1 text-[11px] text-neutral-500 leading-relaxed">
            Cada agente se abre en una terminal dentro de{" "}
            <span className="font-mono text-neutral-300">{workspaceRoot}</span>.
          </p>

          <div className="space-y-1">
            {cliAgents.map((agent) => {
              const selected = selectedCli === agent.command;
              return (
                <div
                  key={agent.id}
                  onClick={() => setSelectedCli(agent.command)}
                  className={`group px-3 py-2 rounded-md border cursor-pointer flex items-center justify-between gap-3 ${
                    selected
                      ? "bg-neutral-900 border-neutral-600"
                      : "bg-neutral-950 border-neutral-800 hover:border-neutral-700"
                  }`}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <StatusDot tone={agent.installed ? "ok" : "idle"} />
                      <span className="text-xs text-neutral-100 font-medium">{agent.name}</span>
                      <span className="font-mono text-[11px] text-neutral-500">{agent.command}</span>
                    </div>
                    <p className="text-[11px] text-neutral-500 mt-0.5 truncate">
                      {agent.installed ? agent.description : `${agent.description} · no instalado`}
                    </p>
                  </div>

                  <div className="flex items-center gap-0.5 shrink-0 opacity-0 group-hover:opacity-100 focus-within:opacity-100">
                    <ToolButton
                      onClick={(e) => {
                        e.stopPropagation();
                        dispatchCommandToTerminal(commandWithFlags(agent.command));
                      }}
                      icon={<Play className="w-3 h-3" />}
                      title="Ejecutar en la terminal activa"
                    >
                      Aquí
                    </ToolButton>
                    <ToolButton
                      onClick={(e) => {
                        e.stopPropagation();
                        launchDedicatedCliAgentPty(agent.command, agent.name);
                      }}
                      icon={<ExternalLink className="w-3 h-3" />}
                      title="Abrir una terminal nueva conectada a este agente"
                    >
                      Nueva
                    </ToolButton>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="space-y-1.5">
            <label className="block px-1 text-[11px] text-neutral-500">Argumentos opcionales</label>
            <div className="flex flex-wrap gap-1 px-0.5">
              {CLI_FLAG_PRESETS.map((flag) => {
                const active = customFlags.includes(flag);
                return (
                  <button
                    key={flag}
                    type="button"
                    onClick={() => toggleFlagPreset(flag)}
                    className={`h-5 rounded px-1.5 font-mono text-[10px] cursor-pointer ${
                      active
                        ? "bg-white text-black font-medium"
                        : "border border-neutral-800 bg-neutral-950 text-neutral-400 hover:border-neutral-600 hover:text-white"
                    }`}
                  >
                    {flag}
                  </button>
                );
              })}
            </div>
            <div className="flex gap-1.5">
              <input
                type="text"
                value={customFlags}
                onChange={(e) => setCustomFlags(e.target.value)}
                onMouseDown={(e) => e.stopPropagation()}
                placeholder="--model sonnet"
                className="flex-1 h-7 bg-neutral-950 border border-neutral-800 rounded px-2 font-mono text-xs text-white focus:outline-none focus:border-neutral-600 placeholder:text-neutral-600"
              />
              <ActionButton
                onClick={() =>
                  launchDedicatedCliAgentPty(selectedCli, cliAgents.find((a) => a.command === selectedCli)?.name ?? selectedCli)
                }
              >{`Lanzar ${selectedCli}`}</ActionButton>
            </div>
          </div>
        </div>
      )}

      {/* Chat */}
      {mode === "api" && (
        <div className="flex-1 flex flex-col min-h-0 bg-black">
          {showSettings && (
            <div className="p-3 bg-neutral-950 border-b border-neutral-800 space-y-2.5" onMouseDown={(e) => e.stopPropagation()}>
              <div className="grid grid-cols-2 gap-2.5">
                <Field label="Proveedor">
                  <Select
                    value={provider}
                    onChange={(e) => handleProviderChange(e.target.value as ProviderId)}
                    className="w-full h-7 bg-black border border-neutral-800 rounded px-2 text-xs text-white focus:outline-none focus:border-neutral-600 cursor-pointer"
                  >
                    {providerIds(providers).map((p) => (
                      <option key={p} value={p}>
                        {providerName(p, p === "openai" ? "OpenAI o compatible" : providerLabel(p, providers))}
                      </option>
                    ))}
                  </Select>
                </Field>

                <Field label="Modelo">
                  <ModelSelect
                    provider={provider}
                    endpoint={provider === "ollama" || provider === "lmstudio" ? endpoint : undefined}
                    value={model}
                    onChange={(next) => {
                      setModel(next);
                      updateNodeConfig(node.id, { apiModel: next });
                    }}
                  />
                </Field>

                <Field label="Endpoint">
                  <TextInput
                    value={endpoint}
                    onChange={(e) => {
                      setEndpoint(e.target.value);
                      updateNodeConfig(node.id, { apiEndpoint: e.target.value });
                    }}
                    className="font-mono h-7 text-[11px]"
                  />
                </Field>

                <Field label="Clave de API" hint={keyField ? "Se comparte con Ajustes" : undefined}>
                  <TextInput
                    type="password"
                    value={apiKey}
                    disabled={!keyField}
                    autoComplete="off"
                    onChange={(e) => {
                      if (keyField) {
                        updateProviders(providerPatch(provider, { apiKey: e.target.value }, providers));
                      }
                    }}
                    placeholder={keyField ? "sk-…" : "No hace falta"}
                    className="font-mono h-7 text-[11px] disabled:opacity-50"
                  />
                </Field>
              </div>
            </div>
          )}

          <div className="flex-1 overflow-y-auto px-3 py-3 space-y-4" onMouseDown={(e) => e.stopPropagation()}>
            {messages.length === 0 && !sending && (
              <EmptyHint icon={<Sparkles className="w-6 h-6" strokeWidth={1.4} />} title="Empieza una conversación">
                Puedes añadir la salida de una terminal o el estado de Git como contexto.
              </EmptyHint>
            )}

            {messages.map((m) =>
              m.role === "user" ? (
                <div key={m.id} className="flex justify-end">
                  <div className="max-w-[85%] rounded-lg bg-neutral-900 border border-neutral-800 px-3 py-2">
                    <div className="whitespace-pre-wrap leading-relaxed text-xs select-text text-neutral-100">{m.content}</div>
                  </div>
                </div>
              ) : (
                <div key={m.id} className="group space-y-1.5">
                  <div className="flex items-center justify-between gap-2 text-[11px] text-neutral-500">
                    <span>{model}</span>
                    <button
                      type="button"
                      onClick={() => void copyToClipboard(m.content, "Respuesta copiada")}
                      className="opacity-0 group-hover:opacity-100 inline-flex items-center gap-1 text-[10px] text-neutral-500 hover:text-white cursor-pointer transition-opacity"
                      title="Copiar respuesta completa"
                    >
                      <Copy className="w-3 h-3" /> Copiar respuesta
                    </button>
                  </div>
                  <div className="space-y-2 select-text">
                    {parseMessageSegments(m.content).map((seg, idx) =>
                      seg.kind === "text" ? (
                        <div key={idx} className="whitespace-pre-wrap leading-relaxed text-xs text-neutral-200">
                          {seg.text}
                        </div>
                      ) : (
                        <div key={idx} className="rounded-md border border-neutral-800 bg-neutral-950 overflow-hidden">
                          <div className="flex items-center justify-between gap-2 px-2.5 py-1 border-b border-neutral-800 bg-neutral-900/60">
                            <span className="font-mono text-[10px] uppercase text-neutral-400">{seg.lang}</span>
                            <div className="flex items-center gap-1">
                              <ToolButton
                                onClick={() => void copyToClipboard(seg.code, "Código copiado")}
                                icon={<Copy className="w-3 h-3" />}
                              >
                                Copiar
                              </ToolButton>
                              <ToolButton
                                onClick={() => dispatchCommandToTerminal(seg.code.trim())}
                                icon={<Terminal className="w-3 h-3" />}
                                title="Enviar este comando a la terminal activa"
                              >
                                Ejecutar
                              </ToolButton>
                            </div>
                          </div>
                          <pre className="p-2.5 overflow-x-auto font-mono text-[11px] leading-relaxed text-neutral-200">
                            {seg.code}
                          </pre>
                        </div>
                      )
                    )}
                  </div>
                </div>
              )
            )}

            {sending && (
              <div className="flex items-center gap-2 text-neutral-500 text-[11px]" role="status">
                <span className="flex gap-1">
                  <span className="w-1 h-1 rounded-full bg-neutral-500 animate-pulse" />
                  <span className="w-1 h-1 rounded-full bg-neutral-500 animate-pulse [animation-delay:150ms]" />
                  <span className="w-1 h-1 rounded-full bg-neutral-500 animate-pulse [animation-delay:300ms]" />
                </span>
                {model} está respondiendo
              </div>
            )}
            <div ref={chatEndRef} />
          </div>

          <div className="p-2 border-t border-neutral-800 space-y-1.5" onMouseDown={(e) => e.stopPropagation()}>
            <div className="flex items-center gap-0.5 overflow-x-auto no-scrollbar min-w-0">
              <ToolButton onClick={injectTerminalContext} icon={<Terminal className="w-3 h-3" />} className="shrink-0">
                Añadir terminal
              </ToolButton>
              <ToolButton onClick={injectGitContext} icon={<GitBranch className="w-3 h-3" />} className="shrink-0">
                Añadir Git
              </ToolButton>
              {linkedTerminalIds.length > 0 && (
                <span
                  className="ml-1 shrink-0 text-[11px] text-neutral-500"
                  title="La salida reciente de las terminales conectadas se envía como contexto en cada mensaje"
                >{`· ve ${linkedTerminalIds.length === 1 ? "1 terminal conectada" : `${linkedTerminalIds.length} terminales conectadas`}`}</span>
              )}
            </div>

            <div className="relative">
              <textarea
                rows={2}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    handleSendChat();
                  }
                }}
                placeholder="Escribe un mensaje · Enter envía, Shift+Enter salta de línea"
                className="w-full bg-neutral-950 border border-neutral-800 focus:border-neutral-600 rounded-md pl-3 pr-11 py-2 text-xs text-white resize-none focus:outline-none placeholder:text-neutral-600"
              />
              <button
                onClick={handleSendChat}
                disabled={sending || !input.trim()}
                aria-label="Enviar"
                title="Enviar (Enter)"
                className="absolute right-2 bottom-2 w-7 h-7 rounded-md bg-white text-black flex items-center justify-center hover:bg-neutral-200 disabled:opacity-30 disabled:cursor-not-allowed cursor-pointer"
              >
                <Send className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
