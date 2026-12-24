import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  BarChart3,
  CalendarDays,
  ChevronDown,
  ChevronUp,
  Coins,
  Gauge,
  GripHorizontal,
  LayoutDashboard,
  Maximize2,
  Minimize2,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Wallet,
  X,
} from "lucide-react";
import { useResizeHold } from "../../lib/resizeHold";
import {
  clampSettingsBounds,
  defaultSettingsBounds,
  loadSettingsWindowState,
  maximizedSettingsBounds,
  resizeSettingsBounds,
  restoreFromMaximizedDrag,
  saveSettingsWindowState,
  SETTINGS_COLLAPSED_HEIGHT,
  SETTINGS_COMPACT_WIDTH,
  type ResizeDirection,
  type SettingsWindowBounds,
  type SettingsWindowState,
} from "../../lib/settingsWindow";
import { useUiStore } from "../../store/useUiStore";
import { useSettingsStore } from "../../store/useSettingsStore";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { useAgentPilotStore } from "../../store/useAgentPilotStore";
import { useUsageLiveStore } from "../../store/useUsageLiveStore";
import { isTauriEnvironment, usageScan, type UsageRow } from "../../lib/tauriBridge";
import { loadChatUsage } from "../../lib/chatUsage";
import { compact, priceFor } from "../../lib/pricing";
import { budgetLevel, dayKey, spendOn } from "../../lib/agentPilot/usage";
import { USAGE_WIDGET_SOURCES, type UsageWidgetSource } from "../../lib/usageWidget";
import {
  analyzeUsageRows,
  formatRelativeAge,
  quotaTone,
  summarizeQuotas,
  type UsageSectionId,
} from "../../lib/usageAnalytics";
import { t, useLanguage } from "../../lib/i18n";
import { UsageOverviewSection } from "./UsageOverviewSection";
import { UsageQuotasSection } from "./UsageQuotasSection";
import { UsageActivitySection } from "./UsageActivitySection";
import { UsageDailySection } from "./UsageDailySection";
import { UsageModelsSection } from "./UsageModelsSection";
import { UsageBudgetsSection } from "./UsageBudgetsSection";
import { UsageWidgetSection } from "./UsageWidgetSection";

const USAGE_WINDOW_STORAGE_KEY = "maquina_usage_window_v1";
const USAGE_DEFAULT_MAX_WIDTH = 960;

const RANGES = [
  { days: 1, label: "Hoy" },
  { days: 7, label: "7 días" },
  { days: 30, label: "30 días" },
  { days: 90, label: "90 días" },
] as const;

const SECTIONS: {
  id: UsageSectionId;
  title: string;
  subtitle: string;
  icon: React.FC<{ className?: string }>;
  keywords: string;
}[] = [
  {
    id: "overview",
    title: "Resumen",
    subtitle: "Estado general, cuotas activas y gasto",
    icon: LayoutDashboard,
    keywords: "resumen kpi general estado overview",
  },
  {
    id: "quotas",
    title: "Cuotas y límites",
    subtitle: "Ventanas de suscripción y saldos en vivo",
    icon: Gauge,
    keywords: "cuotas limites claude codex opencode antigravity mistral vibe openrouter saldo reinicio",
  },
  {
    id: "activity",
    title: "Actividad",
    subtitle: "Evolución diaria y eficiencia de caché",
    icon: BarChart3,
    keywords: "actividad grafica tendencia dias cache historial",
  },
  {
    id: "daily",
    title: "Uso diario",
    subtitle: "Tu uso de IA día a día",
    icon: CalendarDays,
    keywords: "uso diario calendario mapa calor heatmap anual racha github contribuciones",
  },
  {
    id: "models",
    title: "Modelos y costes",
    subtitle: "Desglose por modelo y editor de tarifas",
    icon: Coins,
    keywords: "modelos costes precios tarifas dolares tokens",
  },
  {
    id: "budgets",
    title: "Espacios y presupuestos",
    subtitle: "Límites diarios y turnos de agentes",
    icon: Wallet,
    keywords: "presupuesto espacios limites turnos agentes terminal ledger",
  },
  {
    id: "widget",
    title: "Widget y exportación",
    subtitle: "Anillos visibles, resumen y descarga",
    icon: SlidersHorizontal,
    keywords: "widget anillos configuracion ocultar exportar csv json copiar",
  },
];

const RESIZE_CURSORS: Record<ResizeDirection, string> = {
  n: "ns-resize",
  s: "ns-resize",
  e: "ew-resize",
  w: "ew-resize",
  ne: "nesw-resize",
  sw: "nesw-resize",
  nw: "nwse-resize",
  se: "nwse-resize",
};

