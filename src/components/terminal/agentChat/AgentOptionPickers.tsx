/**
 * Composer option pickers: Model selector (searchable, with older/overflow fold),
 * dynamic Effort / Thinking / Mode / Speed / Fast-mode controls per coding tool, Permission
 * mode shield picker, and circular Context usage ring.
 */
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  MessageSquarePlus,
  Search,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Shrink,
  Sparkles,
  Zap,
} from "lucide-react";
import type {
  AgentConfigOption,
  AgentModelOption,
  AgentPermissionModeOption,
} from "../../../lib/agentChatBridge";
import { formatEffortPill } from "../../../lib/agentChatCatalog";
import { prettyModelName } from "../../../lib/modelPicker";
import { t } from "../../../lib/i18n";

function useDismiss(open: boolean, ref: React.RefObject<HTMLElement | null>, onClose: () => void) {
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open, ref, onClose]);
}

function shortModelLabel(models: AgentModelOption[], currentModel: string): string {
  const found = models.find((m) => m.id === currentModel || m.resolvedModel === currentModel);
  if (found) {
    if (found.id === "default" && found.resolvedModel) return prettyModelName(found.resolvedModel);
    return found.label;
  }
  if (!currentModel || currentModel === "default") return t("Predeterminado");
  return prettyModelName(currentModel);
}

