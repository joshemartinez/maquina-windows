/**
 * `/resume` for the IDE chat: lists the agent's saved conversations in this folder (from the
 * terminal and from the IDE chat alike), filters them as you type and continues the chosen one
 * in the same pane. Arrow keys move, Enter opens, Escape closes.
 */
import React, { useEffect, useMemo, useRef, useState } from "react";
import { History, Loader2, Search, X } from "lucide-react";
import { agentChatListSessions, type StoredAgentSession } from "../../../lib/agentChatBridge";
import { ideAgentDisplayName } from "../../../lib/agentChatCatalog";
import { t } from "../../../lib/i18n";

interface Props {
  agentId: string;
  cwd: string;
  customCommand?: string;
  currentSessionId?: string;
  onPick: (sessionId: string) => void;
  onClose: () => void;
}

/** «hace 5 min», «ayer 14:20», «3 dic»… short enough for one row. */
export function relativeSessionTime(ms: number, now = Date.now()): string {
  if (!ms) return "";
  const diff = Math.max(0, now - ms);
  const min = Math.round(diff / 60_000);
  if (min < 1) return t("ahora");
  if (min < 60) return t("hace {n} min", { n: min });
  const hours = Math.round(min / 60);
  const date = new Date(ms);
  const today = new Date(now);
  const time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (date.toDateString() === today.toDateString()) return t("hace {n} h", { n: hours });
  const yesterday = new Date(now - 86_400_000);
  if (date.toDateString() === yesterday.toDateString()) return `${t("ayer")} ${time}`;
  return date.toLocaleDateString([], { day: "numeric", month: "short", ...(date.getFullYear() !== today.getFullYear() ? { year: "numeric" } : {}) });
}

export function AgentResumePicker({ agentId, cwd, customCommand, currentSessionId, onPick, onClose }: Props) {
  const [sessions, setSessions] = useState<StoredAgentSession[] | null>(null);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let alive = true;
    setSessions(null);
    setError("");
    agentChatListSessions(agentId, cwd, customCommand)
      .then((found) => {
        if (alive) setSessions(found);
      })
      .catch((err) => {
        if (!alive) return;
        setSessions([]);
        setError(String(err).replace(/^Error:\s*/, ""));
      });
    return () => {
      alive = false;
    };
  }, [agentId, cwd, customCommand]);

  useEffect(() => {
    requestAnimationFrame(() => inputRef.current?.focus());
  }, []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = sessions ?? [];
    return q ? list.filter((s) => s.title.toLowerCase().includes(q) || s.id.toLowerCase().startsWith(q)) : list;
  }, [sessions, query]);

  useEffect(() => setActive(0), [query, sessions]);

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-resume-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => Math.min(filtered.length - 1, i + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => Math.max(0, i - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const pick = filtered[active];
      if (pick) onPick(pick.id);
    }
  };

  const name = ideAgentDisplayName(agentId);

  return (
    <div className="ac-resume-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="ac-resume" role="dialog" aria-label={t("Retomar conversación")} onKeyDown={onKeyDown}>
        <div className="ac-resume-head">
          <History size={14} />
          <span className="ac-resume-title">{t("Retomar conversación de {agent}", { agent: name })}</span>
          <button type="button" className="ac-toolbar-btn" aria-label={t("Cerrar")} onClick={onClose}>
            <X size={13} />
          </button>
        </div>
        <label className="ac-resume-search">
          <Search size={13} />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("Buscar por título")}
            spellCheck={false}
          />
        </label>
        <div ref={listRef} className="ac-resume-list" role="listbox">
          {sessions === null ? (
            <div className="ac-resume-state">
              <span className="ac-spin"><Loader2 size={14} /></span>
              {t("Buscando conversaciones…")}
            </div>
          ) : error ? (
            <div className="ac-resume-state is-error">{error}</div>
          ) : filtered.length === 0 ? (
            <div className="ac-resume-state">
              {query ? t("Ninguna conversación coincide.") : t("No hay conversaciones guardadas de {agent} en esta carpeta.", { agent: name })}
            </div>
          ) : (
            filtered.map((s, i) => {
              const current = s.id === currentSessionId;
              return (
                <button
                  key={s.id}
                  type="button"
                  role="option"
                  aria-selected={i === active}
                  data-resume-index={i}
                  className={`ac-resume-item${i === active ? " is-active" : ""}`}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => onPick(s.id)}
                >
                  <span className="ac-resume-item-title">{s.title}</span>
                  <span className="ac-resume-item-meta">
                    {current && <span className="ac-resume-badge is-current">{t("Actual")}</span>}
                    {s.origin && (
                      <span className="ac-resume-badge">{s.origin === "ide" ? t("Modo IDE") : t("Terminal")}</span>
                    )}
                    <span>{relativeSessionTime(s.updatedAt)}</span>
                  </span>
                </button>
              );
            })
          )}
        </div>
        <div className="ac-resume-foot">{t("↑↓ para elegir · Enter para abrir · Esc para cerrar")}</div>
      </div>
    </div>
  );
}