const RESIZE_HANDLES: { dir: ResizeDirection; className: string; cornerGrip?: boolean }[] = [
  { dir: "n", className: "top-0 left-3.5 right-3.5 h-1.5 cursor-ns-resize hover:bg-white/10 transition-colors" },
  { dir: "s", className: "bottom-0 left-3.5 right-5 h-1.5 cursor-ns-resize hover:bg-white/10 transition-colors" },
  { dir: "w", className: "left-0 top-3.5 bottom-3.5 w-1.5 cursor-ew-resize hover:bg-white/10 transition-colors" },
  { dir: "e", className: "right-0 top-3.5 bottom-5 w-1.5 cursor-ew-resize hover:bg-white/10 transition-colors" },
  { dir: "nw", className: "top-0 left-0 w-3.5 h-3.5 cursor-nwse-resize" },
  { dir: "ne", className: "top-0 right-0 w-3 h-3 cursor-nesw-resize" },
  { dir: "sw", className: "bottom-0 left-0 w-3.5 h-3.5 cursor-nesw-resize" },
  {
    dir: "se",
    className:
      "bottom-0 right-0 w-5 h-5 cursor-nwse-resize flex items-end justify-end p-1 text-neutral-500/70 hover:text-[var(--foreground)] transition-colors",
    cornerGrip: true,
  },
];

const normalizeSearch = (text: string) => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

function getBodyZoom(): number {
  if (typeof document === "undefined" || !document.body) return 1;
  const z = Number.parseFloat(getComputedStyle(document.body).zoom || "1");
  return Number.isFinite(z) && z > 0 ? z : 1;
}

function getEffectiveViewport(): { width: number; height: number; zoom: number; topInset: number } {
  const zoom = getBodyZoom();
  const rawW = typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : 1280;
  const rawH = typeof window !== "undefined" && window.innerHeight > 0 ? window.innerHeight : 800;
  const topbar = typeof document !== "undefined" ? document.querySelector(".app-topbar") : null;
  const topbarBottom = topbar ? topbar.getBoundingClientRect().bottom : 0;
  const topInset = topbarBottom > 0 ? Math.round(topbarBottom / zoom + 8) : 12;
  return { width: rawW / zoom, height: rawH / zoom, zoom, topInset };
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest('button, input, textarea, select, a, [role="button"], [data-no-drag]'));
}

function notifyOverlayLayout(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event("maquina:overlay-layout"));
}

/**
 * Full floating AI Usage Studio card — mirrors `SettingsModal`'s draggable, resizable,
 * maximizable, collapsible floating window with sidebar navigation and complete AI telemetry.
 */
