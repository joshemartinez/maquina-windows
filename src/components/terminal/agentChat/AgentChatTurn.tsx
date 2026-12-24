/**
 * One exchange of the IDE chat: what the user asked, the agent's activity and answer, and the files it changed.
 *
 * While an agent answers, its text arrives in many small pieces and each one updates the conversation. A turn is drawn
 * again only when it changes itself, so the length of the conversation does not matter.
 */
import React from "react";
import { AlertCircle, ArrowUp, BellRing, History, Loader2, Pencil, Reply, Square } from "lucide-react";
import { useAgentChatStore, type AgentAttachmentItem, type AgentChatTurn as Turn, type TurnItem } from "../../../store/useAgentChatStore";
import { normalizeAttachment } from "../../../lib/agentChatImages";
import { CopyButton } from "../../ui/CopyButton";
import { RichText } from "../../bots/RichText";
import { AgentActivityBlock } from "./AgentActivityBlock";
import { AgentChangedFilesCard } from "./AgentChangedFilesCard";
import { t, useLanguage } from "../../../lib/i18n";

interface Props {
  turn: Turn;
  paneId: string;
  cwd: string;
  /** the last turn of a conversation that was taken up again: a line separates it from the new ones */
  lastRestored: boolean;
  isMatch: boolean;
  isCurrent: boolean;
  /** what is being searched for, only for the turn the search is on */
  search: string;
  scrollRef: React.RefObject<HTMLDivElement | null>;
  inputRef: React.RefObject<HTMLTextAreaElement | null>;
  onAppendDraft: (text: string) => void;
  onPreviewImage: (image: AgentAttachmentItem) => void;
}

const store = () => useAgentChatStore.getState();

/** Splits a turn's ordered items into interleaved activity runs (thinking+tools) and prose text blocks. */
function segmentTurnItems(items: TurnItem[]): Array<{ kind: "activity"; items: TurnItem[] } | { kind: "text"; id: string; text: string }> {
  const out: Array<{ kind: "activity"; items: TurnItem[] } | { kind: "text"; id: string; text: string }> = [];
  let buf: TurnItem[] = [];
  const flush = () => {
    if (buf.length > 0) {
      out.push({ kind: "activity", items: buf });
      buf = [];
    }
  };
  for (const item of items) {
    if (item.kind === "text") {
      if (!item.text.trim() && buf.length > 0) continue;
      flush();
      out.push({ kind: "text", id: item.id, text: item.text });
    } else {
      buf.push(item);
    }
  }
  flush();
  return out;
}

// one formatter for all: making it anew each time was the costliest part of drawing a long conversation
const CLOCK = new Intl.DateTimeFormat([], { hour: "2-digit", minute: "2-digit" });

function formatTime(ts: number): string {
  try {
    return CLOCK.format(ts);
  } catch {
    return "";
  }
}

function formatDuration(ms?: number): string {
  if (!ms || ms < 1000) return "";
  const secs = Math.round(ms / 1000);
  if (secs < 60) return `${secs}s`;
  return `${Math.floor(secs / 60)}m ${secs % 60}s`;
}

