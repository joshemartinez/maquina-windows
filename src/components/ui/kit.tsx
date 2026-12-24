import React, { createContext, useContext, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Search, X } from "lucide-react";

/** Shared building blocks so dialogs and buttons look and behave the same everywhere. */

type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";

const BUTTON_STYLES: Record<ButtonVariant, string> = {
  primary: "btn-tint font-medium",
  secondary: "btn-soft font-medium",
  ghost: "text-neutral-400 hover:bg-neutral-900 hover:text-white",
  danger: "bg-[var(--destructive)] text-white hover:brightness-110 font-medium",
};

export const Button = React.forwardRef<
  HTMLButtonElement,
  React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant; size?: "sm" | "md" }
>(({ variant = "secondary", size = "md", className = "", type = "button", ...rest }, ref) => {
  return (
    <button
      ref={ref}
      type={type}
      className={`inline-flex items-center justify-center gap-1.5 rounded-full text-xs cursor-pointer select-none disabled:opacity-40 ${
        size === "sm" ? "h-7 px-3" : "h-8 px-4"
      } ${BUTTON_STYLES[variant]} ${className}`}
      {...rest}
    />
  );
});
Button.displayName = "Button";

export const IconButton = React.forwardRef<
  HTMLButtonElement,
  React.ButtonHTMLAttributes<HTMLButtonElement> & { active?: boolean }
>(({ active, className = "", type = "button", ...rest }, ref) => {
  return (
    <button
      ref={ref}
      type={type}
      className={`inline-flex items-center justify-center w-7 h-7 rounded-lg cursor-pointer ${
        active ? "bg-[var(--tint-soft)] text-[var(--tint)]" : "text-neutral-400 hover:bg-neutral-900 hover:text-white"
      } ${className}`}
      {...rest}
    />
  );
});
IconButton.displayName = "IconButton";

export const Field: React.FC<{ label: string; hint?: string; children: React.ReactNode }> = ({
  label,
  hint,
  children,
}) => (
  <label className="block space-y-1.5">
    <span className="block text-xs text-neutral-400">{label}</span>
    {children}
    {hint && <span className="block text-[11px] text-neutral-500">{hint}</span>}
  </label>
);

export const TextInput = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(
  ({ className = "", ...rest }, ref) => (
    <input
      ref={ref}
      className={`kit-input w-full h-8 rounded-lg bg-neutral-900 border border-transparent px-2.5 text-xs text-white placeholder:text-neutral-500 focus:outline-none ${className}`}
      {...rest}
    />
  )
);
TextInput.displayName = "TextInput";

interface ModalProps {
  title: React.ReactNode;
  onClose: () => void;
  /** Tailwind max-width class, defaults to a compact dialog. */
  width?: string;
  /** When set the dialog is a <form>, so Enter submits. */
  onSubmit?: (e: React.FormEvent) => void;
  footer?: React.ReactNode;
  children: React.ReactNode;
  zIndex?: number;
}

export const Modal: React.FC<ModalProps> = ({
  title,
  onClose,
  width = "max-w-md",
  onSubmit,
  footer,
  children,
  zIndex = 1100,
}) => {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        closeRef.current();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const Shell = (onSubmit ? "form" : "div") as React.ElementType;

  return createPortal(
    <div
      onMouseDown={onClose}
      style={{ zIndex }}
      className="scrim-enter app-scrim fixed inset-0 flex items-center justify-center p-4"
    >
      <Shell
        onMouseDown={(e: React.MouseEvent) => e.stopPropagation()}
        onSubmit={onSubmit}
        role="dialog"
        aria-modal="true"
        aria-label={typeof title === "string" ? title : undefined}
        className={`sheet-enter modal-panel w-full ${width} rounded-2xl bg-neutral-950 shadow-2xl`}
      >
        <div className="flex items-center justify-between gap-3 pl-5 pr-3 pt-4 pb-1">
          <h3 className="text-[15px] font-semibold text-white flex items-center gap-2 min-w-0 truncate">{title}</h3>
          <IconButton onClick={onClose} title="Cerrar (Esc)" aria-label="Cerrar" className="!rounded-full bg-neutral-900">
            <X className="w-3.5 h-3.5" />
          </IconButton>
        </div>
        <div className="px-5 pt-3 pb-5 space-y-4">{children}</div>
        {footer && <div className="flex justify-end gap-2 px-5 pb-5 -mt-1">{footer}</div>}
      </Shell>
    </div>,
    document.body
  );
};

