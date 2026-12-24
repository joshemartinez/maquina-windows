/**
 * Main IDE Chat pane embedded inside Maquina's TerminalView.
 * Renders the structured conversation transcript, activity summaries, changed files card,
 * inline permission/question cards, ChatTimeline fisheye navigation rail, search bar (Ctrl+F),
 * and the composer with live Model / Effort / Mode / Fast / Permission controls.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertCircle,
  ArrowDown,
  BellRing,
  ArrowUp,
  Check,
  Copy,
  History,
  Loader2,
  MessageSquarePlus,
  RefreshCw,
  Reply,
  Pencil,
  Plug,
  Search,
  Square,
  Terminal,
  X,
} from "lucide-react";
import type { WorkspaceNode } from "../../../types/workspace";
import { useAgentChatStore, type AgentAttachmentItem } from "../../../store/useAgentChatStore";
import {
  copyImageToClipboard,
  extractPastedImages,
  filesToAttachments,
  imageBlobToAttachment,
  normalizeAttachment,
  readFallbackClipboardImage,
} from "../../../lib/agentChatImages";
import { pushAppToast } from "../../../lib/toast";
import {
  buildTerminalResumeCommand,
  ideAgentDisplayName,
  normalizeIdeAgentId,
} from "../../../lib/agentChatCatalog";
import { CLI_CATALOG } from "../../../lib/cliTools";
import { AGENT_MOODS, CliAgentIcon } from "../../ui/CliToolIcon";
import { CopyButton } from "../../ui/CopyButton";
import { ChatTimeline } from "../../bots/ChatTimeline";
import { useFollowEnd } from "../../../lib/useFollowEnd";
import { AgentChatTurn } from "./AgentChatTurn";
import { AgentPermissionCard } from "./AgentPermissionCard";
import { AgentIntegrations, type IntegrationTab } from "./AgentIntegrations";
import { AgentComposer } from "./AgentComposer";
import { AgentResumePicker } from "./AgentResumePicker";
import { t } from "../../../lib/i18n";
import "./agentChat.css";

interface Props {
  node: WorkspaceNode;
  workspaceRoot: string;
  active: boolean;
  paneHeader: React.ReactNode;
  onContextMenu: (event: React.MouseEvent<HTMLElement>) => void;
  /** `typeAfter`: a command to type in the agent once it is up in the terminal (for its terminal-only commands). */
  onContinueInTerminal: (command: string, agentId: string, cwd: string, typeAfter?: string) => void;
}

