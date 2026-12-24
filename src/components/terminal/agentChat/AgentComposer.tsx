/**
 * IDE chat composer:
 * - Auto-growing textarea with `@` workspace file mentions and `/` slash commands / skills
 * - Up/Down prompt history recall when empty
 * - Plan checklist panel & Queued follow-ups cards above composer
 * - Reply-to quote bar & removable file attachment pills
 * - Bottom toolbar: `+` attach, Permission shield picker, Model picker, dynamic Effort/Thinking/Fast/Mode
 *   pickers, circular Context ring, and Send / Stop button
 * - Footer workspace context strip (folder name + git branch)
 */
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  CornerDownRight,
  FileCode2,
  Folder,
  GitBranch,
  ListChecks,
  Loader2,
  Paperclip,
  Pencil,
  Play,
  Plus,
  Square,
  Trash2,
  X,
} from "lucide-react";
import type { AgentAttachmentItem, AgentChatSessionState } from "../../../store/useAgentChatStore";
import { agentChatListFiles, type WorkspaceFileMatch } from "../../../lib/agentChatBridge";
import {
  extractPastedImages,
  filesToAttachments,
  imageBlobToAttachment,
  normalizeAttachment,
  readFallbackClipboardImage,
} from "../../../lib/agentChatImages";
import { pushAppToast } from "../../../lib/toast";
import { MAQUINA_CHAT_COMMANDS, terminalOnlyCommands } from "../../../lib/agentChatCatalog";
import {
  AgentConfigOptionPicker,
  AgentContextRing,
  AgentModelPicker,
  AgentPermissionPicker,
} from "./AgentOptionPickers";
import { t, useLanguage } from "../../../lib/i18n";

interface Props {
  session: AgentChatSessionState;
  worktreeBranch?: string;
  inputRef: React.RefObject<HTMLTextAreaElement | null>;
  onDraftChange: (value: string) => void;
  onSend: () => void;
  onStop: () => void;
  onSetOption: (key: string, value: string) => void;
  onCompact: () => void;
  onNewChat: () => void;
  onAddAttachments: (items: (string | AgentAttachmentItem)[]) => void;
  onRemoveAttachment: (idOrPath: string) => void;
  onPreviewImage: (att: AgentAttachmentItem) => void;
  onCancelReply: () => void;
  onRemoveQueued: (id: string) => void;
  onEditQueued: (id: string) => void;
  onResumeQueue: () => void;
}

type SuggestMode = { kind: "slash"; start: number; query: string } | { kind: "file"; start: number; query: string } | null;

function detectTrigger(text: string, cursor: number): SuggestMode {
  const before = text.slice(0, cursor);
  const slashMatch = /(?:^|\s)\/([^\s/]*)$/.exec(before);
  if (slashMatch) {
    const start = cursor - slashMatch[1].length - 1;
    return { kind: "slash", start, query: slashMatch[1] };
  }
  const atMatch = /(?:^|\s)@([^\s@]*)$/.exec(before);
  if (atMatch) {
    const start = cursor - atMatch[1].length - 1;
    return { kind: "file", start, query: atMatch[1] };
  }
  return null;
}

/** The answer being written changes only the turns; the box needs just what was asked in each one and its plan. */
function sameForComposer(a: AgentChatSessionState, b: AgentChatSessionState): boolean {
  if (a === b) return true;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)] as (keyof AgentChatSessionState)[]);
  for (const key of keys) if (key !== "turns" && a[key] !== b[key]) return false;
  return a.turns === b.turns || (a.turns.length === b.turns.length && a.turns.every((turn, i) => turn.prompt === b.turns[i].prompt && turn.plan === b.turns[i].plan));
}

/** The callbacks act on the pane and on the session's draft, so a new copy of them alone changes nothing. */
export const AgentComposer = React.memo(AgentComposerBox, (a, b) => a.worktreeBranch === b.worktreeBranch && a.inputRef === b.inputRef && sameForComposer(a.session, b.session));