/* ---------- widget chrome ---------- */

/** Thin bar under a window's title for that tool's own controls. */
export const Toolbar: React.FC<{ children: React.ReactNode; className?: string }> = ({ children, className = "" }) => (
  <div
    className={`flex items-center justify-between gap-2 px-2.5 h-10 shrink-0 bg-neutral-950 border-b border-neutral-800 text-xs ${className}`}
  >
    {children}
  </div>
);

/** Ghost control for toolbars: icon only, or icon + short label. */
export const ToolButton = React.forwardRef<
  HTMLButtonElement,
  React.ButtonHTMLAttributes<HTMLButtonElement> & { active?: boolean; icon?: React.ReactNode; mono?: boolean }
>(({ active, icon, mono, className = "", type = "button", children, ...rest }, ref) => {
  return (
    <button
      ref={ref}
      type={type}
      className={`inline-flex items-center justify-center gap-1.5 h-7 rounded-lg whitespace-nowrap cursor-pointer select-none disabled:opacity-40 disabled:cursor-not-allowed ${
        children ? "px-2.5" : "w-7"
      } text-[11px] ${mono ? "font-mono" : ""} ${
        active ? "bg-[var(--tint-soft)] text-[var(--tint)]" : "text-neutral-400 hover:bg-neutral-900 hover:text-white"
      } ${className}`}
      {...rest}
    >
      {icon}
      {children}
    </button>
  );
});
ToolButton.displayName = "ToolButton";

/** Solid action inside a widget (commit, send, run). One per view. */
export const ActionButton = React.forwardRef<
  HTMLButtonElement,
  React.ButtonHTMLAttributes<HTMLButtonElement> & { icon?: React.ReactNode }
>(({ icon, className = "", type = "button", children, ...rest }, ref) => {
  return (
    <button
      ref={ref}
      type={type}
      className={`btn-tint inline-flex items-center justify-center gap-1.5 h-7 px-3.5 rounded-full text-xs font-medium cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${className}`}
      {...rest}
    >
      {icon}
      {children}
    </button>
  );
});
ActionButton.displayName = "ActionButton";

/**
 * Slides a `.seg-thumb` under the container's active child (`[aria-pressed="true"]`, `[aria-selected="true"]`
 * or `[data-active="true"]`): the white pill of an Apple segmented control. Returns the thumb's style.
 */
export function useSlidingThumb(containerRef: React.RefObject<HTMLElement | null>, key: unknown) {
  const [style, setStyle] = useState<React.CSSProperties>({ opacity: 0, width: 0 });
  const placed = useRef(false);
  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const place = () => {
      const active = el.querySelector<HTMLElement>(
        ':scope > [aria-pressed="true"], :scope > [aria-selected="true"], :scope > [data-active="true"]'
      );
      if (!active || !active.offsetWidth) {
        setStyle((s) => (s.opacity === 0 ? s : { ...s, opacity: 0 }));
        return;
      }
      const first = !placed.current;
      placed.current = true;
      setStyle({
        opacity: 1,
        width: active.offsetWidth,
        height: active.offsetHeight,
        top: active.offsetTop,
        bottom: "auto",
        transform: `translateX(${active.offsetLeft}px)`,
        // the first placement appears in place instead of sliding in from the edge
        transition: first ? "none" : undefined,
      });
    };
    place();
    const ro = new ResizeObserver(place);
    ro.observe(el);
    Array.from(el.children).forEach((c) => ro.observe(c));
    return () => ro.disconnect();
  }, [containerRef, key]);
  return style;
}

