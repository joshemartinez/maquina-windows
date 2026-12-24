import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type MutableRefObject,
} from "react";
import { createPortal } from "react-dom";
import { instantMotion } from "../../lib/instantMotion";

import "./Dock.css";

export type DockSide = "bottom" | "top" | "left" | "right";

export interface DockMenuItem {
  label?: string;
  onClick?: () => void;
  icon?: ReactNode;
  checked?: boolean;
  disabled?: boolean;
  /** a destructive action (delete…): red text, and red instead of the accent when highlighted */
  danger?: boolean;
  shortcut?: string;
  items?: DockMenuItem[];
  separator?: boolean;
  immediate?: boolean;
}

export interface DockItemData {
  /** Stable name, so a saved order survives items being added or removed */
  id?: string;
  icon?: ReactNode;
  label?: string;
  onClick?: () => void;
  preserveFocus?: boolean;
  className?: string;
  /** An open app: shown with a dot. */
  active?: boolean;
  /** A number, text, or `true` for a plain dot. */
  badge?: number | string | boolean;
  menu?: DockMenuItem[];
  /** Right click: lets the owner show its own panel instead of a menu. Receives the button's rectangle. */
  onContextMenu?: (anchor: DOMRect) => void;
  separator?: boolean;
  /** Stays still while rearranging: it does not wobble and cannot be dragged, but it can still be clicked */
  fixed?: boolean;
}

export interface DockProps {
  items?: DockItemData[];
  /**
   * Turns on rearranging: hold an item and the dock wobbles; drag to move one. Called with the positions (in `items`)
   * of the item that moved and of the one it now sits on; the owner decides how the order is kept.
   */
  onReorder?: (from: number, to: number) => void;
  /** Called when the rearranging mode (the wobble) starts or ends */
  onEditingChange?: (editing: boolean) => void;
  position?: DockSide;
  theme?: "dark" | "light";
  baseItemSize?: number;
  magnification?: number;
  distance?: number;
  panelHeight?: number;
  gap?: number;
  roundness?: number;
  spring?: { mass?: number; stiffness?: number; damping?: number };
  bounce?: boolean;
  autoHide?: boolean;
  tiles?: boolean;
  showLabels?: boolean;
  showIndicators?: boolean;
  showBadges?: boolean;
  badgeColor?: string;
  accentColor?: string;
  className?: string;
  style?: CSSProperties;
}

type Tokens = Record<string, string>;
type Point = { x: number; y: number };
type Edge = { left: number; right: number; top: number };

const SIDES: DockSide[] = ["bottom", "top", "left", "right"];
const EDGE = 12;
const HOP = 0.4;
const HOP_TIME = 0.38;
const HOLD_TIME = 220;
const TAIL = 9;
const TAIL_HALF = 9;
const MENU_RADIUS = 10;
const MENU_GAP = 8;
const MARGIN = 8;
const POP = "cubic-bezier(0.2, 1.25, 0.4, 1)";

const THEMES: Record<"dark" | "light", Tokens> = {
  dark: {
    "--dock-panel": "rgba(38, 35, 46, 0.66)",
    "--dock-panel-edge": "rgba(255, 255, 255, 0.08)",
    "--dock-panel-highlight": "rgba(255, 255, 255, 0.07)",
    "--dock-panel-shadow": "0 22px 44px -20px rgba(0, 0, 0, 0.8), 0 6px 16px -8px rgba(0, 0, 0, 0.5)",
    "--dock-tile": "linear-gradient(180deg, #3a3644 0%, #27242f 100%)",
    "--dock-tile-edge": "rgba(255, 255, 255, 0.07)",
    "--dock-tile-highlight": "rgba(255, 255, 255, 0.12)",
    "--dock-tile-shadow": "0 4px 10px -4px rgba(0, 0, 0, 0.7)",
    "--dock-ink": "#f4f4f5",
    "--dock-label": "#2a2731",
    "--dock-label-ink": "#f4f4f5",
    "--dock-dot": "rgba(255, 255, 255, 0.72)",
    "--dock-separator": "rgba(255, 255, 255, 0.12)",
    "--dock-press": "brightness(0.75)",
    "--dock-menu": "rgba(40, 37, 47, 0.8)",
    "--dock-menu-edge": "rgba(255, 255, 255, 0.13)",
    "--dock-menu-ink": "#f4f4f5",
    "--dock-menu-muted": "rgba(244, 244, 245, 0.42)",
    "--dock-menu-separator": "rgba(255, 255, 255, 0.1)",
    "--dock-menu-shadow": "0 18px 40px -12px rgba(0, 0, 0, 0.65), 0 3px 10px rgba(0, 0, 0, 0.3)",
  },
  light: {
    "--dock-panel": "rgba(240, 240, 243, 0.8)",
    "--dock-panel-edge": "rgba(24, 24, 27, 0.07)",
    "--dock-panel-highlight": "rgba(255, 255, 255, 0.95)",
    "--dock-panel-shadow": "0 22px 44px -22px rgba(24, 24, 27, 0.3), 0 6px 16px -10px rgba(24, 24, 27, 0.16)",
    "--dock-tile": "linear-gradient(180deg, #ffffff 0%, #f6f6f8 100%)",
    "--dock-tile-edge": "rgba(24, 24, 27, 0.08)",
    "--dock-tile-highlight": "rgba(255, 255, 255, 1)",
    "--dock-tile-shadow": "0 4px 10px -5px rgba(24, 24, 27, 0.25)",
    "--dock-ink": "#27272a",
    "--dock-label": "#ffffff",
    "--dock-label-ink": "#18181b",
    "--dock-dot": "rgba(24, 24, 27, 0.55)",
    "--dock-separator": "rgba(24, 24, 27, 0.12)",
    "--dock-press": "brightness(0.9)",
    "--dock-menu": "rgba(248, 248, 250, 0.86)",
    "--dock-menu-edge": "rgba(24, 24, 27, 0.1)",
    "--dock-menu-ink": "#18181b",
    "--dock-menu-muted": "rgba(24, 24, 27, 0.4)",
    "--dock-menu-separator": "rgba(24, 24, 27, 0.1)",
    "--dock-menu-shadow": "0 18px 40px -14px rgba(24, 24, 27, 0.3), 0 3px 10px rgba(24, 24, 27, 0.1)",
  },
};