export const UsagePanel: React.FC = () => {
  const open = useUiStore((s) => s.usageOpen);
  const section = useUiStore((s) => s.usageSection);
  const focusSource = useUiStore((s) => s.usageFocusSource);
  const focusTick = useUiStore((s) => s.usageFocusTick);
  const setPanel = useUiStore((s) => s.setPanel);
  const setUsageSection = useUiStore((s) => s.setUsageSection);
  const openUsage = useUiStore((s) => s.openUsage);
  const clearUsageFocusSource = useUiStore((s) => s.clearUsageFocusSource);

  const zoomLevel = useSettingsStore((s) => s.zoomLevel);
  const openrouterKey = useSettingsStore((s) => s.providers.openrouterKey);
  const workspaces = useWorkspaceStore((s) => s.workspaces);
  const ledger = useAgentPilotStore((s) => s.ledger);
  const budgets = useAgentPilotStore((s) => s.budgets);
  useLanguage((st) => st.lang);

  const liveWindows = useUsageLiveStore((s) => s.windows);
  const loadingWindows = useUsageLiveStore((s) => s.loading);
  const lastUpdatedAt = useUsageLiveStore((s) => s.lastUpdatedAt);
  const openrouter = useUsageLiveStore((s) => s.openrouter);
  const refreshWindows = useUsageLiveStore((s) => s.refreshWindows);
  const refreshOpenRouter = useUsageLiveStore((s) => s.refreshOpenRouter);

  const [days, setDays] = useState<number>(7);
  const [agentRows, setAgentRows] = useState<UsageRow[]>([]);
  const [scanLoading, setScanLoading] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [priceVersion, setPriceVersion] = useState(0);
  const [query, setQuery] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const [dragging, setDragging] = useState(false);

  const [windowState, setWindowState] = useState<SettingsWindowState>(() => {
    const vp = getEffectiveViewport();
    return loadSettingsWindowState(vp.width, vp.height, vp.topInset, USAGE_WINDOW_STORAGE_KEY, USAGE_DEFAULT_MAX_WIDTH);
  });
  const windowStateRef = useRef(windowState);
  windowStateRef.current = windowState;
  const panelRef = useRef<HTMLDivElement | null>(null);
  const mainRef = useRef<HTMLElement | null>(null);
  const activeGestureCleanup = useRef<(() => void) | null>(null);

  const close = useCallback(() => setPanel("usage", false), [setPanel]);

  const commitWindowState = useCallback(
    (updater: SettingsWindowState | ((prev: SettingsWindowState) => SettingsWindowState)) => {
      setWindowState((prev) => {
        const next = typeof updater === "function" ? updater(prev) : updater;
        saveSettingsWindowState(next, USAGE_WINDOW_STORAGE_KEY);
        return next;
      });
    },
    []
  );

  const loadHistory = useCallback(async () => {
    if (!isTauriEnvironment()) {
      setAgentRows([]);
      return;
    }
    setScanLoading(true);
    setScanError(null);
    try {
      const scanned = await usageScan(days);
      setAgentRows(scanned);
    } catch (err) {
      setScanError(String(err).replace(/^Error:\s*/, ""));
    } finally {
      setScanLoading(false);
    }
  }, [days]);

  const refreshAll = useCallback(() => {
    void loadHistory();
    void refreshWindows(true);
    if (openrouterKey) void refreshOpenRouter(openrouterKey, true);
  }, [loadHistory, refreshWindows, refreshOpenRouter, openrouterKey]);

  // Expand & clamp bounds on open/re-focus
  useEffect(() => {
    if (open) {
      const vp = getEffectiveViewport();
      commitWindowState((prev) => ({
        ...prev,
        collapsed: false,
        bounds: clampSettingsBounds(prev.bounds, vp.width, vp.height, "drag", false),
      }));
    } else {
      setQuery("");
    }
  }, [open, focusTick, commitWindowState]);

  useEffect(() => {
    if (!open) return;
    if (!panelRef.current?.contains(document.activeElement)) {
      panelRef.current?.focus({ preventScroll: true });
    }
  }, [open, focusTick]);

  // Load history + live quotas when opened or range changes
  useEffect(() => {
    if (!open) return;
    void loadHistory();
  }, [open, loadHistory]);

  useEffect(() => {
    if (!open) return;
    void refreshWindows(false);
    if (openrouterKey) void refreshOpenRouter(openrouterKey, false);
  }, [open, refreshWindows, refreshOpenRouter, openrouterKey]);

  // Keep relative times fresh while panel is visible
  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [open]);

  useLayoutEffect(() => {
    notifyOverlayLayout();
  }, [open, windowState]);

  useEffect(() => {
    if (!open) return;
    const reclamp = () => {
      const vp = getEffectiveViewport();
      commitWindowState((prev) => ({
        ...prev,
        bounds: clampSettingsBounds(prev.bounds, vp.width, vp.height, "drag", prev.collapsed),
      }));
    };
    reclamp();
    window.addEventListener("resize", reclamp);
    return () => window.removeEventListener("resize", reclamp);
  }, [open, zoomLevel, commitWindowState]);

  useEffect(() => () => activeGestureCleanup.current?.(), []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !open || e.defaultPrevented) return;
      if (useWorkspaceStore.getState().commandPaletteOpen) return;
      const active = document.activeElement;
      if (!active || active === document.body || panelRef.current?.contains(active)) {
        close();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, close]);

  const chatRows = useMemo(() => (open ? loadChatUsage() : []), [open, scanLoading]);
  const quotas = useMemo(() => summarizeQuotas(liveWindows, now), [liveWindows, now]);
  const analytics = useMemo(() => {
    void priceVersion;
    return analyzeUsageRows(agentRows, chatRows, days, priceFor, now);
  }, [agentRows, chatRows, days, priceVersion, now]);

  const budgetAlerts = useMemo(() => {
    const today = dayKey(now);
    const out: { workspaceName: string; level: "warn" | "over"; percent: number }[] = [];
    for (const w of workspaces) {
      const b = budgets[w.id];
      if (!b?.dailyUsd && !b?.dailyTokens) continue;
      const spend = spendOn(ledger, today, w.id);
      const { level, ratio } = budgetLevel(spend, b);
      if (level === "warn" || level === "over") {
        out.push({ workspaceName: w.name, level, percent: Math.round(ratio * 100) });
      }
    }
    return out;
  }, [workspaces, budgets, ledger, now]);

  const searchItems = useMemo(() => {
    const base = SECTIONS.map((sec) => ({
      id: `sec-${sec.id}`,
      label: t(sec.title),
      sub: t(sec.subtitle),
      keywords: `${sec.title} ${sec.subtitle} ${sec.keywords}`,
      section: sec.id,
      source: null as UsageWidgetSource | null,
    }));
    const services = USAGE_WIDGET_SOURCES.map((svc) => ({
      id: `svc-${svc.source}`,
      label: svc.name,
      sub: t("Cuotas y límites"),
      keywords: `${svc.name} ${svc.source} cuota suscripcion`,
      section: "quotas" as UsageSectionId,
      source: svc.source,
    }));
    const models = analytics.byModel.map((m) => ({
      id: `mod-${m.key}`,
      label: m.model,
      sub: t("Modelos y costes"),
      keywords: `${m.model} ${m.source} precio tarifa`,
      section: "models" as UsageSectionId,
      source: null as UsageWidgetSource | null,
    }));
    return [...base, ...services, ...models];
  }, [analytics.byModel]);

  const q = normalizeSearch(query.trim());
  const searchResults = useMemo(
    () => (q ? searchItems.filter((item) => normalizeSearch(`${item.label} ${item.sub} ${item.keywords}`).includes(q)) : []),
    [q, searchItems]
  );

  const toggleMaximize = () => {
    const vp = getEffectiveViewport();
    commitWindowState((prev) => ({
      ...prev,
      collapsed: false,
      maximized: !prev.maximized,
      bounds: clampSettingsBounds(prev.bounds, vp.width, vp.height, "contain", false),
    }));
  };

  const toggleCollapsed = () => {
    const vp = getEffectiveViewport();
    commitWindowState((prev) => {
      const nextCollapsed = !prev.collapsed;
      return {
        ...prev,
        maximized: nextCollapsed ? false : prev.maximized,
        collapsed: nextCollapsed,
        bounds: clampSettingsBounds(prev.bounds, vp.width, vp.height, "drag", nextCollapsed),
      };
    });
  };

  const resetWindowBounds = () => {
    const vp = getEffectiveViewport();
    commitWindowState({
      bounds: defaultSettingsBounds(vp.width, vp.height, vp.topInset, USAGE_DEFAULT_MAX_WIDTH),
      maximized: false,
      collapsed: false,
    });
  };

  const beginDrag = (e: React.PointerEvent | React.MouseEvent, mode: "pointer" | "mouse") => {
    if (e.button !== 0 || isInteractiveTarget(e.target)) return;
    if (mode === "mouse" && activeGestureCleanup.current) return;
    e.stopPropagation();

    activeGestureCleanup.current?.();
    const vp = getEffectiveViewport();
    const startClientX = e.clientX;
    const startClientY = e.clientY;
    let wasMaximized = windowStateRef.current.maximized;
    let origBounds: SettingsWindowBounds = wasMaximized
      ? maximizedSettingsBounds(vp.width, vp.height, vp.topInset)
      : { ...windowStateRef.current.bounds };
    let anchorClientX = startClientX;
    let anchorClientY = startClientY;
    let moved = false;
    /**
     * Mice report hundreds of moves a second. Redrawing the whole panel (charts, the map of the year) and saving its
     * place on each one made it trail the pointer: while dragging, only the window's own left/top change, once per
     * frame; the state and the saved place follow at the drop.
     */
    let pending: SettingsWindowBounds | null = null;
    let frame = 0;
    const paint = () => {
      frame = 0;
      const el = panelRef.current;
      if (el && pending) {
        el.style.left = `${pending.x}px`;
        el.style.top = `${pending.y}px`;
      }
      notifyOverlayLayout();
    };

    const onMove = (ev: PointerEvent | MouseEvent) => {
      const dist = Math.hypot(ev.clientX - startClientX, ev.clientY - startClientY);
      if (!moved && dist < 3) return;
      if (!moved) {
        moved = true;
        setDragging(true);
        useResizeHold.getState().set(true);
        document.body.style.cursor = "grabbing";
      }

      const curVp = getEffectiveViewport();
      if (wasMaximized) {
        wasMaximized = false;
        const maxBounds = maximizedSettingsBounds(curVp.width, curVp.height, curVp.topInset);
        origBounds = restoreFromMaximizedDrag(
          windowStateRef.current.bounds,
          ev.clientX / curVp.zoom,
          ev.clientY / curVp.zoom,
          maxBounds,
          curVp.width,
          curVp.height
        );
        anchorClientX = ev.clientX;
        anchorClientY = ev.clientY;
        commitWindowState((prev) => ({ ...prev, maximized: false, collapsed: false, bounds: origBounds }));
        return;
      }

      const dx = (ev.clientX - anchorClientX) / curVp.zoom;
      const dy = (ev.clientY - anchorClientY) / curVp.zoom;
      const nextBounds = clampSettingsBounds(
        { ...origBounds, x: origBounds.x + dx, y: origBounds.y + dy },
        curVp.width,
        curVp.height,
        "drag",
        windowStateRef.current.collapsed
      );
      pending = nextBounds;
      if (!frame) frame = requestAnimationFrame(paint);
    };

    const cleanup = () => {
      activeGestureCleanup.current = null;
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      if (pending) {
        const dropped = pending;
        pending = null;
        commitWindowState((prev) => ({ ...prev, bounds: dropped }));
      }
      if (moved) {
        setDragging(false);
        useResizeHold.getState().set(false);
        document.body.style.cursor = "";
        notifyOverlayLayout();
      }
      if (mode === "pointer") {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", cleanup);
        window.removeEventListener("pointercancel", cleanup);
      } else {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", cleanup);
      }
      window.removeEventListener("blur", cleanup);
    };

    activeGestureCleanup.current = cleanup;
    if (mode === "pointer") {
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", cleanup);
      window.addEventListener("pointercancel", cleanup);
    } else {
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", cleanup);
    }
    window.addEventListener("blur", cleanup);
  };

  const beginResize = (e: React.PointerEvent | React.MouseEvent, mode: "pointer" | "mouse", dir: ResizeDirection) => {
    if (e.button !== 0 || windowStateRef.current.maximized || windowStateRef.current.collapsed) return;
    if (mode === "mouse" && activeGestureCleanup.current) return;
    e.stopPropagation();
    e.preventDefault();

    activeGestureCleanup.current?.();
    const startClientX = e.clientX;
    const startClientY = e.clientY;
    const startBounds = { ...windowStateRef.current.bounds };
    useResizeHold.getState().set(true);
    document.body.style.cursor = RESIZE_CURSORS[dir];
    // the size changes the layout inside, so it goes through React — but once per frame, and saved at the end
    let pending: SettingsWindowBounds | null = null;
    let frame = 0;

    const onMove = (ev: PointerEvent | MouseEvent) => {
      const curVp = getEffectiveViewport();
      const dx = (ev.clientX - startClientX) / curVp.zoom;
      const dy = (ev.clientY - startClientY) / curVp.zoom;
      pending = resizeSettingsBounds(startBounds, dir, dx, dy, curVp.width, curVp.height);
      if (!frame) {
        frame = requestAnimationFrame(() => {
          frame = 0;
          const next = pending;
          if (next) setWindowState((prev) => ({ ...prev, bounds: next }));
        });
      }
    };

    const cleanup = () => {
      activeGestureCleanup.current = null;
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      if (pending) {
        const final = pending;
        pending = null;
        commitWindowState((prev) => ({ ...prev, bounds: final }));
      }
      useResizeHold.getState().set(false);
      document.body.style.cursor = "";
      notifyOverlayLayout();
      if (mode === "pointer") {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", cleanup);
        window.removeEventListener("pointercancel", cleanup);
      } else {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", cleanup);
      }
      window.removeEventListener("blur", cleanup);
    };

    activeGestureCleanup.current = cleanup;
    if (mode === "pointer") {
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", cleanup);
      window.addEventListener("pointercancel", cleanup);
    } else {
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", cleanup);
    }
    window.addEventListener("blur", cleanup);
  };

  if (!open) return null;

  const vp = getEffectiveViewport();
  const effectiveBounds = windowState.maximized
    ? maximizedSettingsBounds(vp.width, vp.height, vp.topInset)
    : clampSettingsBounds(windowState.bounds, vp.width, vp.height, "drag", windowState.collapsed);
  const compactMode = !windowState.collapsed && effectiveBounds.width < SETTINGS_COMPACT_WIDTH;
  const medium = !windowState.collapsed && !compactMode && effectiveBounds.width < 720;

  const current = SECTIONS.find((sec) => sec.id === section) ?? SECTIONS[0];
  const showRangePicker = section === "overview" || section === "activity" || section === "models";
  const anyLoading = scanLoading || loadingWindows;

  const goTo = (id: UsageSectionId, nextFocus: UsageWidgetSource | null = null) => {
    if (nextFocus) openUsage(id, nextFocus);
    else setUsageSection(id);
    mainRef.current?.scrollTo({ top: 0 });
  };

  const navButton = (active: boolean) =>
    compactMode
      ? `shrink-0 inline-flex items-center gap-1.5 h-7 px-2.5 rounded-lg text-xs font-medium cursor-pointer ${
          active ? "menu-row-active" : "text-[var(--muted-foreground)] hover:text-[var(--foreground)] hover:bg-[var(--secondary)]"
        }`
      : `w-full flex items-center gap-2.5 h-8 px-2.5 rounded-lg text-left text-xs font-medium cursor-pointer ${
          active ? "menu-row-active" : "text-[var(--muted-foreground)] hover:text-[var(--foreground)] hover:bg-[var(--secondary)]"
        }`;

  const ctlBtn =
    "h-7 w-7 rounded-full flex items-center justify-center text-[var(--muted-foreground)] bg-[var(--secondary)] hover:text-[var(--foreground)] hover:bg-[var(--accent)] cursor-pointer";

  const windowControls = (
    <div className="flex items-center gap-1.5 shrink-0">
      <button
        type="button"
        onClick={refreshAll}
        disabled={anyLoading}
        className={ctlBtn}
        title={t("Actualizar datos")}
        aria-label={t("Actualizar datos")}
      >
        <RefreshCw className={`w-3.5 h-3.5 ${anyLoading ? "animate-spin" : ""}`} />
      </button>
      <button
        type="button"
        onClick={toggleCollapsed}
        className={ctlBtn}
        title={t(windowState.collapsed ? "Expandir" : "Contraer")}
        aria-label={t(windowState.collapsed ? "Expandir" : "Contraer")}
      >
        {windowState.collapsed ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronUp className="w-3.5 h-3.5" />}
      </button>
      <button
        type="button"
        onClick={toggleMaximize}
        className={ctlBtn}
        title={t(windowState.maximized ? "Restaurar" : "Maximizar")}
        aria-label={t(windowState.maximized ? "Restaurar" : "Maximizar")}
      >
        {windowState.maximized ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
      </button>
      <button
        type="button"
        onClick={close}
        className={`${ctlBtn} hover:!bg-[#ff5f57] hover:!text-white`}
        title={t("Cerrar (Esc)")}
        aria-label={t("Cerrar")}
      >
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  );

  const searchInput = (
    <label
      className="flex items-center gap-2 h-8 px-2.5 rounded-lg focus-within:shadow-[0_0_0_3px_var(--tint-soft),0_0_0_1px_var(--tint)]"
      style={{ backgroundColor: "color-mix(in srgb, var(--foreground) 7%, transparent)" }}
    >
      <Search className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--muted-foreground)" }} />
      <input
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && query) {
            e.stopPropagation();
            e.nativeEvent.stopImmediatePropagation();
            setQuery("");
          }
          if (e.key === "Enter" && searchResults[0]) {
            goTo(searchResults[0].section, searchResults[0].source);
            setQuery("");
          }
        }}
        placeholder={t("Buscar cuota o modelo")}
        aria-label={t("Buscar cuota o modelo")}
        className="flex-1 min-w-0 bg-transparent text-xs focus:outline-none"
      />
      {query && (
        <button
          type="button"
          onClick={() => setQuery("")}
          aria-label={t("Borrar búsqueda")}
          className="cursor-pointer"
          style={{ color: "var(--muted-foreground)" }}
        >
          <X className="w-3 h-3" />
        </button>
      )}
    </label>
  );

  const rangePicker = (
    <div className="inline-flex rounded-full p-0.5 border shrink-0" style={{ borderColor: "var(--border)", background: "var(--secondary)" }}>
      {RANGES.map((r) => (
        <button
          key={r.days}
          type="button"
          onClick={() => setDays(r.days)}
          className={`h-6 rounded-full px-2.5 text-[11px] font-medium cursor-pointer transition-colors ${
            days === r.days ? "menu-row-active" : "text-[var(--muted-foreground)] hover:text-[var(--foreground)]"
          }`}
        >
          {t(r.label)}
        </button>
      ))}
    </div>
  );

  const dragBarProps = {
    "data-settings-drag": "true",
    onPointerDown: (e: React.PointerEvent) => beginDrag(e, "pointer"),
    onMouseDown: (e: React.MouseEvent) => beginDrag(e, "mouse"),
    onDoubleClick: (e: React.MouseEvent) => {
      if (isInteractiveTarget(e.target)) return;
      if (windowState.collapsed) toggleCollapsed();
      else toggleMaximize();
    },
  };

  return (
    <div
      ref={panelRef}
      tabIndex={-1}
      role="dialog"
      aria-label={t("Uso de IA")}
      data-usage-panel="true"
      data-compact={compactMode ? "true" : undefined}
      data-collapsed={windowState.collapsed ? "true" : undefined}
      style={{
        left: effectiveBounds.x,
        top: effectiveBounds.y,
        width: effectiveBounds.width,
        height: windowState.collapsed ? SETTINGS_COLLAPSED_HEIGHT : effectiveBounds.height,
        zIndex: 1061,
        backgroundColor: "var(--background)",
        color: "var(--foreground)",
        borderColor: "var(--border)",
      }}
      className={`sheet-enter settings-panel fixed rounded-2xl border shadow-2xl flex select-none outline-none overflow-hidden ${
        compactMode ? "flex-col" : "flex-row"
      } ${dragging ? "cursor-grabbing" : ""}`}
    >
      {windowState.collapsed ? (
        <div
          {...dragBarProps}
          className="flex-1 flex items-center justify-between gap-3 px-4 h-full cursor-grab active:cursor-grabbing"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="text-sm font-bold tracking-tight shrink-0">{t("Uso de IA")}</span>
            {quotas.tightest?.highestPct != null ? (
              <span
                className="rounded-full px-2 py-0.5 font-mono text-[11px] tabular-nums truncate"
                style={{
                  background: "var(--secondary)",
                  color: quotaTone(quotas.tightest.highestPct),
                }}
              >
                {`${quotas.tightest.name} ${Math.round(quotas.tightest.highestPct)} %`}
              </span>
            ) : (
              <span className="text-xs truncate" style={{ color: "var(--muted-foreground)" }}>
                · {compact(analytics.totals.total)} tokens
              </span>
            )}
          </div>
          {windowControls}
        </div>
      ) : (
        <>
          <aside
            style={{ backgroundColor: "var(--card)", borderColor: "var(--border)" }}
            className={`settings-aside shrink-0 flex flex-col ${
              compactMode
                ? "w-full border-b px-3.5 pt-3 pb-2.5 gap-2"
                : `${medium ? "w-44" : "w-56"} border-r p-3 gap-2.5`
            }`}
          >
            {compactMode ? (
              <div {...dragBarProps} className="flex items-center justify-between gap-2 cursor-grab active:cursor-grabbing">
                <span className="text-[16px] font-bold tracking-tight pl-1">{t("Uso de IA")}</span>
                {windowControls}
              </div>
            ) : (
              <div
                {...dragBarProps}
                className="px-2 pt-1 h-9 flex items-center text-[19px] font-bold tracking-tight cursor-grab active:cursor-grabbing"
              >
                {t("Uso de IA")}
              </div>
            )}

            {searchInput}

            <nav
              className={
                compactMode
                  ? q
                    ? "max-h-40 overflow-y-auto space-y-0.5"
                    : "flex items-center gap-1 overflow-x-auto no-scrollbar pb-0.5"
                  : "space-y-0.5 overflow-y-auto min-h-0 flex-1"
              }
              aria-label={t("Secciones de uso de IA")}
            >
              {q ? (
                searchResults.length ? (
                  searchResults.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        goTo(item.section, item.source);
                        setQuery("");
                      }}
                      className="w-full text-left px-2.5 py-1.5 rounded-md text-xs cursor-pointer hover:bg-[var(--secondary)]"
                    >
                      <span className="block truncate">{item.label}</span>
                      <span className="block text-[11px] truncate" style={{ color: "var(--muted-foreground)" }}>
                        {item.sub}
                      </span>
                    </button>
                  ))
                ) : (
                  <p className="px-2.5 py-2 text-[11px]" style={{ color: "var(--muted-foreground)" }}>
                    {t("Sin resultados")}
                  </p>
                )
              ) : (
                SECTIONS.map((item) => {
                  const Icon = item.icon;
                  const isActive = section === item.id;
                  const hasQuotaAlert = item.id === "quotas" && quotas.criticalCount > 0;
                  const hasBudgetAlert = item.id === "budgets" && budgetAlerts.length > 0;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => goTo(item.id, null)}
                      aria-current={isActive ? "page" : undefined}
                      className={navButton(isActive)}
                    >
                      <Icon className="w-3.5 h-3.5 shrink-0" />
                      <span className="truncate flex-1">{t(item.title)}</span>
                      {(hasQuotaAlert || hasBudgetAlert) && (
                        <span
                          className="h-2 w-2 rounded-full shrink-0"
                          style={{ background: "var(--destructive)" }}
                          aria-hidden="true"
                        />
                      )}
                    </button>
                  );
                })
              )}
            </nav>

            {!compactMode && (
              <div
                className="mt-auto pt-2.5 border-t px-2 space-y-1 text-[10.5px]"
                style={{ borderColor: "var(--border)", color: "var(--muted-foreground)" }}
              >
                <p className="truncate">
                  {quotas.activeCount > 0
                    ? t("{n} servicio(s) con cuota activa", { n: quotas.activeCount })
                    : t("Sin cuotas activas")}
                </p>
                {lastUpdatedAt && (
                  <p className="truncate">
                    {t("Actualizado {age}", { age: formatRelativeAge(lastUpdatedAt, now) })}
                  </p>
                )}
              </div>
            )}
          </aside>

          <div className="flex-1 flex flex-col min-w-0 min-h-0">
            <header
              {...dragBarProps}
              style={{ borderColor: "var(--border)" }}
              className={`border-b flex items-center justify-between gap-3 shrink-0 cursor-grab active:cursor-grabbing ${
                compactMode ? "min-h-11 py-2 px-4 flex-wrap" : medium ? "h-14 pl-5 pr-4" : "h-14 pl-7 pr-5"
              }`}
            >
              <div className="flex items-baseline gap-2.5 min-w-0">
                <h2 className={`${compactMode ? "text-[15px]" : "text-[17px]"} font-semibold tracking-tight shrink-0`}>
                  {t(current.title)}
                </h2>
                <p className="text-xs truncate" style={{ color: "var(--muted-foreground)" }}>
                  {t(current.subtitle)}
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {showRangePicker && rangePicker}
                {!compactMode && windowControls}
              </div>
            </header>

            <main ref={mainRef} className={`flex-1 overflow-y-auto ${compactMode ? "px-4 py-4" : medium ? "px-5 py-5" : "px-7 py-6"}`}>
              <div key={section} className="view-enter max-w-3xl mx-auto space-y-6">
                {scanError && (
                  <p className="text-xs rounded-lg border px-3 py-2" style={{ color: "var(--destructive)", borderColor: "var(--destructive)" }}>
                    {scanError}
                  </p>
                )}

                {section === "overview" && (
                  <UsageOverviewSection
                    quotas={quotas}
                    analytics={analytics}
                    openrouterData={openrouter.data}
                    hasOpenRouterKey={Boolean(openrouterKey)}
                    focusSource={focusSource}
                    now={now}
                    budgetAlerts={budgetAlerts}
                    onNavigate={(nextSec, nextSrc) => goTo(nextSec, nextSrc ?? null)}
                  />
                )}

                {section === "quotas" && (
                  <UsageQuotasSection
                    quotas={quotas}
                    loadingWindows={loadingWindows}
                    lastUpdatedAt={lastUpdatedAt}
                    openrouter={openrouter}
                    openrouterKey={openrouterKey}
                    focusSource={focusSource}
                    now={now}
                    onRefreshAll={() => void refreshWindows(true)}
                    onRefreshOpenRouter={() => void refreshOpenRouter(openrouterKey, true)}
                    onClearFocus={clearUsageFocusSource}
                  />
                )}

                {section === "activity" && (
                  <UsageActivitySection
                    agentRows={agentRows}
                    chatRows={chatRows}
                    days={days}
                    priceVersion={priceVersion}
                  />
                )}

                {section === "daily" && <UsageDailySection chatRows={chatRows} priceVersion={priceVersion} />}

                {section === "models" && (
                  <UsageModelsSection
                    analytics={analytics}
                    loading={scanLoading}
                    onPricesChanged={() => setPriceVersion((v) => v + 1)}
                  />
                )}

                {section === "budgets" && <UsageBudgetsSection />}

                {section === "widget" && (
                  <UsageWidgetSection
                    quotas={quotas}
                    analytics={analytics}
                    onResetWindowBounds={resetWindowBounds}
                  />
                )}
              </div>
            </main>
          </div>
        </>
      )}

      {!windowState.maximized && !windowState.collapsed && (
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 z-30" style={{ animation: "none" }}>
          {RESIZE_HANDLES.map(({ dir, className, cornerGrip }) => (
            <div
              key={dir}
              data-settings-resize={dir}
              onPointerDown={(e) => beginResize(e, "pointer", dir)}
              onMouseDown={(e) => beginResize(e, "mouse", dir)}
              onDoubleClick={
                cornerGrip
                  ? (e) => {
                      e.stopPropagation();
                      resetWindowBounds();
                    }
                  : undefined
              }
              title={cornerGrip ? t("Arrastra para redimensionar · doble clic para restablecer") : undefined}
              className={`pointer-events-auto absolute ${className}`}
            >
              {cornerGrip && <GripHorizontal className="w-3.5 h-3.5 -rotate-45" />}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