/** Compact segmented control: one option active at a time, with a pill that slides to it. */
export function Segmented<T extends string>({
  value,
  onChange,
  options,
  className = "",
}: {
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: React.ReactNode; title?: string }[];
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const thumb = useSlidingThumb(ref, `${value}|${options.map((o) => o.value).join(",")}`);
  return (
    <div ref={ref} className={`seg ${className}`}>
      <span className="seg-thumb" style={thumb} aria-hidden="true" />
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          title={o.title}
          aria-pressed={value === o.value}
          onClick={() => onChange(o.value)}
          className="h-6 px-2.5 text-[11px] font-medium cursor-pointer flex items-center gap-1.5"
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export const Divider: React.FC<{ className?: string }> = ({ className = "" }) => {
  return <span className={`w-px h-4 bg-neutral-800 shrink-0 ${className}`} aria-hidden="true" />;
};

/** Quiet inline status (installed, running, error…). */
export const StatusDot: React.FC<{ tone?: "ok" | "warn" | "bad" | "idle" }> = ({ tone = "idle" }) => {
  return (
    <span
      aria-hidden="true"
      className={`inline-block w-1.5 h-1.5 rounded-full shrink-0 ${
        { ok: "bg-emerald-400", warn: "bg-amber-400", bad: "bg-red-400", idle: "bg-neutral-600" }[tone]
      }`}
    />
  );
};

export const EmptyHint: React.FC<{ icon?: React.ReactNode; title: string; children?: React.ReactNode }> = ({
  icon,
  title,
  children,
}) => {
  return (
    <div className="empty-reveal h-full w-full flex flex-col items-center justify-center gap-2 p-6 text-center">
      {icon && <div className="empty-orb">{icon}</div>}
      <p className="text-[13px] font-semibold text-neutral-200">{title}</p>
      {children && <p className="text-[11px] text-neutral-500 max-w-[240px] leading-relaxed">{children}</p>}
    </div>
  );
};

/* ---------- anchored popover ---------- */

// React portals keep context, but not DOM ancestry. Dropdown panels register as
// branches of their containing popover so native outside-click handlers recognize them.
export const PopoverBranches = createContext<Set<HTMLElement> | null>(null);

interface AnchoredPopoverProps {
  /** Rectangle of the control this hangs from; the popover opens centred underneath with a caret. */
  anchor: DOMRect | null;
  label: string;
  onClose: () => void;
  width?: number;
  /** Clicks on this element do not count as outside clicks (it toggles the popover itself). */
  ignoreEl?: Element | null;
  /** When set the content is wrapped in a <form>, so Enter submits. */
  onSubmit?: (e: React.FormEvent) => void;
  zIndex?: number;
  /** "below" (default) opens under the control, "above" over it (for controls at the bottom of the window). */
  placement?: "below" | "above";
  children: React.ReactNode;
}

export const AnchoredPopover: React.FC<AnchoredPopoverProps> = ({
  anchor,
  label,
  onClose,
  width = 308,
  ignoreEl,
  onSubmit,
  zIndex = 1200,
  placement = "below",
  children,
}) => {
  const popRef = useRef<HTMLDivElement>(null);
  const branches = useRef(new Set<HTMLElement>());
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (popRef.current?.contains(target) || ignoreEl?.contains(target) || [...branches.current].some((el) => el.contains(target))) return;
      closeRef.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        // Let the open dropdown handle Escape first, leaving this panel open.
        if (branches.current.size) return;
        e.stopPropagation();
        closeRef.current();
      }
    };
    const onResize = () => closeRef.current();
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onResize);
    };
  }, [ignoreEl]);

  if (!anchor) return null;
  const left = Math.max(8, Math.min(anchor.left + anchor.width / 2 - width / 2, window.innerWidth - width - 8));
  const caretX = Math.max(16, Math.min(anchor.left + anchor.width / 2 - left - 5, width - 26));
  const Shell = (onSubmit ? "form" : "div") as React.ElementType;

  return createPortal(
    <PopoverBranches.Provider value={branches.current}>
    <div
      ref={popRef}
      role="dialog"
      aria-label={label}
      style={{
        left,
        width,
        zIndex,
        ...(placement === "above"
          ? { bottom: window.innerHeight - anchor.top + 8, transformOrigin: "bottom center" }
          : { top: anchor.bottom + 8, transformOrigin: "top center" }),
      }}
      className="surface-enter menu-panel fixed rounded-2xl bg-[var(--popover)] border border-neutral-800 shadow-2xl select-none"
    >
      <span
        aria-hidden="true"
        style={{ left: caretX }}
        className={`absolute w-2.5 h-2.5 rotate-45 bg-[var(--popover)] border-neutral-800 ${
          placement === "above" ? "-bottom-[5px] border-r border-b" : "-top-[5px] border-l border-t"
        }`}
      />
      <Shell onSubmit={onSubmit} className="relative p-3 space-y-3">
        {children}
      </Shell>
    </div>
    </PopoverBranches.Provider>,
    document.body
  );
};