/** `--dock-*` tokens bound to the active app theme, so the dock and every menu built on it match the chosen palette */
export const APP_DOCK_STYLE = {
  "--dock-panel": "color-mix(in srgb, var(--card) 68%, transparent)",
  "--dock-panel-edge": "var(--border)",
  "--dock-panel-highlight": "color-mix(in srgb, #ffffff 8%, transparent)",
  "--dock-panel-shadow": "var(--shadow-lg)",
  "--dock-ink": "var(--muted-foreground)",
  "--dock-dot": "var(--muted-foreground)",
  "--dock-separator": "var(--border)",
  "--dock-label": "var(--popover)",
  "--dock-label-ink": "var(--popover-foreground)",
  "--dock-menu": "color-mix(in srgb, var(--popover) 94%, transparent)",
  "--dock-menu-edge": "var(--border)",
  "--dock-menu-ink": "var(--popover-foreground)",
  "--dock-menu-muted": "var(--muted-foreground)",
  "--dock-menu-separator": "var(--border)",
  "--dock-menu-shadow": "var(--shadow-lg)",
  "--dock-accent-ink": "var(--tint-ink)",
} as CSSProperties;

const useIsomorphicLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

const hasBadge = (badge: DockItemData["badge"]) => badge !== undefined && badge !== null && badge !== false;
const usable = (row: DockMenuItem | undefined | null): row is DockMenuItem =>
  !!row && !row.separator && !row.disabled;
const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), Math.max(min, max));

const menuPath = (width: number, height: number, side: DockSide | null, at: number) => {
  const r = MENU_RADIUS;
  const p = (x: number, y: number) => `${(x + TAIL).toFixed(2)} ${(y + TAIL).toFixed(2)}`;
  const tail = (x: number, y: number, dx: number, dy: number, nx: number, ny: number) => {
    const q = (u: number, v: number) => p(x + dx * u + nx * v, y + dy * u + ny * v);
    return `L ${q(-TAIL_HALF, 0)} L ${q(-TAIL_HALF * 0.18, TAIL * 0.82)} Q ${q(0, TAIL)} ${q(TAIL_HALF * 0.18, TAIL * 0.82)} L ${q(TAIL_HALF, 0)}`;
  };
  return [
    `M ${p(r, 0)}`,
    side === "top" ? tail(at, 0, 1, 0, 0, -1) : "",
    `L ${p(width - r, 0)} A ${r} ${r} 0 0 1 ${p(width, r)}`,
    side === "right" ? tail(width, at, 0, 1, 1, 0) : "",
    `L ${p(width, height - r)} A ${r} ${r} 0 0 1 ${p(width - r, height)}`,
    side === "bottom" ? tail(at, height, -1, 0, 0, 1) : "",
    `L ${p(r, height)} A ${r} ${r} 0 0 1 ${p(0, height - r)}`,
    side === "left" ? tail(0, at, 0, -1, -1, 0) : "",
    `L ${p(0, r)} A ${r} ${r} 0 0 1 ${p(r, 0)} Z`,
  ].join(" ");
};