export const AgentModelPicker: React.FC<{
  models: AgentModelOption[];
  currentModel: string;
  disabled?: boolean;
  onSelect: (modelId: string) => void;
}> = ({ models, currentModel, disabled, onSelect }) => {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [showOlder, setShowOlder] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useDismiss(open, wrapRef, () => setOpen(false));
  useEffect(() => {
    if (open) {
      setQuery("");
      requestAnimationFrame(() => searchRef.current?.focus());
    }
  }, [open]);

  const needle = query.trim().toLowerCase();
  const { primary, overflow } = useMemo(() => {
    const filtered = models.filter(
      (m) =>
        !needle ||
        m.label.toLowerCase().includes(needle) ||
        m.id.toLowerCase().includes(needle) ||
        (m.description?.toLowerCase().includes(needle) ?? false),
    );
    if (needle) return { primary: filtered, overflow: [] as AgentModelOption[] };
    return {
      primary: filtered.filter((m) => !m.overflow),
      overflow: filtered.filter((m) => m.overflow),
    };
  }, [models, needle]);

  const label = shortModelLabel(models, currentModel);

  return (
    <div ref={wrapRef} className="ac-picker">
      <button
        type="button"
        className="ac-pill ac-pill--model"
        disabled={disabled || models.length === 0}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={t("Cambiar modelo")}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="ac-pill-label">{label}</span>
        <ChevronDown size={12} className="ac-pill-caret" />
      </button>

      {open && (
        <div className="ac-popover ac-popover--models" role="listbox" aria-label={t("Seleccionar modelo")}>
          {models.length >= 6 && (
            <div className="ac-popover-search">
              <Search size={13} />
              <input
                ref={searchRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t("Buscar modelos…")}
                aria-label={t("Buscar modelos")}
              />
            </div>
          )}
          <div className="ac-popover-list">
            {primary.map((m) => {
              const selected = m.id === currentModel || (currentModel === "default" && m.isDefault);
              return (
                <button
                  key={m.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={`ac-popover-item${selected ? " is-selected" : ""}`}
                  onClick={() => {
                    onSelect(m.id);
                    setOpen(false);
                  }}
                >
                  <div className="ac-popover-item-main">
                    <span className="ac-popover-item-title">
                      {m.label}
                      {m.isDefault && <span className="ac-badge-default">{t("Defecto")}</span>}
                    </span>
                    {m.description && <span className="ac-popover-item-desc">{m.description}</span>}
                  </div>
                  {selected && <Check size={13} className="ac-popover-check" />}
                </button>
              );
            })}
            {overflow.length > 0 && (
              <>
                <button
                  type="button"
                  className="ac-popover-fold"
                  onClick={() => setShowOlder((v) => !v)}
                >
                  <ChevronRight size={12} className={showOlder ? "rotate-90 transition-transform" : "transition-transform"} />
                  <span>{t("Otros modelos")} ({overflow.length})</span>
                </button>
                {showOlder &&
                  overflow.map((m) => {
                    const selected = m.id === currentModel;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        className={`ac-popover-item${selected ? " is-selected" : ""}`}
                        onClick={() => {
                          onSelect(m.id);
                          setOpen(false);
                        }}
                      >
                        <div className="ac-popover-item-main">
                          <span className="ac-popover-item-title">{m.label}</span>
                          {m.description && <span className="ac-popover-item-desc">{m.description}</span>}
                        </div>
                        {selected && <Check size={13} className="ac-popover-check" />}
                      </button>
                    );
                  })}
              </>
            )}
            {primary.length === 0 && overflow.length === 0 && (
              <div className="ac-popover-empty">{t("Sin modelos coincidentes")}</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export const AgentConfigOptionPicker: React.FC<{
  option: AgentConfigOption;
  disabled?: boolean;
  onSelect: (optionId: string, value: string) => void;
}> = ({ option, disabled, onSelect }) => {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  useDismiss(open, wrapRef, () => setOpen(false));

  if (option.kind === "boolean" || option.category === "toggle") {
    const active = option.currentValue === "true";
    return (
      <button
        type="button"
        className={`ac-pill ac-pill--toggle${active ? " is-active" : ""}`}
        disabled={disabled}
        aria-pressed={active}
        title={option.label}
        onClick={() => onSelect(option.id, active ? "false" : "true")}
      >
        <Zap size={12} />
        <span>{option.id === "fastMode" ? "Fast" : option.label}</span>
      </button>
    );
  }

  if (option.choices.length === 0) return null;

  const currentChoice = option.choices.find((c) => c.value === option.currentValue);
  const displayValue =
    option.category === "thought_level"
      ? formatEffortPill(option.currentValue || "default")
      : currentChoice?.label || option.currentValue || option.label;

  return (
    <div ref={wrapRef} className="ac-picker">
      <button
        type="button"
        className={`ac-pill ac-pill--option${option.category === "thought_level" ? " ac-pill--effort" : ""}`}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={`${option.label}: ${currentChoice?.label ?? option.currentValue}`}
        onClick={() => setOpen((v) => !v)}
      >
        {option.category === "speed" && <Zap size={11} />}
        {option.category === "mode" && <Sparkles size={11} />}
        <span className="ac-pill-label">{displayValue}</span>
        <ChevronDown size={11} className="ac-pill-caret" />
      </button>

      {open && (
        <div className="ac-popover ac-popover--compact" role="listbox" aria-label={option.label}>
          <div className="ac-popover-heading">{option.label}</div>
          <div className="ac-popover-list">
            {option.choices.map((ch) => {
              const selected = ch.value === option.currentValue;
              return (
                <button
                  key={ch.value}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={`ac-popover-item${selected ? " is-selected" : ""}`}
                  onClick={() => {
                    onSelect(option.id, ch.value);
                    setOpen(false);
                  }}
                >
                  <div className="ac-popover-item-main">
                    <span className="ac-popover-item-title">{ch.label}</span>
                    {ch.description && <span className="ac-popover-item-desc">{ch.description}</span>}
                  </div>
                  {selected && <Check size={13} className="ac-popover-check" />}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};

export const AgentPermissionPicker: React.FC<{
  modes: AgentPermissionModeOption[];
  currentMode: string;
  disabled?: boolean;
  onSelect: (modeId: string) => void;
}> = ({ modes, currentMode, disabled, onSelect }) => {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  useDismiss(open, wrapRef, () => setOpen(false));

  if (modes.length === 0) return null;
  const active = modes.find((m) => m.id === currentMode) ?? modes[0];
  const isFull = active.id === "full";
  const isAuto = active.id === "auto" || active.id === "accept-edits";

  return (
    <div ref={wrapRef} className="ac-picker">
      <button
        type="button"
        className={`ac-icon-btn ac-perm-btn${isFull ? " is-danger" : isAuto ? " is-auto" : active.id === "plan" ? " is-plan" : ""}`}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`${t("Permisos")}: ${active.label}`}
        title={`${t("Permisos")}: ${active.label} — ${active.description}`}
        onClick={() => setOpen((v) => !v)}
      >
        {isFull ? <ShieldAlert size={14} /> : isAuto ? <ShieldCheck size={14} /> : <Shield size={14} />}
      </button>

      {open && (
        <div className="ac-popover ac-popover--left ac-popover--perms" role="listbox" aria-label={t("Modo de permisos")}>
          <div className="ac-popover-heading">{t("Modo de permisos")}</div>
          <div className="ac-popover-list">
            {modes.map((m) => {
              const selected = m.id === active.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={`ac-popover-item${selected ? " is-selected" : ""}${m.id === "full" ? " is-danger" : ""}`}
                  onClick={() => {
                    onSelect(m.id);
                    setOpen(false);
                  }}
                >
                  <div className="ac-popover-item-main">
                    <span className="ac-popover-item-title">{m.label}</span>
                    <span className="ac-popover-item-desc">{m.description}</span>
                  </div>
                  {selected && <Check size={13} className="ac-popover-check" />}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};

const formatTokens = (n: number) =>
  n >= 1e6 ? `${(n / 1e6).toFixed(1).replace(/\.0$/, "")}M` : n >= 1e3 ? `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1).replace(/\.0$/, "")}K` : String(n);

export const AgentContextRing: React.FC<{
  usage: { used: number; window: number; input: number; output: number; compactAt?: number } | null;
  working: boolean;
  onCompact: () => void;
  onNewChat: () => void;
}> = ({ usage, working, onCompact, onNewChat }) => {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  useDismiss(open, wrapRef, () => setOpen(false));

  const pct = usage && usage.window > 0 ? Math.min(100, Math.round((usage.used / usage.window) * 100)) : 0;
  const radius = 6.5;
  const circ = 2 * Math.PI * radius;
  const offset = circ * (1 - pct / 100);
  // the CLI may compact well before the window ends: warn against that point, not the window
  const limit = usage?.compactAt && usage.compactAt < usage.window ? usage.compactAt : usage?.window ?? 0;
  const nearLimit = usage && limit > 0 ? usage.used / limit : 0;
  const tone = nearLimit >= 0.9 ? "is-danger" : nearLimit >= 0.7 ? "is-warn" : "";
  const compactNote = usage?.compactAt ? ` · ${t("se compacta a los {n}", { n: formatTokens(usage.compactAt) })}` : "";
  const compactPct = usage?.compactAt && usage.window > 0 ? Math.min(100, (usage.compactAt / usage.window) * 100) : null;

  return (
    <div ref={wrapRef} className="ac-picker">
      <button
        type="button"
        className={`ac-context-ring ${tone}`}
        aria-label={usage ? `${t("Contexto")}: ${pct}%` : t("Contexto de sesión")}
        title={usage ? `${formatTokens(usage.used)} / ${formatTokens(usage.window)} (${pct}%)${compactNote}` : t("Contexto de sesión")}
        onClick={() => setOpen((v) => !v)}
      >
        <svg width={18} height={18} viewBox="0 0 18 18" aria-hidden="true">
          <circle cx="9" cy="9" r={radius} fill="none" stroke="currentColor" strokeOpacity="0.2" strokeWidth="2.1" />
          <circle
            cx="9"
            cy="9"
            r={radius}
            fill="none"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeDasharray={circ}
            strokeDashoffset={offset}
            strokeLinecap="round"
            transform="rotate(-90 9 9)"
          />
        </svg>
      </button>

      {open && (
        <div className="ac-popover ac-popover--context" role="dialog" aria-label={t("Uso de contexto")}>
          <div className="ac-context-head">
            <span>{t("Ventana de contexto")}</span>
            <strong>{pct}%</strong>
          </div>
          <div className="ac-context-bar">
            <span className={tone} style={{ width: `${pct}%` }} />
            {compactPct !== null && <i className="ac-context-compact-mark" style={{ left: `${compactPct}%` }} title={t("Aquí se compacta la conversación")} />}
          </div>
          <p className="ac-context-meta">
            {usage
              ? `${formatTokens(usage.used)} / ${formatTokens(usage.window)}${compactNote}`
              : t("Se medirá tras la primera respuesta")}
          </p>
          <div className="ac-context-actions">
            <button
              type="button"
              disabled={working}
              className="ac-popover-item"
              onClick={() => {
                setOpen(false);
                onCompact();
              }}
            >
              <Shrink size={13} />
              <span>{t("Compactar contexto")}</span>
            </button>
            <button
              type="button"
              disabled={working}
              className="ac-popover-item"
              onClick={() => {
                setOpen(false);
                onNewChat();
              }}
            >
              <MessageSquarePlus size={13} />
              <span>{t("Empezar nuevo chat")}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