/* ---------- custom dropdown ---------- */

export interface SelectOption {
  value: string;
  label: React.ReactNode;
  /** plain text used for searching and type-ahead (defaults to the label when it is a string) */
  text?: string;
  disabled?: boolean;
  title?: string;
  /** Rows with the same group sit together under a small heading */
  group?: string;
  /** What the closed select shows when this row is chosen (defaults to the label) */
  triggerLabel?: React.ReactNode;
}

interface SelectChange {
  target: { value: string };
  currentTarget: { value: string };
}

export interface SelectProps {
  value: string | number;
  /** Same shape as a native select's handler, so `(e) => set(e.target.value)` keeps working. */
  onChange?: (e: SelectChange) => void;
  /** `<option>` elements, like a native select. */
  children?: React.ReactNode;
  options?: SelectOption[];
  className?: string;
  style?: React.CSSProperties;
  disabled?: boolean;
  title?: string;
  placeholder?: string;
  autoFocus?: boolean;
  /** Width of the list: "trigger" matches the button, "auto" fits the longest option. */
  listWidth?: "trigger" | "auto";
  "aria-label"?: string;
  "data-app-sound"?: "none";
}

const textOf = (node: React.ReactNode): string => {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (React.isValidElement(node)) return textOf((node.props as { children?: React.ReactNode }).children);
  return "";
};

/** Reads `<option>` children (also inside fragments) into plain option data. */
function optionsFromChildren(children: React.ReactNode): SelectOption[] {
  const out: SelectOption[] = [];
  const visit = (nodes: React.ReactNode, group?: string) => {
    React.Children.forEach(nodes, (child) => {
      if (!React.isValidElement(child)) return;
      const props = child.props as {
        value?: string | number;
        children?: React.ReactNode;
        disabled?: boolean;
        title?: string;
        label?: string;
      };
      if (child.type === React.Fragment) {
        visit(props.children, group);
      } else if (child.type === "optgroup") {
        // an <optgroup> becomes a folding heading, like the native list's groups
        visit(props.children, props.label ?? group);
      } else if (child.type === "option") {
        const label = props.children;
        const text = textOf(label);
        out.push({
          value: props.value !== undefined ? String(props.value) : text,
          label,
          text,
          disabled: props.disabled,
          title: props.title,
          ...(group ? { group } : {}),
        });
      }
    });
  };
  visit(children);
  return out;
}

const SEARCH_THRESHOLD = 12;
const LIST_MAX_HEIGHT = 300;