const CheckGlyph = () => (
  <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2">
    <path d="M3.5 8.5l3 3 6-7" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

const ChevronGlyph = () => (
  <svg viewBox="0 0 16 16" width="10" height="10" fill="none" stroke="currentColor" strokeWidth="2">
    <path d="M6 3.5L10.5 8 6 12.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

interface MenuCallbacks {
  onSelect?: (row: DockMenuItem, keyboard: boolean) => void;
  onDismiss?: (restore: boolean) => void;
  onBack?: () => void;
  onExited?: () => void;
}

interface DockMenuProps extends MenuCallbacks {
  rows: DockMenuItem[];
  label?: string;
  side?: DockSide | null;
  point?: Point;
  edge?: Edge;
  tokens: Tokens;
  nested?: boolean;
  focusFirst?: boolean;
  closing?: boolean;
  pressingRef?: MutableRefObject<boolean>;
  onEnter?: () => void;
}

interface SubState {
  index: number;
  keyboard: boolean;
  edge: Edge;
}

function DockMenu({
  rows,
  label,
  side = null,
  point,
  edge,
  tokens,
  nested = false,
  focusFirst = false,
  closing = false,
  pressingRef,
  onSelect,
  onDismiss,
  onBack,
  onEnter,
  onExited,
}: DockMenuProps) {
  const outerRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const glassRef = useRef<HTMLSpanElement>(null);
  const shapeRef = useRef<SVGSVGElement>(null);
  const pathRef = useRef<SVGPathElement>(null);
  const highlightRef = useRef<HTMLSpanElement>(null);
  const rowRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const frameRef = useRef<{ left: number; top: number; width: number; height: number } | null>(null);
  const timerRef = useRef(0);
  const aliveRef = useRef(true);
  const reduceRef = useRef(false);
  const callbacks = useRef<MenuCallbacks>({});
  const [active, setActive] = useState(-1);
  const [sub, setSub] = useState<SubState | null>(null);
  const [blink, setBlink] = useState(false);
  const [chosen, setChosen] = useState(false);
  const checks = rows.some((row) => row && !row.separator && row.checked !== undefined);

  callbacks.current = { onSelect, onDismiss, onBack, onExited };

  useIsomorphicLayoutEffect(() => {
    const outer = outerRef.current;
    const list = listRef.current;
    const glass = glassRef.current;
    const shape = pathRef.current;
    if (!outer || !list || !glass || !shape) return undefined;
    aliveRef.current = true;
    const layers = [outer.firstElementChild, glass, shapeRef.current, list].filter(Boolean) as Element[];
    const { x, y } = point ?? { x: 0, y: 0 };
    const box = edge ?? { left: 0, right: 0, top: 0 };
    const reduce = instantMotion();
    reduceRef.current = reduce;
    const width = list.offsetWidth;
    const height = list.offsetHeight;
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;
    let left: number;
    let top: number;
    let at = 0;
    let origin: string;
    if (side === "bottom" || side === "top") {
      left = clamp(x - width / 2, MARGIN, vw - MARGIN - width);
      top = clamp(side === "bottom" ? y - TAIL - height : y + TAIL, MARGIN, Math.max(MARGIN, vh - MARGIN - height));
      at = clamp(x - left, MENU_RADIUS + TAIL_HALF, width - MENU_RADIUS - TAIL_HALF);
      origin = `${at}px ${side === "bottom" ? height + TAIL : -TAIL}px`;
    } else if (side === "left" || side === "right") {
      top = clamp(y - height / 2, MARGIN, vh - MARGIN - height);
      left = side === "right" ? x - TAIL - width : x + TAIL;
      at = clamp(y - top, MENU_RADIUS + TAIL_HALF, height - MENU_RADIUS - TAIL_HALF);
      origin = `${side === "right" ? width + TAIL : -TAIL}px ${at}px`;
    } else {
      const flip = box.right - 4 + width > vw - MARGIN && box.left + 4 - width >= MARGIN;
      left = flip ? box.left + 4 - width : box.right - 4;
      top = clamp(box.top - 5, MARGIN, vh - MARGIN - height);
      origin = flip ? "right top" : "left top";
    }
    const path = menuPath(width, height, side, at);
    frameRef.current = { left, top, width, height };
    outer.style.left = `${left}px`;
    outer.style.top = `${top}px`;
    outer.style.transformOrigin = origin;
    outer.style.visibility = "visible";
    glass.style.clipPath = `path('${path}')`;
    shape.setAttribute("d", path);
    if (reduce) {
      layers.forEach((layer) => layer.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 120, easing: "ease-out" }));
    } else {
      outer.animate([{ transform: `scale(${nested ? 0.94 : 0.82})` }, { transform: "scale(1)" }], {
        duration: nested ? 220 : 340,
        easing: POP,
      });
      layers.forEach((layer) =>
        layer.animate([{ opacity: 0 }, { opacity: 1 }], { duration: nested ? 120 : 160, easing: "ease-out" })
      );
    }
    const first = rows.findIndex(usable);
    if (focusFirst && first >= 0) {
      setActive(first);
      rowRefs.current[first]?.focus({ preventScroll: true });
    } else {
      list.focus({ preventScroll: true });
    }
    return () => {
      aliveRef.current = false;
      window.clearTimeout(timerRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!closing) return undefined;
    const outer = outerRef.current;
    const layers = [outer?.firstElementChild, glassRef.current, shapeRef.current, listRef.current].filter(
      Boolean
    ) as Element[];
    const duration = reduceRef.current ? 100 : 150;
    let done = false;
    const finish = () => {
      if (done || !aliveRef.current) return;
      done = true;
      callbacks.current.onExited?.();
    };
    if (outer && !reduceRef.current) {
      outer.animate([{ transform: "scale(1)" }, { transform: "scale(0.96)" }], {
        duration,
        easing: "ease-in",
        fill: "forwards",
      });
    }
    layers.forEach((layer) =>
      layer.animate([{ opacity: 1 }, { opacity: 0 }], { duration, easing: "ease-in", fill: "forwards" })
    );
    const timer = window.setTimeout(finish, duration);
    return () => window.clearTimeout(timer);
  }, [closing]);

  useIsomorphicLayoutEffect(() => {
    const highlight = highlightRef.current;
    if (!highlight) return;
    const row = rowRefs.current[active];
    if (!row || blink) {
      if (blink) highlight.style.transition = "none";
      highlight.style.opacity = "0";
      return;
    }
    const jump = highlight.style.opacity !== "1" || reduceRef.current;
    if (jump) highlight.style.transition = "none";
    highlight.style.transform = `translateY(${row.offsetTop}px)`;
    highlight.style.height = `${row.offsetHeight}px`;
    highlight.style.opacity = "1";
    if (jump) {
      void highlight.offsetHeight;
      highlight.style.transition = "";
    }
  }, [active, blink]);

  const activate = (index: number) => {
    setActive(index);
    rowRefs.current[index]?.focus({ preventScroll: true });
  };

  const openSub = (index: number, keyboard: boolean) => {
    window.clearTimeout(timerRef.current);
    const frame = frameRef.current;
    const row = rowRefs.current[index];
    if (!frame || !row) return;
    setSub({
      index,
      keyboard,
      edge: { left: frame.left, right: frame.left + frame.width, top: frame.top + row.offsetTop },
    });
  };

  const closeSub = () => {
    window.clearTimeout(timerRef.current);
    setSub(null);
  };

  const choose = (index: number, keyboard: boolean) => {
    if (chosen) return;
    const row = rows[index];
    setChosen(true);
    setActive(index);
    window.clearTimeout(timerRef.current);
    if (reduceRef.current || row.immediate) {
      callbacks.current.onSelect?.(row, keyboard);
      return;
    }
    setBlink(true);
    window.setTimeout(() => aliveRef.current && setBlink(false), 70);
    window.setTimeout(() => aliveRef.current && callbacks.current.onSelect?.(row, keyboard), 150);
  };

  const enterRow = (index: number) => {
    if (chosen || active === index || !usable(rows[index])) return;
    activate(index);
    window.clearTimeout(timerRef.current);
    if (rows[index].items?.length) {
      if (sub?.index !== index) timerRef.current = window.setTimeout(() => openSub(index, false), 120);
    } else if (sub) {
      timerRef.current = window.setTimeout(closeSub, 220);
    }
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (chosen) return;
    const { key } = event;
    const order = rows.flatMap((row, i) => (usable(row) ? [i] : []));
    let handled = true;
    if (key === "ArrowDown" || key === "ArrowUp" || key === "Home" || key === "End") {
      if (order.length) {
        const at = order.indexOf(active);
        let next = order[0];
        if (key === "End") next = order[order.length - 1];
        else if (key === "ArrowDown") next = order[(at + 1) % order.length];
        else if (key === "ArrowUp") next = order[at <= 0 ? order.length - 1 : at - 1];
        if (sub) closeSub();
        activate(next);
      }
    } else if (key === "ArrowRight" && rows[active]?.items?.length) {
      openSub(active, true);
    } else if ((key === "ArrowLeft" || key === "Escape") && nested) {
      callbacks.current.onBack?.();
    } else if (key === "Escape" || key === "Tab") {
      callbacks.current.onDismiss?.(true);
    } else {
      handled = false;
    }
    if (handled) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const subRow = sub ? rows[sub.index] : null;

  return (
    <>
      {createPortal(
        <div ref={outerRef} className="dock-menu" style={tokens as CSSProperties} data-dock-menu="">
          <span className="dock-menu-shadow" />
          <span ref={glassRef} className="dock-menu-glass" />
          <svg ref={shapeRef} className="dock-menu-shape" aria-hidden="true">
            <path ref={pathRef} />
          </svg>
          <div
            ref={listRef}
            className="dock-menu-list"
            role="menu"
            aria-label={label}
            tabIndex={-1}
            onKeyDown={onKeyDown}
            onPointerEnter={() => onEnter?.()}
            onPointerLeave={() => {
              if (sub || chosen) return;
              setActive(-1);
              listRef.current?.focus({ preventScroll: true });
            }}
          >
            <span ref={highlightRef} className="dock-menu-highlight" data-danger={rows[active]?.danger ? "" : undefined} />
            {rows.map((row, index) => {
              if (!row) return null;
              if (row.separator) return <span key={index} className="dock-menu-separator" role="separator" />;
              const lit = index === active && !blink;
              const submenu = Boolean(row.items?.length);
              return (
                <button
                  key={index}
                  ref={(node) => {
                    rowRefs.current[index] = node;
                  }}
                  type="button"
                  className="dock-menu-row"
                  role={row.checked !== undefined ? "menuitemcheckbox" : "menuitem"}
                  aria-checked={row.checked !== undefined ? Boolean(row.checked) : undefined}
                  aria-disabled={row.disabled ? true : undefined}
                  aria-haspopup={submenu ? "menu" : undefined}
                  aria-expanded={submenu ? sub?.index === index : undefined}
                  tabIndex={-1}
                  data-dock-row={index}
                  data-active={lit ? "" : undefined}
                  data-danger={row.danger ? "" : undefined}
                  onPointerMove={() => enterRow(index)}
                  onPointerUp={() => {
                    if (!pressingRef?.current || !usable(row) || submenu) return;
                    pressingRef.current = false;
                    choose(index, false);
                  }}
                  onClick={(event) => {
                    if (chosen || !usable(row)) return;
                    if (submenu) openSub(index, event.detail === 0);
                    else choose(index, event.detail === 0);
                  }}
                >
                  {checks ? <span className="dock-menu-check">{row.checked ? <CheckGlyph /> : null}</span> : null}
                  {row.icon ? <span className="dock-menu-icon">{row.icon}</span> : null}
                  <span className="dock-menu-text">{row.label}</span>
                  {row.shortcut ? <span className="dock-menu-shortcut">{row.shortcut}</span> : null}
                  {submenu ? (
                    <span className="dock-menu-chevron">
                      <ChevronGlyph />
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>,
        document.body
      )}
      {sub ? (
        <DockMenu
          key={sub.index}
          rows={subRow?.items ?? []}
          label={subRow?.label}
          edge={sub.edge}
          tokens={tokens}
          nested
          focusFirst={sub.keyboard}
          closing={closing}
          pressingRef={pressingRef}
          onSelect={(row, keyboard) => callbacks.current.onSelect?.(row, keyboard)}
          onDismiss={(restore) => callbacks.current.onDismiss?.(restore)}
          onBack={() => {
            const index = sub.index;
            closeSub();
            activate(index);
          }}
          onEnter={() => {
            window.clearTimeout(timerRef.current);
            setActive(sub.index);
          }}
        />
      ) : null}
    </>
  );
}

interface MenuState {
  id: number;
  index: number;
  point: Point;
  keyboard: boolean;
  closing: boolean;
  restore: boolean;
  rows?: DockMenuItem[];
}

interface Motion {
  size: number;
  velocity: number;
  lift: number;
  rise: number;
  launch: number;
  gravity: number;
  hopping: boolean;
  drawn: string;
  node: HTMLButtonElement | null;
}

interface DockActions {
  hop: (index: number) => void;
  focus: (index: number) => void;
  hold: (index: number | null) => void;
}

interface Press {
  id: number;
  x: number;
  y: number;
  timer: number;
  cleanup: () => void;
}

interface Drag {
  pointer: number;
  index: number;
  origin: number;
  start: number;
  slots: number[];
  lefts: Map<number, number>;
  size: number;
  moved: boolean;
  pending: boolean;
  cleanup: () => void;
}

export default function Dock({
  items = [],
  onReorder,
  onEditingChange,
  position = "bottom",
  theme = "dark",
  baseItemSize = 50,
  magnification = 70,
  distance = 200,
  panelHeight = 68,
  gap = 10,
  roundness = 0.5,
  spring = { mass: 0.1, stiffness: 150, damping: 12 },
  bounce = true,
  autoHide = false,
  tiles = true,
  showLabels = true,
  showIndicators = true,
  showBadges = true,
  badgeColor = "#ff453a",
  accentColor = "var(--tint)",
  className = "",
  style,
}: DockProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const wakeRef = useRef<(() => void) | null>(null);
  const actionsRef = useRef<DockActions | null>(null);
  const menuRef = useRef<MenuState | null>(null);
  const serialRef = useRef(0);
  const pressRef = useRef<Press | null>(null);
  const pressingRef = useRef(false);
  const skipRef = useRef(-1);
  const [fit, setFit] = useState(1);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [editing, setEditing] = useState(false);
  const editingRef = useRef(false);
  const dragRef = useRef<Drag | null>(null);
  const flipRef = useRef<Map<string, number>>(new Map());
  const reorderRef = useRef(onReorder);
  reorderRef.current = onReorder;
  editingRef.current = editing;
  const editingChangeRef = useRef(onEditingChange);
  editingChangeRef.current = onEditingChange;
  useEffect(() => {
    editingChangeRef.current?.(editing);
  }, [editing]);
  const side: DockSide = SIDES.includes(position) ? position : "bottom";
  const vertical = side === "left" || side === "right";
  const rawBase = Math.max(16, baseItemSize);
  const rawPeak = Math.max(rawBase, magnification);
  const rawThickness = Math.max(rawBase, panelHeight);
  const rawGap = Math.max(0, gap);
  const length =
    items.reduce((sum, item) => sum + (item?.separator ? 1 : rawBase), 0) +
    rawGap * Math.max(0, items.length - 1) +
    rawThickness -
    rawBase;
  const base = rawBase * fit;
  const peak = rawPeak * fit;
  const thickness = rawThickness * fit;
  // CSS variables passed through `style` also reach the menus, which render in a portal outside the dock
  const overrides: Tokens = {};
  Object.entries((style ?? {}) as Record<string, unknown>).forEach(([key, value]) => {
    if (key.startsWith("--") && typeof value === "string") overrides[key] = value;
  });
  const tokens: Tokens = {
    ...(THEMES[theme] ?? THEMES.dark),
    "--dock-accent": accentColor,
    "--dock-badge": badgeColor,
    ...overrides,
  };

  const settings = {
    items,
    side,
    vertical,
    length: length + rawPeak - rawBase,
    base,
    peak,
    thickness,
    gap: rawGap * fit,
    distance: Math.max(1, distance) * fit,
    mass: Math.max(0.01, spring?.mass ?? 0.1),
    stiffness: Math.max(1, spring?.stiffness ?? 150),
    damping: Math.max(0, spring?.damping ?? 12),
    bounce,
    autoHide,
    editing,
  };
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  menuRef.current = menu;

  useEffect(() => {
    wakeRef.current?.();
  });

  useIsomorphicLayoutEffect(() => {
    if (autoHide) rootRef.current?.setAttribute("data-hidden", "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useIsomorphicLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return undefined;
    const host = (root.offsetParent as HTMLElement | null) ?? document.documentElement;
    const measure = () => {
      const s = settingsRef.current;
      const room = (s.vertical ? host.clientHeight : host.clientWidth) - EDGE * 2;
      const next = s.length > 0 ? Math.min(1, Math.max(0.4, room / s.length)) : 1;
      setFit(Math.round(next * 1000) / 1000);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    return () => observer.disconnect();
  }, [length, vertical, rawPeak, rawBase]);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return undefined;

    const reduce = instantMotion();
    const motion = new Map<number, Motion>();
    const pointer = { x: 0, y: 0, inside: false };
    let focused = -1;
    let held: number | null = null;
    let lastFocus: number | null = null;
    let lastRest: number[] = [];
    let lastBase = settingsRef.current.base;
    let hidden = root.hasAttribute("data-hidden");
    let hiding = settingsRef.current.autoHide;
    let hideTimer = 0;
    let raf = 0;
    let last = 0;
    let alive = true;

    const entry = (index: number) => {
      let state = motion.get(index);
      if (!state) {
        state = {
          size: settingsRef.current.base,
          velocity: 0,
          lift: 0,
          rise: 0,
          launch: 0,
          gravity: 0,
          hopping: false,
          drawn: "",
          node: null,
        };
        motion.set(index, state);
      }
      return state;
    };

    const tick = (now: number) => {
      raf = 0;
      if (!alive) return;
      const s = settingsRef.current;
      const dt = Math.min(1 / 30, Math.max(0.001, (now - last) / 1000));
      last = now;
      if (s.base !== lastBase) {
        const ratio = s.base / lastBase;
        motion.forEach((state) => {
          state.size *= ratio;
          state.velocity *= ratio;
        });
        lastBase = s.base;
      }
      const rect = root.getBoundingClientRect();
      const center = s.vertical ? rect.top + rect.height / 2 : rect.left + rect.width / 2;
      const spans = s.items.map((item) => (item?.separator ? 1 : s.base));
      let cursor = -(spans.reduce((sum, span) => sum + span, 0) + s.gap * Math.max(0, spans.length - 1)) / 2;
      const rest = spans.map((span) => {
        const middle = cursor + span / 2;
        cursor += span + s.gap;
        return middle;
      });
      let focus: number | null = null;
      if (held !== null) focus = held;
      else if (pointer.inside) focus = (s.vertical ? pointer.y : pointer.x) - center;
      else if (rest[focused] !== undefined) focus = rest[focused];
      // while rearranging every icon stays the same size, so the slots hold still under the finger
      if (s.editing) focus = null;
      lastFocus = focus;
      lastRest = rest;
      const steps = Math.max(1, Math.ceil(dt * 240));
      const h = dt / steps;
      const k = s.stiffness / s.mass;
      const c = s.damping / s.mass;
      let moving = false;

      s.items.forEach((item, index) => {
        const node = itemRefs.current[index];
        if (!node || item?.separator) return;
        const state = entry(index);
        const reach = focus === null ? 1 : Math.abs(focus - rest[index]) / s.distance;
        const target = s.base + (s.peak - s.base) * (reach < 1 ? Math.cos((reach * Math.PI) / 2) ** 2 : 0);
        if (reduce || s.editing) {
          state.size = target;
          state.velocity = 0;
        } else {
          for (let i = 0; i < steps; i++) {
            state.velocity = (state.velocity + h * k * (target - state.size)) / (1 + h * c + h * h * k);
            state.size += state.velocity * h;
            if (!state.hopping) continue;
            state.rise -= state.gravity * h;
            state.lift += state.rise * h;
            if (state.lift > 0) continue;
            state.lift = 0;
            state.rise *= -0.36;
            if (state.rise < state.launch * 0.2) {
              state.rise = 0;
              state.hopping = false;
              node.removeAttribute("data-hop");
            }
          }
        }
        if (Math.abs(state.velocity) < 0.01 && Math.abs(target - state.size) < 0.01) {
          state.size = target;
          state.velocity = 0;
        } else {
          moving = true;
        }
        if (state.hopping) moving = true;
        const size = Math.max(1, state.size);
        const drawn = `${size.toFixed(2)} ${state.lift.toFixed(2)} ${s.side}`;
        if (drawn === state.drawn && node === state.node) return;
        state.drawn = drawn;
        state.node = node;
        const lift = s.side === "bottom" || s.side === "right" ? -state.lift : state.lift;
        const tile = node.firstElementChild as HTMLElement | null;
        node.style.width = `${size}px`;
        node.style.height = `${size}px`;
        if (tile)
          tile.style.transform = `translate(${s.vertical ? `${lift}px, 0` : `0, ${lift}px`}) scale(${size / s.base})`;
      });

      if (moving) raf = requestAnimationFrame(tick);
    };

    const wake = () => {
      if (raf || !alive) return;
      last = performance.now();
      raf = requestAnimationFrame(tick);
    };

    const show = () => {
      window.clearTimeout(hideTimer);
      hideTimer = 0;
      if (!hidden) return;
      hidden = false;
      root.removeAttribute("data-hidden");
    };

    const hide = () => {
      window.clearTimeout(hideTimer);
      hideTimer = 0;
      const blocked = pointer.inside || held !== null || root.contains(document.activeElement);
      if (hidden || !settingsRef.current.autoHide || blocked) return;
      hidden = true;
      root.setAttribute("data-hidden", "");
    };

    const hideLater = () => {
      if (hidden || hideTimer || !settingsRef.current.autoHide) return;
      hideTimer = window.setTimeout(hide, 600);
    };

    wakeRef.current = () => {
      const enabled = settingsRef.current.autoHide;
      if (enabled !== hiding) {
        hiding = enabled;
        if (enabled) hide();
        else show();
      }
      wake();
    };

    actionsRef.current = {
      hop: (index) => {
        const node = itemRefs.current[index];
        if (reduce || !settingsRef.current.bounce || !node) return;
        const state = entry(index);
        if (state.hopping) return;
        const height = state.size * HOP;
        state.gravity = (8 * height) / (HOP_TIME * HOP_TIME);
        state.launch = (state.gravity * HOP_TIME) / 2;
        state.rise = state.launch;
        state.hopping = true;
        node.setAttribute("data-hop", "");
        wake();
      },
      focus: (index) => {
        focused = index;
        wake();
      },
      hold: (index) => {
        if (index === null) {
          held = null;
          wake();
          hideLater();
          return;
        }
        held = lastFocus ?? lastRest[index] ?? 0;
        show();
        wake();
      },
    };

    const onMove = (event: PointerEvent) => {
      pointer.x = event.clientX;
      pointer.y = event.clientY;
      pointer.inside = true;
      show();
      wake();
    };
    const onLeave = () => {
      pointer.inside = false;
      wake();
      hideLater();
    };
    const onFocusOut = (event: FocusEvent) => {
      if (!root.contains(event.relatedTarget as Node | null)) hideLater();
    };
    const onWindowMove = (event: PointerEvent) => {
      const s = settingsRef.current;
      if (!s.autoHide || pointer.inside) return;
      const host = root.offsetParent;
      const rect = host
        ? host.getBoundingClientRect()
        : { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
      const zone = EDGE + s.thickness * 0.6;
      const x = event.clientX;
      const y = event.clientY;
      const within = x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
      const near = {
        bottom: y >= rect.bottom - zone,
        top: y <= rect.top + zone,
        left: x <= rect.left + zone,
        right: x >= rect.right - zone,
      }[s.side];
      if (within && near) show();
      else hideLater();
    };

    root.addEventListener("pointermove", onMove);
    root.addEventListener("pointerdown", onMove);
    root.addEventListener("pointerleave", onLeave);
    root.addEventListener("pointercancel", onLeave);
    root.addEventListener("focusin", show);
    root.addEventListener("focusout", onFocusOut);
    window.addEventListener("pointermove", onWindowMove);
    window.addEventListener("pointerdown", onWindowMove);
    wake();

    return () => {
      alive = false;
      cancelAnimationFrame(raf);
      window.clearTimeout(hideTimer);
      root.removeEventListener("pointermove", onMove);
      root.removeEventListener("pointerdown", onMove);
      root.removeEventListener("pointerleave", onLeave);
      root.removeEventListener("pointercancel", onLeave);
      root.removeEventListener("focusin", show);
      root.removeEventListener("focusout", onFocusOut);
      window.removeEventListener("pointermove", onWindowMove);
      window.removeEventListener("pointerdown", onWindowMove);
      wakeRef.current = null;
      actionsRef.current = null;
      const press = pressRef.current;
      if (press) {
        window.clearTimeout(press.timer);
        press.cleanup();
      }
    };
  }, []);

  const closeMenu = useCallback((restore: boolean) => {
    const current = menuRef.current;
    if (!current || current.closing) return;
    const rows = settingsRef.current.items[current.index]?.menu ?? [];
    const next = { ...current, closing: true, restore, rows };
    menuRef.current = next;
    setMenu(next);
  }, []);

  const finishMenu = useCallback(() => {
    const current = menuRef.current;
    menuRef.current = null;
    setMenu(null);
    actionsRef.current?.hold(null);
    if (current?.restore) itemRefs.current[current.index]?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (!menu || menu.closing) return undefined;
    const owner = itemRefs.current[menu.index];
    const onDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Element && (target.closest("[data-dock-menu]") || owner?.contains(target))) return;
      closeMenu(false);
    };
    const onScroll = (event: Event) => {
      if (event.target instanceof Element && event.target.closest("[data-dock-menu]")) return;
      closeMenu(false);
    };
    const onAway = () => closeMenu(false);
    document.addEventListener("pointerdown", onDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onAway);
    window.addEventListener("blur", onAway);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onAway);
      window.removeEventListener("blur", onAway);
    };
  }, [menu, closeMenu]);

  const openMenu = (index: number, mode: "keyboard" | "pointer" | "press") => {
    const node = itemRefs.current[index];
    if (!node || !items[index]?.menu?.length) return false;
    const current = menuRef.current;
    if (current && current.index === index && !current.closing) return true;
    actionsRef.current?.hold(index);
    const rect = node.getBoundingClientRect();
    const point = {
      bottom: { x: rect.left + rect.width / 2, y: rect.top - MENU_GAP },
      top: { x: rect.left + rect.width / 2, y: rect.bottom + MENU_GAP },
      left: { x: rect.right + MENU_GAP, y: rect.top + rect.height / 2 },
      right: { x: rect.left - MENU_GAP, y: rect.top + rect.height / 2 },
    }[side];
    serialRef.current += 1;
    const next: MenuState = {
      id: serialRef.current,
      index,
      point,
      keyboard: mode === "keyboard",
      closing: false,
      restore: false,
    };
    menuRef.current = next;
    setMenu(next);
    return true;
  };

  const endPress = () => {
    const press = pressRef.current;
    if (!press) return;
    window.clearTimeout(press.timer);
    press.cleanup();
    pressRef.current = null;
  };

  const endEditing = useCallback(() => {
    const drag = dragRef.current;
    if (drag) {
      drag.cleanup();
      dragRef.current = null;
    }
    itemRefs.current.forEach((node) => {
      if (!node) return;
      node.style.transition = "";
      node.style.transform = "";
      node.style.zIndex = "";
    });
    setEditing(false);
  }, []);

  /** Moves the dragged icon with the pointer and swaps it with a neighbour once it is past that neighbour's middle */
  const paintDrag = () => {
    const drag = dragRef.current;
    const node = drag ? itemRefs.current[drag.index] : null;
    if (!drag || !node || !drag.moved) return;
    const natural = drag.lefts.get(drag.index) ?? 0;
    const shift = (drag.lefts.get(drag.origin) ?? 0) + (drag.pointer - drag.start) - natural;
    node.setAttribute("data-dragging", "");
    node.style.transition = "none";
    node.style.zIndex = "3";
    node.style.transform = `${vertical ? `translateY(${shift}px)` : `translateX(${shift}px)`} scale(1.14)`;
  };

  const followDrag = () => {
    const drag = dragRef.current;
    if (!drag || drag.pending || !drag.moved) return;
    const at = drag.slots.indexOf(drag.index);
    const visual = (drag.lefts.get(drag.origin) ?? 0) + (drag.pointer - drag.start) + drag.size / 2;
    const middle = (slot: number | undefined) => (slot === undefined ? null : (drag.lefts.get(slot) ?? 0) + drag.size / 2);
    const right = drag.slots[at + 1];
    const left = drag.slots[at - 1];
    let to: number | null = null;
    if (right !== undefined && visual > (middle(right) as number)) to = right;
    else if (left !== undefined && visual < (middle(left) as number)) to = left;
    if (to === null) return;
    const old = itemRefs.current[drag.index];
    if (old) {
      old.removeAttribute("data-dragging");
      old.style.transition = "none";
      old.style.transform = "";
      old.style.zIndex = "";
    }
    const from = drag.index;
    drag.index = to;
    drag.pending = true;
    reorderRef.current?.(from, to);
    window.setTimeout(() => {
      const current = dragRef.current;
      if (current) {
        current.pending = false;
        paintDrag();
      }
    }, 120);
  };

  const beginDrag = (pointerId: number, index: number, x: number, y: number) => {
    const previous = dragRef.current;
    if (previous) previous.cleanup();
    const start = vertical ? y : x;
    const drag: Drag = {
      pointer: start,
      index,
      origin: index,
      start,
      slots: [],
      lefts: new Map(),
      size: 0,
      moved: false,
      pending: false,
      cleanup: () => {},
    };
    const onMove = (event: PointerEvent) => {
      if (event.pointerId !== pointerId) return;
      const at = vertical ? event.clientY : event.clientX;
      if (!drag.moved) {
        if (Math.abs(at - drag.start) < 4) return;
        // measured at the first movement, when the icons have settled to their resting size
        drag.slots = settingsRef.current.items.flatMap((item, i) => (item?.separator || item?.fixed ? [] : [i]));
        drag.slots.forEach((slot) => {
          const node = itemRefs.current[slot];
          if (node) drag.lefts.set(slot, vertical ? node.offsetTop : node.offsetLeft);
        });
        const first = itemRefs.current[drag.index];
        drag.size = first ? (vertical ? first.offsetHeight : first.offsetWidth) : settingsRef.current.base;
        drag.moved = true;
      }
      drag.pointer = at;
      paintDrag();
      followDrag();
    };
    const onUp = (event: PointerEvent) => {
      if (event.pointerId !== pointerId) return;
      drag.cleanup();
      const node = itemRefs.current[drag.index];
      if (drag.moved) {
        // the click that follows a drag must not activate the icon
        skipRef.current = drag.index;
        if (node) {
          node.removeAttribute("data-dragging");
          node.style.transition = "transform 0.18s cubic-bezier(0.2, 0.8, 0.2, 1)";
          node.style.transform = "";
          node.style.zIndex = "";
        }
      }
      dragRef.current = null;
    };
    drag.cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    dragRef.current = drag;
  };

  const startPress = (event: ReactPointerEvent<HTMLButtonElement>, index: number) => {
    endPress();
    const target = event.currentTarget;
    const press: Press = { id: event.pointerId, x: event.clientX, y: event.clientY, timer: 0, cleanup: () => {} };
    if (target.hasPointerCapture?.(event.pointerId)) target.releasePointerCapture(event.pointerId);
    const onMove = (moved: PointerEvent) => {
      if (moved.pointerId !== press.id) return;
      if (Math.hypot(moved.clientX - press.x, moved.clientY - press.y) > 8) endPress();
    };
    const onUp = (released: PointerEvent) => {
      if (released.pointerId === press.id) endPress();
    };
    press.cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
    press.timer = window.setTimeout(() => {
      press.cleanup();
      pressRef.current = null;
      if (reorderRef.current) {
        // holding an icon makes the whole dock wobble, like on a phone home screen
        closeMenu(false);
        setEditing(true);
        skipRef.current = index;
        beginDrag(press.id, index, press.x, press.y);
        return;
      }
      if (!openMenu(index, "press")) return;
      skipRef.current = index;
      pressingRef.current = true;
      window.addEventListener(
        "pointerup",
        () => {
          pressingRef.current = false;
        },
        { once: true }
      );
    }, HOLD_TIME);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    pressRef.current = press;
  };

  const onItemKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    const toward = { bottom: "ArrowUp", top: "ArrowDown", left: "ArrowRight", right: "ArrowLeft" }[side];
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10") || event.key === toward) {
      if (openMenu(index, "keyboard")) event.preventDefault();
      return;
    }
    const order = items.flatMap((item, i) => (item?.separator ? [] : [i]));
    const at = order.indexOf(index);
    const keys = vertical ? ["ArrowUp", "ArrowDown"] : ["ArrowLeft", "ArrowRight"];
    let next: number | undefined;
    if (event.key === keys[0]) next = order[(at - 1 + order.length) % order.length];
    else if (event.key === keys[1]) next = order[(at + 1) % order.length];
    else if (event.key === "Home") next = order[0];
    else if (event.key === "End") next = order[order.length - 1];
    if (next === undefined) return;
    event.preventDefault();
    itemRefs.current[next]?.focus();
  };

  useEffect(() => {
    if (!editing) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" || event.key === "Enter") endEditing();
    };
    const onDown = (event: PointerEvent) => {
      const target = event.target as Element;
      // panels opened from the dock while rearranging (marked data-dock-keep) do not end it
      if (!rootRef.current?.contains(target) && !target.closest?.("[data-dock-keep]")) endEditing();
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown, true);
    };
  }, [editing, endEditing]);

  // After the owner reorders, the icons that changed place glide from where they were to where they are now
  useIsomorphicLayoutEffect(() => {
    const next = new Map<string, number>();
    const dragging = dragRef.current;
    items.forEach((item, i) => {
      const node = itemRefs.current[i];
      if (!node || item?.separator) return;
      const key = item.id ?? item.label ?? String(i);
      const at = vertical ? node.offsetTop : node.offsetLeft;
      next.set(key, at);
      const before = flipRef.current.get(key);
      if (editingRef.current && before !== undefined && before !== at && !(dragging && dragging.index === i)) {
        const delta = before - at;
        node.style.transition = "none";
        node.style.transform = vertical ? `translateY(${delta}px)` : `translateX(${delta}px)`;
        void node.offsetWidth;
        node.style.transition = "transform 0.2s cubic-bezier(0.2, 0.8, 0.2, 1)";
        node.style.transform = "";
      }
    });
    flipRef.current = next;
    if (dragging) {
      dragging.pending = false;
      paintDrag();
    }
  });

  const openIndex = menu && !menu.closing ? menu.index : -1;

  return (
    <div
      ref={rootRef}
      className={`dock dock--${side}${tiles ? "" : " dock--bare"}${className ? ` ${className}` : ""}`}
      role="toolbar"
      data-editing={editing ? "" : undefined}
      data-native-overlay="clip"
      aria-label="Dock"
      aria-orientation={vertical ? "vertical" : "horizontal"}
      style={
        {
          ...tokens,
          "--dock-base": `${base}px`,
          "--dock-thickness": `${thickness}px`,
          "--dock-gap": `${rawGap * fit}px`,
          "--dock-pad": `${(thickness - base) / 2}px`,
          "--dock-reach": `${peak - base}px`,
          "--dock-round": clamp(roundness, 0, 1),
          ...style,
        } as CSSProperties
      }
    >
      {items.map((item, index) =>
        item?.separator ? (
          <span key={index} className="dock-separator" aria-hidden="true" />
        ) : (
          <button
            key={index}
            ref={(node) => {
              itemRefs.current[index] = node;
            }}
            type="button"
            className={`dock-item${item.className ? ` ${item.className}` : ""}`}
            aria-label={item.label}
            aria-haspopup={item.menu?.length ? "menu" : undefined}
            aria-expanded={item.menu?.length ? openIndex === index : undefined}
            data-open={openIndex === index ? "" : undefined}
            data-id={item.id}
            data-fixed={item.fixed ? "" : undefined}
            style={editing && !item.fixed ? ({ "--jig-delay": `${-((index * 53) % 17) / 100}s`, "--jig-dur": `${0.17 + ((index * 7) % 5) / 100}s` } as CSSProperties) : undefined}
            onMouseDown={(event) => {
              if (item.preserveFocus && event.button === 0) event.preventDefault();
            }}
            onPointerDown={(event) => {
              skipRef.current = -1;
              if (editingRef.current) {
                // rearranging: the press starts a drag instead of anything else
                if (item.fixed) return;
                if (event.button === 0) beginDrag(event.pointerId, index, event.clientX, event.clientY);
                return;
              }
              const current = menuRef.current;
              if (current && !current.closing) {
                if (event.button === 2 || event.ctrlKey) return;
                skipRef.current = index;
                closeMenu(false);
                return;
              }
              // with rearranging on, holding any icon wobbles the dock; otherwise only icons with a menu react
              if ((onReorder || item.menu?.length) && event.button === 0 && !event.ctrlKey) startPress(event, index);
            }}
            onContextMenu={(event) => {
              // items without a menu ignore right click, and the webview's own menu stays out of the dock
              event.preventDefault();
              if (item.onContextMenu) {
                endPress();
                item.onContextMenu(event.currentTarget.getBoundingClientRect());
                return;
              }
              if (!item.menu?.length) return;
              endPress();
              openMenu(index, "pointer");
            }}
            onClick={() => {
              if (editingRef.current && !item.fixed) return;
              if (skipRef.current === index) {
                skipRef.current = -1;
                return;
              }
              actionsRef.current?.hop(index);
              item.onClick?.();
            }}
            onFocus={(event) => {
              if (event.currentTarget.matches(":focus-visible")) actionsRef.current?.focus(index);
            }}
            onBlur={() => actionsRef.current?.focus(-1)}
            onKeyDown={(event) => onItemKeyDown(event, index)}
          >
            <span className="dock-tile">
              <span className="dock-face">{item.icon}</span>
              {showBadges && hasBadge(item.badge) ? (
                <span className="dock-badge">{item.badge === true ? null : item.badge}</span>
              ) : null}
            </span>
            {showIndicators && item.active ? <span className="dock-dot" aria-hidden="true" /> : null}
            {showLabels && item.label && !menu ? (
              <span className="dock-label" aria-hidden="true">
                {item.label}
              </span>
            ) : null}
          </button>
        )
      )}
      {editing ? (
        <button type="button" className="dock-done" onClick={endEditing}>
          Listo
        </button>
      ) : null}
      {menu ? (
        <DockMenu
          key={menu.id}
          rows={menu.rows ?? items[menu.index]?.menu ?? []}
          label={items[menu.index]?.label}
          side={side}
          point={menu.point}
          tokens={tokens}
          focusFirst={menu.keyboard}
          closing={menu.closing}
          pressingRef={pressingRef}
          onSelect={(row, keyboard) => {
            closeMenu(keyboard || Boolean(menuRef.current?.keyboard));
            row.onClick?.();
          }}
          onDismiss={closeMenu}
          onExited={finishMenu}
        />
      ) : null}
    </div>
  );
}

export interface DockPopupMenuProps {
  rows: DockMenuItem[];
  label?: string;
  /** The button the menu comes out of; the menu opens above it with its little tail pointing at it */
  anchor: DOMRect;
  onClose: () => void;
  theme?: "dark" | "light";
  accentColor?: string;
  /** Same `--dock-*` overrides the Dock takes, so the menu looks like the ones of the dock it matches */
  style?: CSSProperties;
}

/**
 * The dock's own right-click menu (glass, tail, submenus, keyboard) for a button that is not in the dock. It looks and
 * behaves exactly like the menus of the dock's buttons: same component, same tokens.
 */
export function DockPopupMenu({ rows, label, anchor, onClose, theme = "dark", accentColor = "var(--tint)", style = APP_DOCK_STYLE }: DockPopupMenuProps) {
  const [closing, setClosing] = useState(false);
  const closingRef = useRef(false);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  // above the button, unless it is so high on the screen that there is no room for the menu there
  const below = anchor.top < 320;
  const anchorRef = useRef(anchor);
  anchorRef.current = anchor;

  const dismiss = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    setClosing(true);
  }, []);

  const tokens: Tokens = { ...(THEMES[theme] ?? THEMES.dark), "--dock-accent": accentColor };
  Object.entries((style ?? {}) as Record<string, unknown>).forEach(([key, value]) => {
    if (key.startsWith("--") && typeof value === "string") tokens[key] = value;
  });

  useEffect(() => {
    const onDown = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.closest("[data-dock-menu]")) return;
      // like the dock's buttons: a right click on the button that owns the menu leaves it open
      const { left, right, top, bottom } = anchorRef.current;
      if (event.button === 2 && event.clientX >= left && event.clientX <= right && event.clientY >= top && event.clientY <= bottom) return;
      dismiss();
    };
    const onScroll = (event: Event) => {
      if (event.target instanceof Element && event.target.closest("[data-dock-menu]")) return;
      dismiss();
    };
    document.addEventListener("pointerdown", onDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", dismiss);
    window.addEventListener("blur", dismiss);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("blur", dismiss);
    };
  }, [dismiss]);

  return (
    <DockMenu
      rows={rows}
      label={label}
      side={below ? "top" : "bottom"}
      point={{ x: anchor.left + anchor.width / 2, y: below ? anchor.bottom + MENU_GAP : anchor.top - MENU_GAP }}
      tokens={tokens}
      closing={closing}
      onSelect={(row) => {
        dismiss();
        row.onClick?.();
      }}
      onDismiss={dismiss}
      onExited={() => closeRef.current()}
    />
  );
}