function AgentComposerBox({
  session,
  worktreeBranch,
  inputRef,
  onDraftChange,
  onSend,
  onStop,
  onSetOption,
  onCompact,
  onNewChat,
  onAddAttachments,
  onRemoveAttachment,
  onPreviewImage,
  onCancelReply,
  onRemoveQueued,
  onEditQueued,
  onResumeQueue,
}: Props) {
  useLanguage((s) => s.lang);
  const [cursor, setCursor] = useState(0);
  const [fileMatches, setFileMatches] = useState<WorkspaceFileMatch[]>([]);
  const [activeIndex, setActiveIndex] = useState(0);
  const [historyIdx, setHistoryIdx] = useState(-1);
  const [planOpen, setPlanOpen] = useState(true);
  const [pastingImage, setPastingImage] = useState(false);
  const attachInputRef = useRef<HTMLInputElement>(null);

  const normalizedAttachments = useMemo(
    () => session.attachments.map(normalizeAttachment),
    [session.attachments],
  );
  const imageAttachments = normalizedAttachments.filter((a) => a.isImage);
  const fileAttachments = normalizedAttachments.filter((a) => !a.isImage);

  const handlePaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const pastedFiles = extractPastedImages(e.clipboardData);
    if (pastedFiles.length > 0) {
      e.preventDefault();
      setPastingImage(true);
      try {
        const items = await Promise.all(pastedFiles.map((f) => imageBlobToAttachment(f, f.name || undefined)));
        onAddAttachments(items);
      } catch (err) {
        pushAppToast({
          title: t("No se pudo pegar la imagen"),
          body: String(err).replace(/^Error:\s*/, ""),
          tone: "error",
        });
      } finally {
        setPastingImage(false);
      }
      return;
    }
    const plainText = e.clipboardData?.getData("text/plain") ?? "";
    if (!plainText) {
      const blob = await readFallbackClipboardImage();
      if (blob) {
        e.preventDefault();
        setPastingImage(true);
        try {
          const item = await imageBlobToAttachment(blob);
          onAddAttachments([item]);
        } catch (err) {
          pushAppToast({
            title: t("No se pudo pegar la imagen"),
            body: String(err).replace(/^Error:\s*/, ""),
            tone: "error",
          });
        } finally {
          setPastingImage(false);
        }
      }
    }
  };

  const trigger = useMemo(() => detectTrigger(session.draft, cursor), [session.draft, cursor]);

  const slashMatches = useMemo(() => {
    if (trigger?.kind !== "slash") return [];
    const q = trigger.query.toLowerCase();
    // Maquina's own first, then what the agent takes here, then what only its terminal screen has
    const maquina = new Set(MAQUINA_CHAT_COMMANDS.map((c) => c.name).concat("clear"));
    return [
      ...MAQUINA_CHAT_COMMANDS,
      ...session.slashCommands.filter((c) => !maquina.has(c.name)),
      ...terminalOnlyCommands(session.agentId, session.slashCommands).filter((c) => !maquina.has(c.name)),
    ]
      .filter((c) => !q || c.name.toLowerCase().includes(q) || c.description.toLowerCase().includes(q))
      .slice(0, 40);
  }, [trigger, session.slashCommands, session.agentId]);

  useEffect(() => {
    if (trigger?.kind !== "file") {
      setFileMatches([]);
      return;
    }
    let alive = true;
    const timer = window.setTimeout(() => {
      void agentChatListFiles(session.cwd, trigger.query)
        .then((res) => {
          if (alive) setFileMatches(res.slice(0, 14));
        })
        .catch(() => {
          if (alive) setFileMatches([]);
        });
    }, 60);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [trigger?.kind, trigger?.query, session.cwd]);

  useEffect(() => {
    setActiveIndex(0);
  }, [trigger?.kind, trigger?.query]);

  // Auto-resize textarea smoothly up to 180px
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(180, Math.max(40, el.scrollHeight))}px`;
  }, [session.draft, inputRef]);

  const activePlan = useMemo(() => {
    for (let i = session.turns.length - 1; i >= 0; i--) {
      if (session.turns[i].plan.length > 0) return session.turns[i].plan;
    }
    return [];
  }, [session.turns]);

  const sentHistory = useMemo(
    () => session.turns.map((turn) => turn.prompt).filter(Boolean).reverse(),
    [session.turns],
  );

  const suggestionsCount = trigger?.kind === "slash" ? slashMatches.length : trigger?.kind === "file" ? fileMatches.length : 0;

  const applySuggestion = (idx: number) => {
    if (!trigger) return;
    let insertText = "";
    if (trigger.kind === "slash") {
      const cmd = slashMatches[idx];
      if (!cmd) return;
      insertText = `${cmd.trigger || "/"}${cmd.name} `;
    } else {
      const file = fileMatches[idx];
      if (!file) return;
      insertText = `@${file.relPath} `;
    }
    const next = session.draft.slice(0, trigger.start) + insertText + session.draft.slice(cursor);
    const nextCursor = trigger.start + insertText.length;
    onDraftChange(next);
    setCursor(nextCursor);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(nextCursor, nextCursor);
    });
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (suggestionsCount > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveIndex((i) => (i + 1) % suggestionsCount);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveIndex((i) => (i - 1 + suggestionsCount) % suggestionsCount);
        return;
      }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
        e.preventDefault();
        applySuggestion(activeIndex);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setCursor(0);
        return;
      }
    }

    // Recall previous prompts with Up/Down when input is empty or cycling history
    if (e.key === "ArrowUp" && sentHistory.length > 0 && (session.draft === "" || historyIdx >= 0)) {
      const el = e.currentTarget;
      if (el.selectionStart === 0 && el.selectionEnd === 0) {
        e.preventDefault();
        const nextIdx = Math.min(sentHistory.length - 1, historyIdx + 1);
        setHistoryIdx(nextIdx);
        onDraftChange(sentHistory[nextIdx]);
        return;
      }
    }
    if (e.key === "ArrowDown" && historyIdx >= 0) {
      e.preventDefault();
      const nextIdx = historyIdx - 1;
      setHistoryIdx(nextIdx);
      onDraftChange(nextIdx < 0 ? "" : sentHistory[nextIdx]);
      return;
    }

    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      setHistoryIdx(-1);
      onSend();
    }
  };

  const working = session.status === "working" || session.status === "waiting";
  const canSend = session.draft.trim().length > 0 || session.attachments.length > 0;
  const folderName = session.cwd.split(/[\\/]/).filter(Boolean).pop() || session.cwd;
  const branchLabel = worktreeBranch || session.gitBranch;
  const completedPlanCount = activePlan.filter((p) => p.status === "completed").length;

  return (
    <div className="ac-composer-wrap">
      {activePlan.length > 0 && (
        <div className="ac-plan-panel">
          <button type="button" className="ac-plan-head" onClick={() => setPlanOpen((v) => !v)}>
            <ListChecks size={13} />
            <span>
              {t("Plan")} ({completedPlanCount}/{activePlan.length})
            </span>
            <span className="ac-plan-chev">
              {planOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            </span>
          </button>
          {planOpen && (
            <ul className="ac-plan-list">
              {activePlan.map((entry, idx) => (
                <li key={idx} className={`ac-plan-item is-${entry.status}`}>
                  {entry.status === "completed" ? (
                    <Check size={12} />
                  ) : entry.status === "in_progress" ? (
                    <span className="ac-spin"><Loader2 size={12} /></span>
                  ) : (
                    <Circle size={11} />
                  )}
                  <span>{entry.title}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {session.queuedMessages.length > 0 && (
        <div className="ac-queue-panel">
          <div className="ac-queue-head">
            <span>
              {t("En cola")} ({session.queuedMessages.length})
              {session.queuePaused && ` · ${t("Cola pausada")}`}
            </span>
            {session.queuePaused && session.status === "ready" && (
              <button type="button" className="ac-queue-resume" onClick={onResumeQueue}>
                <Play size={11} />
                <span>{t("Reanudar")}</span>
              </button>
            )}
          </div>
          {session.queuedMessages.map((q) => (
            <div key={q.id} className="ac-queue-item">
              <span className="ac-queue-text">{q.prompt || q.attachments.map(a => a.path.split(/[\\/]/).pop()).join(", ")}</span>
              <div className="ac-queue-actions">
                <button type="button" title={t("Editar")} onClick={() => onEditQueued(q.id)}>
                  <Pencil size={11} />
                </button>
                <button type="button" title={t("Quitar")} onClick={() => onRemoveQueued(q.id)}>
                  <Trash2 size={11} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className={`ac-composer${working ? " is-working" : ""}`}>
        {suggestionsCount > 0 && trigger && (
          <div className="ac-suggest-popover" role="listbox" aria-label={trigger.kind === "slash" ? t("Comandos") : t("Archivos")}>
            {trigger.kind === "slash"
              ? slashMatches.map((cmd, idx) => (
                  <button
                    key={`${cmd.trigger}${cmd.name}`}
                    type="button"
                    role="option"
                    aria-selected={idx === activeIndex}
                    className={`ac-suggest-item${idx === activeIndex ? " is-active" : ""}`}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      applySuggestion(idx);
                    }}
                  >
                    <span className="ac-suggest-name">
                      <code>
                        {cmd.trigger || "/"}
                        {cmd.name}
                      </code>
                      {cmd.argumentHint && <small>{cmd.argumentHint}</small>}
                      {cmd.group === "Solo en la terminal" && <span className="ac-suggest-tag">{t("terminal")}</span>}
                    </span>
                    {cmd.description && <span className="ac-suggest-desc">{cmd.description}</span>}
                  </button>
                ))
              : fileMatches.map((file, idx) => (
                  <button
                    key={file.path}
                    type="button"
                    role="option"
                    aria-selected={idx === activeIndex}
                    className={`ac-suggest-item${idx === activeIndex ? " is-active" : ""}`}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      applySuggestion(idx);
                    }}
                  >
                    <span className="ac-suggest-name">
                      {file.isDir ? <Folder size={12} /> : <FileCode2 size={12} />}
                      <code>{file.relPath}</code>
                    </span>
                  </button>
                ))}
          </div>
        )}

        {session.replyTo && (
          <div className="ac-reply-strip">
            <CornerDownRight size={12} />
            <span className="ac-reply-excerpt">{session.replyTo.excerpt}</span>
            <button type="button" aria-label={t("Cancelar respuesta")} onClick={onCancelReply}>
              <X size={12} />
            </button>
          </div>
        )}

        {(imageAttachments.length > 0 || fileAttachments.length > 0 || pastingImage) && (
          <div className="ac-attachments">
            {imageAttachments.map((att) => (
              <div key={att.id} className="ac-image-thumb">
                <button
                  type="button"
                  className="ac-image-thumb-btn"
                  title={`${att.name} · ${t("Clic para ampliar")}`}
                  onClick={() => onPreviewImage(att)}
                >
                  {att.previewUrl ? (
                    <img src={att.previewUrl} alt={att.name} />
                  ) : (
                    <span className="ac-image-thumb-fallback">
                      <Paperclip size={16} />
                      <span>{att.name}</span>
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  className="ac-image-thumb-remove"
                  aria-label={t("Quitar imagen")}
                  title={t("Quitar imagen")}
                  onClick={() => onRemoveAttachment(att.id)}
                >
                  <X size={11} />
                </button>
              </div>
            ))}
            {pastingImage && (
              <div className="ac-image-thumb is-loading" aria-label={t("Pegando imagen…")}>
                <span className="ac-spin"><Loader2 size={16} /></span>
              </div>
            )}
            {fileAttachments.map((att) => (
              <span key={att.id} className="ac-attach-pill" title={att.path}>
                <Paperclip size={11} />
                <span>{att.name}</span>
                <button type="button" aria-label={t("Quitar adjunto")} onClick={() => onRemoveAttachment(att.id)}>
                  <X size={11} />
                </button>
              </span>
            ))}
          </div>
        )}

        <textarea
          ref={inputRef}
          rows={1}
          value={session.draft}
          className="ac-textarea"
          placeholder={
            working
              ? t("Escribe un seguimiento para ponerlo en cola…")
              : t("Pregunta lo que quieras, @ para mencionar archivos, / para comandos")
          }
          onChange={(e) => {
            setHistoryIdx(-1);
            setCursor(e.target.selectionStart ?? e.target.value.length);
            onDraftChange(e.target.value);
          }}
          onPaste={(e) => void handlePaste(e)}
          onClick={(e) => setCursor(e.currentTarget.selectionStart ?? 0)}
          onKeyUp={(e) => setCursor(e.currentTarget.selectionStart ?? 0)}
          onKeyDown={handleKeyDown}
        />

        <div className="ac-composer-bar">
          <div className="ac-composer-left">
            <input
              ref={attachInputRef}
              type="file"
              multiple
              accept="image/*,*/*"
              hidden
              onChange={(e) => {
                const files = Array.from(e.target.files ?? []);
                e.target.value = "";
                if (!files.length) return;
                void filesToAttachments(files)
                  .then((items) => {
                    if (items.length) onAddAttachments(items);
                  })
                  .catch((err) => {
                    pushAppToast({
                      title: t("No se pudo adjuntar el archivo"),
                      body: String(err).replace(/^Error:\s*/, ""),
                      tone: "error",
                    });
                  });
              }}
            />
            <button
              type="button"
              className="ac-icon-btn"
              title={t("Adjuntar archivos")}
              aria-label={t("Adjuntar archivos")}
              onClick={() => attachInputRef.current?.click()}
            >
              <Plus size={15} />
            </button>
            <AgentPermissionPicker
              modes={session.permissionModes}
              currentMode={session.currentPermissionMode}
              onSelect={(modeId) => onSetOption("permission_mode", modeId)}
            />
          </div>

          <div className="ac-composer-right">
            <AgentModelPicker
              models={session.models}
              currentModel={session.currentModel}
              onSelect={(modelId) => onSetOption("model", modelId)}
            />
            {session.options.map((opt) => (
              <AgentConfigOptionPicker
                key={opt.id}
                option={opt}
                onSelect={(optId, val) => onSetOption(optId, val)}
              />
            ))}
            <AgentContextRing
              usage={session.tokenUsage}
              working={working}
              onCompact={onCompact}
              onNewChat={onNewChat}
            />
            {working && (
              <button
                type="button"
                className="ac-send-btn is-stop"
                title={t("Detener respuesta")}
                aria-label={t("Detener respuesta")}
                onClick={onStop}
              >
                <Square size={12} fill="currentColor" />
              </button>
            )}
            {(!working || canSend) && (
              <button
                type="button"
                className="ac-send-btn"
                disabled={!canSend}
                title={working ? t("Añadir a la cola") : t("Enviar mensaje")}
                aria-label={working ? t("Añadir a la cola") : t("Enviar mensaje")}
                onClick={() => onSend()}
              >
                <ArrowUp size={15} strokeWidth={2.3} />
              </button>
            )}
          </div>
        </div>
      </div>

      <div className="ac-footer-meta">
        <span className="ac-footer-item" title={session.cwd}>
          <Folder size={12} />
          <span>{folderName}</span>
        </span>
        {branchLabel && (
          <span className="ac-footer-item">
            <GitBranch size={12} />
            <span>{branchLabel}</span>
          </span>
        )}
        {session.accountLabel && <span className="ac-footer-item is-muted">{session.accountLabel}</span>}
      </div>
    </div>
  );
}