export const Select: React.FC<SelectProps> = ({
  value,
  onChange,
  children,
  options: optionsProp,
  className = "",
  style,
  disabled,
  title,
  placeholder = "Elegir…",
  autoFocus,
  listWidth = "trigger",
  ...rest
}) => {
  const options = useMemo(() => optionsProp ?? optionsFromChildren(children), [optionsProp, children]);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const branches = useContext(PopoverBranches);
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const typeahead = useRef({ text: "", at: 0 });
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(-1);
  const [pos, setPos] = useState<{ left: number; top?: number; bottom?: number; width: number; maxHeight: number } | null>(
    null
  );
  const listId = useId();

  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!open || !panel || !branches) return;
    branches.add(panel);
    return () => { branches.delete(panel); };
  }, [open, branches]);

  const searchable = options.length > SEARCH_THRESHOLD;
  const current = String(value);
  const selected = options.find((o) => o.value === current);

  // Groups can be folded; searching always shows every match
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const matching = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter((o) => (o.text ?? textOf(o.label)).toLowerCase().includes(q));
  }, [options, query]);
  const searching = query.trim() !== "";
  const visible = useMemo(
    () => (searching ? matching : matching.filter((o) => !o.group || !folded.has(o.group))),
    [matching, folded, searching]
  );

  const close = useCallback((refocus = true) => {
    setOpen(false);
    setQuery("");
    if (refocus) triggerRef.current?.focus({ preventScroll: true });
  }, []);

  const choose = (option: SelectOption | undefined) => {
    if (!option || option.disabled) return;
    onChange?.({ target: { value: option.value }, currentTarget: { value: option.value } });
    close();
  };

  const openList = () => {
    const el = triggerRef.current;
    if (!el || disabled) return;
    const rect = el.getBoundingClientRect();
    const below = window.innerHeight - rect.bottom - 12;
    const above = rect.top - 12;
    const placeAbove = below < 180 && above > below;
    const room = Math.max(120, Math.min(LIST_MAX_HEIGHT, placeAbove ? above : below));
    const width = listWidth === "trigger" ? Math.max(rect.width, 140) : Math.max(rect.width, 200);
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    setPos(
      placeAbove
        ? { left, bottom: window.innerHeight - rect.top + 6, width, maxHeight: room }
        : { left, top: rect.bottom + 6, width, maxHeight: room }
    );
    // Only the group holding the current choice starts unfolded: a short list of headings to pick from
    const own = options.find((o) => o.value === current)?.group;
    const start = new Set(options.flatMap((o) => (o.group && o.group !== own ? [o.group] : [])));
    setFolded(start);
    setActive(Math.max(0, options.filter((o) => !o.group || !start.has(o.group)).findIndex((o) => o.value === current)));
    setQuery("");
    setOpen(true);
  };

  // outside click, scroll elsewhere and resize close the list; Escape closes only the list, not the dialog below it
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      close(false);
    };
    const onScroll = (e: Event) => {
      if (panelRef.current?.contains(e.target as Node)) return;
      close(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close();
      }
    };
    const onResize = () => close(false);
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onResize);
    };
  }, [open, close]);

  // move focus into the list so the arrow keys work (React only auto-focuses form controls)
  useEffect(() => {
    if (!open) return;
    (searchable ? searchRef.current : listRef.current)?.focus({ preventScroll: true });
  }, [open, searchable]);

  // keep the highlighted row in view
  useEffect(() => {
    if (!open) return;
    listRef.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: "nearest" });
  }, [open, active, visible.length]);

  const move = (delta: number) => {
    if (!visible.length) return;
    let next = active;
    for (let i = 0; i < visible.length; i++) {
      next = (next + delta + visible.length) % visible.length;
      if (!visible[next].disabled) break;
    }
    setActive(next);
  };

  const onListKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      move(1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      move(-1);
    } else if (e.key === "Home") {
      e.preventDefault();
      setActive(0);
    } else if (e.key === "End") {
      e.preventDefault();
      setActive(visible.length - 1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      choose(visible[active]);
    } else if (e.key === "Tab") {
      close(false);
    } else if (!searchable && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      // type-ahead on short lists
      const now = Date.now();
      const state = typeahead.current;
      state.text = now - state.at > 700 ? e.key.toLowerCase() : state.text + e.key.toLowerCase();
      state.at = now;
      const hit = visible.findIndex((o) => (o.text ?? textOf(o.label)).toLowerCase().startsWith(state.text));
      if (hit >= 0) setActive(hit);
    }
  };

  const onTriggerKeyDown = (e: React.KeyboardEvent) => {
    if (open) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openList();
    }
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-label={rest["aria-label"]}
        data-app-sound={rest["data-app-sound"]}
        title={title}
        disabled={disabled}
        autoFocus={autoFocus}
        style={style}
        onClick={() => (open ? close() : openList())}
        onKeyDown={onTriggerKeyDown}
        className={`kit-select inline-flex items-center justify-between gap-1.5 text-left cursor-pointer select-none disabled:opacity-50 disabled:cursor-not-allowed ${className}`}
      >
        <span className={`truncate min-w-0 flex-1 ${selected ? "" : "opacity-50"}`}>
          {selected ? selected.triggerLabel ?? selected.label : placeholder}
        </span>
        <ChevronDown className={`w-3 h-3 shrink-0 opacity-60 transition-transform ${open ? "rotate-180" : ""}`} />
      </button>

      {open &&
        pos &&
        createPortal(
          <div
            ref={panelRef}
            data-app-sound={rest["data-app-sound"]}
            style={{
              left: pos.left,
              top: pos.top,
              bottom: pos.bottom,
              minWidth: pos.width,
              maxWidth: Math.max(pos.width, 380),
            }}
            className="surface-enter menu-panel fixed z-[1400] rounded-xl bg-[var(--popover)] border border-neutral-800 shadow-2xl text-xs text-neutral-200 select-none overflow-hidden"
            onKeyDown={onListKeyDown}
          >
            {searchable && (
              <div className="flex items-center gap-2 px-2.5 h-8 border-b border-neutral-800">
                <Search className="w-3 h-3 text-neutral-600 shrink-0" />
                <input
                  ref={searchRef}
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value);
                    setActive(0);
                  }}
                  placeholder="Buscar"
                  aria-label="Buscar en la lista"
                  className="flex-1 min-w-0 bg-transparent text-xs text-white focus:outline-none placeholder:text-neutral-600"
                />
              </div>
            )}
            <div
              ref={listRef}
              id={listId}
              role="listbox"
              tabIndex={searchable ? -1 : 0}
              style={{ maxHeight: pos.maxHeight - (searchable ? 32 : 0) }}
              className="overflow-y-auto p-1 outline-none"
              onMouseDown={(e) => {
                // keep focus where it is (search box or list) while clicking rows
                if (e.target === e.currentTarget) e.preventDefault();
              }}
            >
              {matching.length === 0 && <div className="px-2.5 py-3 text-center text-neutral-600">Sin resultados</div>}
              {matching.map((option, position) => {
                const heading = option.group && option.group !== matching[position - 1]?.group ? option.group : null;
                const isFolded = !!option.group && !searching && folded.has(option.group);
                const index = visible.indexOf(option);
                const isSelected = option.value === current;
                const isActive = index === active;
                return (
                  <React.Fragment key={`${option.value}-${position}`}>
                    {heading && (
                      <button
                        type="button"
                        tabIndex={-1}
                        aria-expanded={!isFolded}
                        disabled={searching}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() =>
                          setFolded((prev) => {
                            const next = new Set(prev);
                            if (next.has(heading)) next.delete(heading);
                            else next.add(heading);
                            return next;
                          })
                        }
                        className={`flex w-full items-center gap-1.5 rounded-md px-2.5 py-1 text-left text-[10px] font-medium uppercase tracking-wider text-neutral-500 enabled:hover:bg-neutral-900 enabled:hover:text-neutral-300 enabled:cursor-pointer ${
                          position === 0 ? "" : "mt-1"
                        }`}
                      >
                        <ChevronDown className={`h-3 w-3 shrink-0 transition-transform ${isFolded ? "-rotate-90" : ""} ${searching ? "opacity-30" : ""}`} />
                        {heading}
                      </button>
                    )}
                    {!isFolded && (
                      <div
                        role="option"
                        aria-selected={isSelected}
                        aria-disabled={option.disabled || undefined}
                        data-active={isActive}
                        title={option.title}
                        onMouseMove={() => active !== index && !option.disabled && setActive(index)}
                        onClick={() => choose(option)}
                        className={`flex items-center gap-2 min-h-7 py-1 rounded-lg cursor-pointer ${option.group ? "pl-6 pr-2.5" : "px-2.5"} ${
                          option.disabled
                            ? "opacity-40 cursor-not-allowed"
                            : isActive
                            ? "menu-row-active"
                            : isSelected
                            ? "text-white"
                            : ""
                        }`}
                      >
                        <span className="flex-1 min-w-0 truncate">{option.label}</span>
                        {isSelected && <Check className="w-3 h-3 shrink-0 text-[var(--tint)]" strokeWidth={2.6} />}
                      </div>
                    )}
                  </React.Fragment>
                );
              })}
            </div>
          </div>,
          document.body
        )}
    </>
  );
};

/** Compact dropdown for toolbars and tight rows. */
export const MiniSelect: React.FC<SelectProps> = ({ className = "", ...rest }) => (
  <Select
    className={`h-6 rounded-md border border-transparent bg-neutral-900 px-2 text-[11px] text-neutral-300 hover:text-white hover:bg-[var(--accent)] ${className}`}
    {...rest}
  />
);