export const AgentChatTurn = React.memo(function AgentChatTurn({
  turn, paneId, cwd, lastRestored, isMatch, isCurrent, search, scrollRef, inputRef, onAppendDraft, onPreviewImage,
}: Props) {
  useLanguage((s) => s.lang);
  const segments = segmentTurnItems(turn.items);
  const fullReplyText = turn.items
    .filter((it): it is { kind: "text"; id: string; text: string } => it.kind === "text")
    .map((it) => it.text)
    .join("\n\n")
    .trim();

  return (
    <>
      <article
        className={`ac-turn${isMatch ? " is-search-match" : ""}${isCurrent ? " is-search-current" : ""}${turn.restored ? " is-restored" : ""}${turn.local ? " is-local" : ""}`}
        data-chat-msg={turn.id}
        data-chat-user={turn.prompt}
        data-chat-reply={fullReplyText.slice(0, 120)}
      >
        {turn.notice && <div className="ac-auto-notice" role="note"><BellRing size={12} aria-hidden="true" /><span>{turn.notice}</span></div>}
        {(turn.prompt || turn.attachments.length > 0) && (() => {
          const turnAtts = turn.attachments.map(normalizeAttachment);
          const turnImgs = turnAtts.filter((a) => a.isImage);
          const turnFiles = turnAtts.filter((a) => !a.isImage);
          return (
            <div className="ac-user-row">
              <div className="ac-user-bubble">
                {turnImgs.length > 0 && (
                  <div className="ac-user-images">
                    {turnImgs.map((img) => (
                      <button
                        key={img.id}
                        type="button"
                        className="ac-user-image-thumb"
                        title={img.name}
                        onClick={() => img.previewUrl && onPreviewImage(img)}
                      >
                        {img.previewUrl ? (
                          <img src={img.previewUrl} alt={img.name} />
                        ) : (
                          <span className="ac-user-file-chip">{img.name}</span>
                        )}
                      </button>
                    ))}
                  </div>
                )}
                {turn.replyQuote && <blockquote className="ac-user-quote">{turn.replyQuote}</blockquote>}
                {turn.prompt && <p className="ac-user-text">{turn.prompt}</p>}
                {turnFiles.length > 0 && (
                  <div className="ac-user-files">
                    {turnFiles.map((f) => (
                      <span key={f.id} className="ac-user-file-chip">
                        {f.name}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>
          );
        })()}

        <div className="ac-assistant-col">
          {segments.map((seg, si) =>
            seg.kind === "activity" ? (
              <AgentActivityBlock
                key={`act-${si}`}
                items={seg.items}
                receipts={si === 0 ? turn.receipts : undefined}
                isTurnRunning={turn.status === "running"}
              />
            ) : (
              <div key={seg.id} className="ac-prose prose">
                <RichText text={seg.text} />
              </div>
            ),
          )}

          {segments.length === 0 && turn.receipts.length > 0 && (
            <AgentActivityBlock items={[]} receipts={turn.receipts} isTurnRunning={turn.status === "running"} />
          )}

          {turn.status === "running" && (
            <div className="ac-live-row">
              <span className="ac-spin"><Loader2 size={13} /></span>
              <span>{t("Generando respuesta…")}</span>
              <button type="button" className="ac-live-stop" onClick={() => void store().stopTurn(paneId)}>
                <Square size={10} fill="currentColor" />
                <span>{t("Detener")}</span>
              </button>
            </div>
          )}

          {turn.error && (
            <div role="alert" className="ac-turn-error">
              <AlertCircle size={14} />
              <span>{turn.error}</span>
            </div>
          )}

          {turn.status !== "running" && (
            <div className="ac-turn-footer">
              {fullReplyText && <CopyButton text={fullReplyText} label={t("Copiar respuesta")} />}
              <button
                type="button"
                className="ac-turn-action"
                title={t("Responder citando este mensaje")}
                onClick={() => {
                  store().setReplyTo(paneId, {
                    turnId: turn.id,
                    excerpt: (fullReplyText || turn.prompt).slice(0, 180),
                  });
                  inputRef.current?.focus();
                }}
              >
                <Reply size={13} />
              </button>
              {(turn.prompt || turn.attachments.length > 0) && (
                <button type="button" className="ac-turn-action ac-reuse"
                  title={t("Editar como mensaje nuevo")} aria-label={t("Editar como mensaje nuevo")}
                  onClick={() => {
                    if (turn.attachments.length) store().addAttachments(paneId, turn.attachments);
                    if (turn.replyQuote && !store().sessions[paneId]?.replyTo) {
                      store().setReplyTo(paneId, { turnId: turn.id, excerpt: turn.replyQuote });
                    }
                    onAppendDraft(turn.prompt);
                  }}>
                  <Pencil size={13} />
                </button>
              )}
              <button
                type="button"
                className="ac-turn-action"
                title={t("Subir al inicio")}
                onClick={() => scrollRef.current?.scrollTo({ top: 0, behavior: "smooth" })}
              >
                <ArrowUp size={13} />
              </button>
              <span className="ac-turn-time">
                {formatTime(turn.createdAt)}
                {formatDuration(turn.durationMs) ? ` · ${formatDuration(turn.durationMs)}` : ""}
              </span>
            </div>
          )}

          {turn.changedFiles.length > 0 && (
            <AgentChangedFilesCard files={turn.changedFiles} cwd={cwd} paneId={paneId}
              reviewedPaths={turn.reviewedPaths}
              search={search}
              onReview={path => store().toggleReviewed(paneId, turn.id, path)}
              onComment={onAppendDraft} />
          )}
        </div>
      </article>
      {lastRestored && (
        <div className="ac-restored-divider" role="separator">
          <History size={11} />
          <span>{t("Conversación retomada: lo nuevo sigue aquí")}</span>
        </div>
      )}
    </>
  );
});