export const AgentChatPane: React.FC<Props> = ({
  node,
  workspaceRoot,
  active,
  paneHeader,
  onContextMenu,
  onContinueInTerminal,
}) => {
  const agentId = normalizeIdeAgentId(node.config.ideAgentId || node.config.lastAgent || "claude");
  const cwd = node.config.cwd || workspaceRoot;
  const session = useAgentChatStore((s) => s.sessions[node.id]);
  const ensureSession = useAgentChatStore((s) => s.ensureSession);
  const restartSession = useAgentChatStore((s) => s.restartSession);
  const sendPrompt = useAgentChatStore((s) => s.sendPrompt);
  const stopTurn = useAgentChatStore((s) => s.stopTurn);
  const compactSession = useAgentChatStore((s) => s.compactSession);
  const setOption = useAgentChatStore((s) => s.setOption);
  const respondPermission = useAgentChatStore((s) => s.respondPermission);
  const setDraft = useAgentChatStore((s) => s.setDraft);
  const addAttachments = useAgentChatStore((s) => s.addAttachments);
  const removeAttachment = useAgentChatStore((s) => s.removeAttachment);
  const setReplyTo = useAgentChatStore((s) => s.setReplyTo);
  const removeQueued = useAgentChatStore((s) => s.removeQueued);
  const editQueued = useAgentChatStore((s) => s.editQueued);
  const resumeQueue = useAgentChatStore((s) => s.resumeQueue);
  const resumePickerOpen = useAgentChatStore((s) => s.resumePickerFor === node.id);
  const setResumePicker = useAgentChatStore((s) => s.setResumePicker);
  const resumeStoredSession = useAgentChatStore((s) => s.resumeStoredSession);

  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [integrationTab, setIntegrationTab] = useState<IntegrationTab | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const [lightboxImage, setLightboxImage] = useState<AgentAttachmentItem | null>(null);
  const [copiedImg, setCopiedImg] = useState(false);

  useEffect(() => {
    if (!lightboxImage) return;
    setCopiedImg(false);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setLightboxImage(null);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [lightboxImage]);

  // Start or attach the backend session on mount
  useEffect(() => {
    void ensureSession(node.id, agentId, cwd, {
      model: node.config.ideModel,
      effort: node.config.ideEffort,
      permissionMode: node.config.idePermissionMode,
      resumeSessionId: node.config.ideSessionId,
      customCommand: node.config.initCommand,
    });
  }, [node.id, agentId, cwd, ensureSession, node.config.ideModel, node.config.ideEffort, node.config.idePermissionMode, node.config.ideSessionId, node.config.initCommand]);

  // Focus composer when this pane becomes active
  useEffect(() => {
    if (active) {
      requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
    }
  }, [active]);

  const { toEnd, away: showScrollDown } = useFollowEnd(scrollRef, { paused: searchOpen && !!searchQuery.trim() });

  // what you send is always brought into view, even if you were reading further up
  const sent = session?.turns.length ?? 0;
  const lastSent = session?.turns[sent - 1];
  useEffect(() => { if (lastSent?.prompt && lastSent.status === "running") toEnd(); }, [sent, toEnd]);

  const turnsVersion = useMemo(() => {
    if (!session) return 0;
    const last = session.turns[session.turns.length - 1];
    const lastLen = last?.items.reduce((acc, it) => acc + (it.kind === "tool" ? (it.output?.length ?? 0) : it.text.length), 0) ?? 0;
    return `${session.turns.length}:${lastLen}:${session.pendingPermissions.length}`;
  }, [session]);

  const handlePaneKeyDown = (e: React.KeyboardEvent) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
      e.preventDefault();
      e.stopPropagation();
      setSearchOpen(true);
      requestAnimationFrame(() => searchRef.current?.focus());
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    const files = Array.from(e.dataTransfer.files ?? []);
    if (!files.length) return;
    void filesToAttachments(files)
      .then((items) => {
        if (items.length) addAttachments(node.id, items);
      })
      .catch((err) => {
        pushAppToast({
          title: t("No se pudo adjuntar el archivo"),
          body: String(err).replace(/^Error:\s*/, ""),
          tone: "error",
        });
      });
  };

  const handlePanePaste = (e: React.ClipboardEvent) => {
    if ((e.target as HTMLElement | null)?.closest(".ac-textarea, input, textarea")) return;
    const imgs = extractPastedImages(e.clipboardData);
    if (imgs.length > 0) {
      e.preventDefault();
      void Promise.all(imgs.map((f) => imageBlobToAttachment(f, f.name || undefined)))
        .then((items) => {
          addAttachments(node.id, items);
          inputRef.current?.focus();
        })
        .catch((err) => {
          pushAppToast({
            title: t("No se pudo pegar la imagen"),
            body: String(err).replace(/^Error:\s*/, ""),
            tone: "error",
          });
        });
      return;
    }
    const plainText = e.clipboardData?.getData("text/plain") ?? "";
    if (!plainText) {
      void readFallbackClipboardImage()
        .then((blob) => (blob ? imageBlobToAttachment(blob) : null))
        .then((item) => {
          if (!item) return;
          addAttachments(node.id, [item]);
          inputRef.current?.focus();
        })
        .catch((err) => {
          pushAppToast({
            title: t("No se pudo pegar la imagen"),
            body: String(err).replace(/^Error:\s*/, ""),
            tone: "error",
          });
        });
    }
  };

  const catalogTool = CLI_CATALOG.find((tool) => tool.id === agentId || tool.command === agentId);
  const displayName = ideAgentDisplayName(agentId);
  const moodStatus =
    session?.status === "working"
      ? "working"
      : session?.status === "waiting"
        ? "blocked"
        : "idle";

  const [resultIndex, setResultIndex] = useState(0);
  const needle = searchOpen ? searchQuery.trim().toLowerCase() : "";
  const matches = useMemo(() => {
    const list = session?.turns ?? [];
    if (!needle) return [];
    const contains = (value?: string) => value?.toLowerCase().includes(needle);
    return list.filter(turn =>
      contains(turn.prompt) || contains(turn.replyQuote) || contains(turn.error) || contains(turn.notice) ||
      turn.attachments.some(a => contains(a.path)) ||
      turn.changedFiles.some(f => contains(f.path) || contains(f.diff)) ||
      turn.items.some(it => it.kind === "tool"
        ? contains(it.title) || contains(it.output)
        : contains(it.text)),
    );
  }, [session?.turns, needle]);
  const index = Math.min(resultIndex, Math.max(matches.length - 1, 0));
  const currentId = matches[index]?.id;
  const matchIds = new Set(matches.map(turn => turn.id));
  const moveMatch = (offset: number) => {
    if (matches.length) setResultIndex((index + offset + matches.length) % matches.length);
  };
  const closeSearch = () => {
    setSearchQuery("");
    setResultIndex(0);
    setSearchOpen(false);
    inputRef.current?.focus({ preventScroll: true });
  };
  useEffect(() => {
    if (!currentId) return;
    const el = scrollRef.current?.querySelector<HTMLElement>(`[data-chat-msg="${CSS.escape(currentId)}"]`);
    const line = el?.querySelector(".ac-search-file .is-search-line");
    (line ?? el?.querySelector(".ac-search-file") ?? el)?.scrollIntoView({ block: line ? "center" : "start" });
  }, [currentId, needle]);

  const appendDraft = useCallback((text: string) => {
    const draft = useAgentChatStore.getState().sessions[node.id]?.draft ?? "";
    if (text) setDraft(node.id, draft ? draft + "\n\n" + text : text);
    requestAnimationFrame(() => {
      const input = inputRef.current;
      if (!input) return;
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
      input.scrollTop = input.scrollHeight;
    });
  }, [node.id, setDraft]);

  const continueInTerminal = (typeAfter?: string) => {
    const effortOpt = session?.options.find((o) => o.category === "thought_level");
    const cmd = buildTerminalResumeCommand(
      agentId,
      session?.sessionId,
      session?.currentModel,
      effortOpt?.currentValue,
    );
    onContinueInTerminal(cmd, agentId, cwd, typeAfter);
  };

  // `/model`, `/effort`, `/permissions` without a value open their picker; terminal-only commands open Modo Terminal
  const uiRequest = useAgentChatStore((s) => (s.uiRequest?.paneId === node.id ? s.uiRequest : null));
  const paneRef = useRef<HTMLDivElement>(null);
  const continueRef = useRef(continueInTerminal);
  continueRef.current = continueInTerminal;
  useEffect(() => {
    if (!uiRequest) return;
    useAgentChatStore.setState({ uiRequest: null });
    if (uiRequest.kind === "skills" || uiRequest.kind === "mcp") {
      setIntegrationTab(uiRequest.kind);
      return;
    }
    if (uiRequest.kind === "terminal") {
      continueRef.current(uiRequest.typeAfter);
      return;
    }
    const selector = uiRequest.kind === "picker-model" ? ".ac-pill--model" : uiRequest.kind === "picker-effort" ? ".ac-pill--effort" : ".ac-perm-btn";
    requestAnimationFrame(() => paneRef.current?.querySelector<HTMLButtonElement>(selector)?.click());
  }, [uiRequest?.nonce]);

  return (
    <div
      ref={paneRef}
      className={`ac-pane${dragOver ? " is-drag-over" : ""}`}
      onKeyDown={handlePaneKeyDown}
      onPaste={handlePanePaste}
      onDragOver={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={handleDrop}
      onContextMenu={(e) => {
        // the pane menu, like a terminal's; text boxes and selected text keep the copy/paste menu
        if (e.defaultPrevented) return;
        if ((e.target as HTMLElement).closest("input, textarea, select, [contenteditable='true'], [contenteditable=''], .cm-editor")) return;
        if (window.getSelection()?.toString().trim()) return;
        onContextMenu(e);
      }}
    >
      <div className="terminal-controls" onContextMenu={onContextMenu}>
        {paneHeader}
      </div>

      <div className="ac-toolbar">
        <div className="ac-toolbar-left">
          <CliAgentIcon
            id={agentId}
            icon={catalogTool?.icon}
            mood={AGENT_MOODS[moodStatus]}
            className="w-4 h-4 shrink-0"
          />
          <span className="ac-toolbar-name">{displayName}</span>
          <span className={`ac-status-chip is-${session?.status ?? "starting"}`}>
            {session?.status === "starting" && (
              <>
                <span className="ac-spin"><Loader2 size={10} /></span>
                <span>{t("Iniciando…")}</span>
              </>
            )}
            {session?.status === "ready" && <span>{t("Modo IDE")}</span>}
            {session?.status === "idle" && <span>{t("Modo IDE")}</span>}
            {session?.status === "working" && (
              <>
                <span className="ac-spin"><Loader2 size={10} /></span>
                <span>{t("Trabajando")}</span>
              </>
            )}
            {session?.status === "waiting" && <span>{t("Esperando confirmación")}</span>}
            {session?.status === "error" && <span>{t("Error")}</span>}
            {session?.status === "closed" && <span>{t("Desconectado")}</span>}
          </span>
        </div>

        <div className="ac-toolbar-actions">
          <button type="button" className="ac-toolbar-btn ac-integrations-button"
            title={t("Skills y MCP")} aria-label={t("Skills y MCP")} aria-expanded={!!integrationTab}
            onClick={() => setIntegrationTab(tab => tab ? null : "skills")}><Plug size={14} /></button>
          <button
            type="button"
            className="ac-toolbar-btn"
            title={`${t("Buscar en el chat")} (Ctrl+F)`}
            aria-label={t("Buscar en el chat")}
            onClick={() => {
              if (searchOpen) return closeSearch();
              setSearchOpen(true);
              requestAnimationFrame(() => searchRef.current?.focus());
            }}
          >
            <Search size={13} />
          </button>
          <button
            type="button"
            className="ac-toolbar-btn"
            title={`${t("Retomar conversación")} (/resume)`}
            aria-label={t("Retomar conversación")}
            onClick={() => setResumePicker(resumePickerOpen ? null : node.id)}
          >
            <History size={13} />
          </button>
          <button
            type="button"
            className="ac-toolbar-btn"
            title={t("Nuevo chat (/clear)")}
            aria-label={t("Nuevo chat")}
            onClick={() => void restartSession(node.id, true)}
          >
            <MessageSquarePlus size={13} />
          </button>
          <button
            type="button"
            className="ac-toolbar-btn ac-toolbar-btn--labeled"
            title={t("Abrir esta conversación en una terminal PTY")}
            onClick={() => continueInTerminal()}
          >
            <Terminal size={12} />
            <span>{t("Terminal")}</span>
          </button>
        </div>
      </div>

      {searchOpen && (
        <div className="ac-search-bar">
          <Search size={13} />
          <input
            ref={searchRef}
            value={searchQuery}
            aria-label={t("Buscar en el chat")}
            onChange={(e) => { setSearchQuery(e.target.value); setResultIndex(0); }}
            placeholder={t("Buscar mensajes, archivos o código…")}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Escape" || e.key === "Enter") {
                e.preventDefault();
                e.stopPropagation();
                if (e.key === "Escape") closeSearch();
                else moveMatch(e.shiftKey ? -1 : 1);
              }
            }}
          />
          {needle && (
            <span className="ac-search-count" aria-live="polite">
              {matches.length ? `${index + 1} / ${matches.length}` : t("Sin resultados")}
            </span>
          )}
          <button type="button" disabled={matches.length < 2} onClick={() => moveMatch(-1)}
            aria-label={t("Resultado anterior")} title={t("Resultado anterior") + " (Shift+Enter)"}><ArrowUp size={13} /></button>
          <button type="button" disabled={matches.length < 2} onClick={() => moveMatch(1)}
            aria-label={t("Resultado siguiente")} title={t("Resultado siguiente") + " (Enter)"}><ArrowDown size={13} /></button>
          <button type="button" aria-label={t("Cerrar búsqueda")} onClick={closeSearch}>
            <X size={13} />
          </button>
        </div>
      )}

      {integrationTab && session && (
        <AgentIntegrations tab={integrationTab} session={session} onTab={setIntegrationTab}
          onClose={() => { setIntegrationTab(null); inputRef.current?.focus({ preventScroll: true }); }}
          onInsert={appendDraft}
          onServers={servers => useAgentChatStore.getState().setMcpServers(node.id, servers)} />
      )}

      <div className="ac-body">
        <div ref={scrollRef} className="ac-scroll">
          <div className="ac-transcript">
            {(!session || session.turns.length === 0) && (
              <div className="ac-empty">
                <div className="ac-empty-logo">
                  <CliAgentIcon id={agentId} icon={catalogTool?.icon} className="w-9 h-9" />
                </div>
                <h3>{displayName}</h3>
                <p>
                  {t(
                    "Chat estructurado en modo IDE. Cambia el modelo, el nivel de pensamiento y los permisos abajo en cualquier momento.",
                  )}
                </p>
                <div className="ac-starter-row">
                  {[
                    t("¿De qué va este proyecto?"),
                    t("Revisa los últimos cambios en git"),
                    t("Busca errores o mejoras pendientes"),
                  ].map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      className="ac-starter-chip"
                      onClick={() => void sendPrompt(node.id, prompt)}
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {session?.turns.map((turn, turnIndex) => (
              <AgentChatTurn
                key={turn.id}
                turn={turn}
                paneId={node.id}
                cwd={cwd}
                lastRestored={!!turn.restored && !session.turns[turnIndex + 1]?.restored}
                isMatch={matchIds.has(turn.id)}
                isCurrent={turn.id === currentId}
                search={turn.id === currentId ? needle : ""}
                scrollRef={scrollRef}
                inputRef={inputRef}
                onAppendDraft={appendDraft}
                onPreviewImage={setLightboxImage}
              />
            ))}
          </div>
        </div>

        <ChatTimeline scrollRef={scrollRef} version={turnsVersion} />

        {showScrollDown && (
          <button
            type="button"
            className="ac-scroll-down"
            aria-label={t("Ir al último mensaje")}
            onClick={() => toEnd(true)}
          >
            <ArrowDown size={14} />
          </button>
        )}
      </div>

      {session?.status === "error" && session.statusMessage && (
        <div role="alert" className="ac-session-banner is-error">
          <AlertCircle size={14} />
          <span className="ac-session-banner-msg">{session.statusMessage}</span>
          <button type="button" onClick={() => void restartSession(node.id, false)}>
            <RefreshCw size={12} />
            <span>{t("Reintentar")}</span>
          </button>
          <button type="button" onClick={() => continueInTerminal()}>
            <Terminal size={12} />
            <span>{t("Abrir en terminal")}</span>
          </button>
        </div>
      )}

      {session && session.pendingPermissions.length > 0 && (
        <div className="ac-perm-stack">
          {session.pendingPermissions.map((req) => (
            <AgentPermissionCard
              key={req.requestId}
              request={req}
              onRespond={(reqId, optId, ans) => void respondPermission(node.id, reqId, optId, ans)}
            />
          ))}
        </div>
      )}

      {session && (
        <AgentComposer
          session={session}
          worktreeBranch={node.config.worktreeBranch}
          inputRef={inputRef}
          onDraftChange={(val) => setDraft(node.id, val)}
          onSend={() => void sendPrompt(node.id, session.draft)}
          onStop={() => void stopTurn(node.id)}
          onSetOption={(k, v) => void setOption(node.id, k, v)}
          onCompact={() => void compactSession(node.id)}
          onNewChat={() => void restartSession(node.id, true)}
          onAddAttachments={(items) => addAttachments(node.id, items)}
          onRemoveAttachment={(idOrPath) => removeAttachment(node.id, idOrPath)}
          onPreviewImage={(att) => setLightboxImage(att)}
          onCancelReply={() => setReplyTo(node.id, null)}
          onRemoveQueued={(id) => removeQueued(node.id, id)}
          onEditQueued={(id) => editQueued(node.id, id)}
          onResumeQueue={() => resumeQueue(node.id)}
        />
      )}

      {lightboxImage &&
        lightboxImage.previewUrl &&
        createPortal(
          <div className="ac-lightbox" role="dialog" aria-label={lightboxImage.name} onClick={() => setLightboxImage(null)}>
            <div className="ac-lightbox-inner" onClick={(e) => e.stopPropagation()}>
              <div className="ac-lightbox-bar">
                <span className="ac-lightbox-name">{lightboxImage.name}</span>
                <div className="ac-lightbox-actions">
                  <button
                    type="button"
                    className="ac-lightbox-btn"
                    onClick={() => {
                      if (!lightboxImage.previewUrl) return;
                      void copyImageToClipboard(lightboxImage.previewUrl).then((ok) => {
                        if (ok) {
                          setCopiedImg(true);
                          window.setTimeout(() => setCopiedImg(false), 1800);
                        }
                      });
                    }}
                  >
                    {copiedImg ? <Check size={13} /> : <Copy size={13} />}
                    <span>{copiedImg ? t("Copiada") : t("Copiar imagen")}</span>
                  </button>
                  <button
                    type="button"
                    className="ac-lightbox-btn"
                    aria-label={t("Cerrar")}
                    onClick={() => setLightboxImage(null)}
                  >
                    <X size={14} />
                  </button>
                </div>
              </div>
              <img src={lightboxImage.previewUrl} alt={lightboxImage.name} className="ac-lightbox-img" />
            </div>
          </div>,
          document.body,
        )}
      {resumePickerOpen && session && (
        <AgentResumePicker
          agentId={agentId}
          cwd={session.cwd || cwd}
          customCommand={session.customCommand}
          currentSessionId={session.sessionId}
          onPick={(id) => void resumeStoredSession(node.id, id)}
          onClose={() => {
            setResumePicker(null);
            requestAnimationFrame(() => inputRef.current?.focus());
          }}
        />
      )}
    </div>
  );
};
