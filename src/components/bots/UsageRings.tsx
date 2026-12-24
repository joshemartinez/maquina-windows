import React, { useEffect, useRef, useState } from "react";
import { ArrowUpRight, CalendarDays, RefreshCw, Settings2 } from "lucide-react";
import { AnchoredPopover } from "../ui/kit";
import { DockPopupMenu } from "../dock/Dock";
import { AGENTS, Logo } from "../layout/AgentLauncher";
import { isTauriEnvironment } from "../../lib/tauriBridge";
import { t } from "../../lib/i18n";
import { quotaRings } from "../../lib/usageQuota";
import { USAGE_WIDGET_SOURCES, type UsageWidgetSource } from "../../lib/usageWidget";
import { quotaTone, type UsageWindowLimit, type UsageWindowsData } from "../../lib/usageAnalytics";
import { useSettingsStore } from "../../store/useSettingsStore";
import { useUiStore } from "../../store/useUiStore";
import { useUsageLiveStore } from "../../store/useUsageLiveStore";
import { Toggle } from "../settings/settingsUi";
import { MINI_MAP_SOURCES, UsageMiniMap } from "../usage/UsageMiniMap";

const REFRESH_MS = 60_000;
const tokens = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} M` : n >= 1e3 ? `${Math.round(n / 1e3)} k` : String(n));
const amount = (n: number, unit: UsageWindowsData["unit"]) =>
  unit === "turns" ? t(n === 1 ? "{n} turno" : "{n} turnos", { n }) : `${tokens(n)} tokens`;

export function resetText(at: number | null, weekly: boolean): string {
  if (!at) return "";
  const d = new Date(at);
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const day = d.toLocaleDateString([], { weekday: "long", day: "numeric", month: "short" });
  const mins = Math.round(Math.abs(at - Date.now()) / 60_000);
  const span = mins < 60 ? `${mins} min` : mins < 24 * 60 ? `${Math.round(mins / 60)} h` : `${Math.round(mins / (24 * 60))} días`;
  if (at <= Date.now()) {
    return weekly
      ? `la ventana se restableció el ${day} a las ${time} (hace ${span})`
      : `se restableció a las ${time} (hace ${span}) · se actualizará en el próximo informe`;
  }
  return weekly
    ? `se restablece el ${day} a las ${time} (en ${span})`
    : `se restablece a las ${time} (en ${span})`;
}

/** What a limit is called: the 5-hour window, the weekly one, or the monthly one (Vibe Code) */
export const windowLabel = (limit: UsageWindowLimit | null): string =>
  !limit ? "" : limit.window_minutes <= 300 ? t("Cuota de 5 h") : limit.window_minutes >= 43_200 ? t("Cuota mensual") : t("Cuota semanal");

const LimitRow: React.FC<{ label: string; limit: UsageWindowLimit }> = ({ label, limit }) => {
  // a window that already ended has renewed; the percent of its last report is history
  const renewed = limit.resets_at != null && limit.resets_at <= Date.now();
  const pct = renewed ? 0 : limit.used_percent;
  return (
    <div className="space-y-1">
      <div className="flex items-baseline justify-between gap-3 text-[12px]">
        <span className="truncate text-[var(--muted-foreground)]">{label}</span>
        <span className="shrink-0 font-mono tabular-nums text-[var(--foreground)]">{`${Math.round(pct)} %`}</span>
      </div>
      <div className="h-1 overflow-hidden rounded-full bg-[var(--secondary)]">
        <div className="h-full rounded-full" style={{ width: `${Math.min(100, pct)}%`, background: quotaTone(pct) }} />
      </div>
      {limit.resets_at && <p className="text-[11px] text-[var(--muted-foreground)]">{resetText(limit.resets_at, limit.window_minutes >= 10_080)}</p>}
    </div>
  );
};

/** The cells of a pixel circle (midpoint algorithm, the "Minecraft circle"), each with where it sits clockwise from
 *  the top as a fraction of the turn. */
function pixelCircle(center: number, radius: number): { x: number; y: number; at: number }[] {
  const cells = new Map<string, { x: number; y: number; at: number }>();
  let x = radius;
  let y = 0;
  let err = 1 - radius;
  while (x >= y) {
    for (const [dx, dy] of [[x, y], [y, x], [-y, x], [-x, y], [-x, -y], [-y, -x], [y, -x], [x, -y]]) {
      const turn = Math.atan2(dx, -dy) / (2 * Math.PI); // 0 at the top, growing clockwise
      cells.set(`${dx},${dy}`, { x: center + dx, y: center + dy, at: turn < 0 ? turn + 1 : turn });
    }
    y++;
    if (err < 0) err += 2 * y + 1;
    else {
      x--;
      err += 2 * (y - x) + 1;
    }
  }
  return [...cells.values()];
}

/** QuotaRing for the TUI style: both rings drawn in 2px pixels, filled cell by cell like the smooth version. */
const PixelQuotaRing: React.FC<{ session: number | null; weekly: number | null; size: number; children: React.ReactNode }> = ({
  session,
  weekly,
  size,
  children,
}) => {
  const grid = Math.max(9, Math.round(size / 2) | 1); // odd, so the rings have a centre pixel
  const center = (grid - 1) / 2;
  const outer = center - 1;
  const inner = outer - 2;
  const ring = (value: number | null, radius: number, key: string) =>
    pixelCircle(center, radius).map(({ x, y, at }) => {
      // the coloured part is what is left of the quota, clockwise from the top, as in the smooth ring
      const lit = value !== null && value < 1 && at < 1 - value;
      return (
        <rect key={`${key}-${x}-${y}`} x={x} y={y} width={1} height={1}
          fill={lit ? quotaTone(value! * 100) : "currentColor"} fillOpacity={lit ? 1 : 0.16} />
      );
    });
  return (
    <span className="relative inline-flex items-center justify-center shrink-0" style={{ width: size, height: size }}>
      <svg width={size} height={size} viewBox={`0 0 ${grid} ${grid}`} shapeRendering="crispEdges" aria-hidden="true">
        {ring(weekly, outer, "weekly")}
        {ring(session, inner, "session")}
      </svg>
      <span className="absolute inset-0 flex items-center justify-center">{children}</span>
    </span>
  );
};

/** Outer ring: weekly/monthly quota. Inner ring: five-hour quota. */
export const QuotaRing: React.FC<{
  session: number | null;
  weekly: number | null;
  size?: number;
  children: React.ReactNode;
}> = ({ session, weekly, size = 34, children }) => {
  const tui = useSettingsStore((s) => s.uiStyle === "tui");
  if (tui) return <PixelQuotaRing session={session} weekly={weekly} size={size}>{children}</PixelQuotaRing>;
  return <SmoothQuotaRing session={session} weekly={weekly} size={size}>{children}</SmoothQuotaRing>;
};

const SmoothQuotaRing: React.FC<{
  session: number | null;
  weekly: number | null;
  size: number;
  children: React.ReactNode;
}> = ({ session, weekly, size, children }) => {
  const scale = size / 34;
  const stroke = 2.5 * scale;
  const outerR = 15 * scale;
  const innerR = 11.5 * scale;
  const circle = (value: number | null, radius: number, key: string) => {
    const circumference = 2 * Math.PI * radius;
    return (
      <React.Fragment key={key}>
        <circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke="currentColor" strokeOpacity={0.12} strokeWidth={stroke} />
        {value !== null && value < 1 && (
          <circle
            cx={size / 2}
            cy={size / 2}
            r={radius}
            fill="none"
            stroke={quotaTone(value * 100)}
            strokeWidth={stroke}
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={circumference * value}
            style={{ transition: "stroke-dashoffset 0.4s ease" }}
          />
        )}
      </React.Fragment>
    );
  };
  return (
    <span className="relative inline-flex items-center justify-center shrink-0" style={{ width: size, height: size }}>
      <svg width={size} height={size} className="-rotate-90">
        {circle(weekly, outerR, "weekly")}
        {circle(session, innerR, "session")}
      </svg>
      <span className="absolute inset-0 flex items-center justify-center">{children}</span>
    </span>
  );
};

/** `vertical`: one ring under another, for the narrow rail of the bots when their panel is folded */
export const UsageRings: React.FC<{ className?: string; buttonClassName?: string; vertical?: boolean }> = ({
  className = "",
  buttonClassName = "",
  vertical = false,
}) => {
  const enabled = useSettingsStore((s) => s.showAiUsageWidget);
  const sources = useSettingsStore((s) => s.usageWidgetSources);
  const rows = useUsageLiveStore((s) => s.windows);
  const refreshWindows = useUsageLiveStore((s) => s.refreshWindows);
  const [open, setOpen] = useState<{ source: UsageWidgetSource; anchor: DOMRect } | null>(null);
  const [configureAnchor, setConfigureAnchor] = useState<DOMRect | null>(null);
  /** the short glass menu of a right click: where it opened and which ring (if any) it belongs to */
  const [menu, setMenu] = useState<{ anchor: DOMRect; source: UsageWidgetSource | null } | null>(null);
  const configureRef = useRef<HTMLButtonElement>(null);
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});

  useEffect(() => {
    setOpen((current) => (current && !sources.includes(current.source) ? null : current));
  }, [sources]);

  useEffect(() => {
    if (!enabled || !isTauriEnvironment()) {
      if (!enabled) {
        setOpen(null);
        setConfigureAnchor(null);
        setMenu(null);
      }
      return;
    }
    void refreshWindows(true);
    const timer = window.setInterval(() => void refreshWindows(true), REFRESH_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [enabled, refreshWindows]);

  if (!enabled) return null;

  const openFullPanel = (
    event: React.MouseEvent | null,
    section: "overview" | "quotas" | "daily" | "widget" = "overview",
    focusSource: UsageWidgetSource | null = null
  ) => {
    event?.preventDefault();
    event?.stopPropagation();
    setOpen(null);
    setConfigureAnchor(null);
    useUiStore.getState().openUsage(section, focusSource);
  };

  /** Right click: a short menu in the dock's glass style instead of the whole panel */
  const openMenu = (event: React.MouseEvent, source: UsageWidgetSource | null) => {
    event.preventDefault();
    event.stopPropagation();
    setOpen(null);
    setConfigureAnchor(null);
    const target = event.currentTarget.getBoundingClientRect();
    // on the row's gap there is no button: point at the click itself
    const anchor = source || event.currentTarget === configureRef.current ? target : new DOMRect(event.clientX, event.clientY, 0, 0);
    setMenu({ anchor, source });
  };

  const visibleRows = rows.filter((row) => sources.includes(row.source));
  const selected = open && visibleRows.find((row) => row.source === open.source);
  const selectedName = selected ? USAGE_WIDGET_SOURCES.find((item) => item.source === selected.source)!.name : "";
  const selectedRings = selected ? quotaRings(selected) : null;
  const selectedHasQuota = Boolean(selectedRings && (selectedRings.session !== null || selectedRings.weekly !== null));

  return (
    <div
      data-native-overlay="clip"
      onContextMenu={(event) => openMenu(event, null)}
      className={`flex items-center gap-1.5 ${vertical ? "flex-col py-1" : "px-1"} ${className}`}
    >
      {visibleRows.map((row) => {
        const cli = USAGE_WIDGET_SOURCES.find((item) => item.source === row.source)!;
        const agent = AGENTS.find((item) => item.id === cli.id);
        const rings = quotaRings(row);
        const details = [
          rings.session === null ? null : `${t("Cuota de 5 h")}: ${Math.round(rings.session * 100)} %`,
          rings.weekly === null ? null : `${windowLabel(row.secondary)}: ${Math.round(rings.weekly * 100)} %`,
        ]
          .filter(Boolean)
          .join(" · ");
        return (
          <button
            key={row.source}
            ref={(element) => {
              refs.current[row.source] = element;
            }}
            type="button"
            onClick={(event) => {
              setConfigureAnchor(null);
              setOpen(open?.source === row.source ? null : { source: row.source, anchor: event.currentTarget.getBoundingClientRect() });
            }}
            onContextMenu={(event) => openMenu(event, row.source)}
            title={details ? `${cli.name}: ${details}` : `${cli.name}: ${t("Sin datos de cuota")}`}
            aria-label={t("Uso de {name}", { name: cli.name })}
            className={`inline-flex h-[34px] w-[34px] items-center justify-center rounded-full cursor-pointer hover:opacity-80 ${buttonClassName}`}
          >
            <QuotaRing session={rings.session} weekly={rings.weekly}>
              {agent && <Logo agent={agent} className="h-3 w-3" mono />}
            </QuotaRing>
          </button>
        );
      })}
      <button
        ref={configureRef}
        type="button"
        aria-label={t("Configurar uso de IA")}
        title={t("Configurar uso de IA")}
        aria-haspopup="dialog"
        aria-expanded={!!configureAnchor}
        onClick={(event) => {
          setOpen(null);
          setConfigureAnchor(configureAnchor ? null : event.currentTarget.getBoundingClientRect());
        }}
        onContextMenu={(event) => openMenu(event, null)}
        className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)] focus-visible:outline-2 focus-visible:outline-[var(--ring)] cursor-pointer"
      >
        <Settings2 className="h-3.5 w-3.5" />
      </button>
      {menu && (
        <DockPopupMenu
          anchor={menu.anchor}
          label={t("Uso de IA")}
          onClose={() => setMenu(null)}
          rows={[
            {
              label: t("Panel completo"),
              icon: <ArrowUpRight className="h-3.5 w-3.5" />,
              onClick: () => openFullPanel(null, menu.source ? "quotas" : "overview", menu.source),
            },
            {
              label: t("Uso diario"),
              icon: <CalendarDays className="h-3.5 w-3.5" />,
              onClick: () => openFullPanel(null, "daily", null),
            },
            {
              label: t("Configurar servicios"),
              icon: <Settings2 className="h-3.5 w-3.5" />,
              onClick: () => {
                const gear = configureRef.current?.getBoundingClientRect();
                if (gear) setConfigureAnchor(gear);
              },
            },
            {
              label: t("Actualizar"),
              icon: <RefreshCw className="h-3.5 w-3.5" />,
              onClick: () => void refreshWindows(true),
            },
          ]}
        />
      )}
      {configureAnchor && (
        <AnchoredPopover
          anchor={configureAnchor}
          placement="above"
          label={t("Configurar uso de IA")}
          onClose={() => setConfigureAnchor(null)}
          ignoreEl={configureRef.current}
          width={280}
        >
          <p className="text-[13px] font-medium text-[var(--foreground)]">{t("Servicios visibles")}</p>
          <p className="text-[11px] leading-relaxed text-[var(--muted-foreground)]">{t("Elige qué servicios aparecen en Terminal, Espacios y Bots.")}</p>
          <div className="space-y-1">
            {USAGE_WIDGET_SOURCES.map((source) => {
              const agent = AGENTS.find((item) => item.id === source.id);
              return (
                <div key={source.source} className="flex items-center gap-2.5 rounded-lg px-2 py-2 text-[12px] text-[var(--foreground)] hover:bg-[var(--secondary)]">
                  {agent && <Logo agent={agent} className="h-4 w-4" mono />}
                  <span className="flex-1">{source.name}</span>
                  <Toggle
                    checked={sources.includes(source.source)}
                    label={source.name}
                    onChange={(checked) => {
                      const current = useSettingsStore.getState().usageWidgetSources;
                      const next = checked ? [...current, source.source] : current.filter((item) => item !== source.source);
                      useSettingsStore
                        .getState()
                        .updatePreferences({ usageWidgetSources: USAGE_WIDGET_SOURCES.map((item) => item.source).filter((item) => next.includes(item)) });
                    }}
                  />
                </div>
              );
            })}
          </div>
          <button
            type="button"
            onClick={(event) => openFullPanel(event, "overview", null)}
            className="mt-1 flex w-full items-center justify-center gap-1.5 rounded-lg border border-[var(--border)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--foreground)] hover:bg-[var(--secondary)] cursor-pointer"
          >
            <span>{t("Abrir panel completo de uso de IA")}</span>
            <ArrowUpRight className="h-3.5 w-3.5 opacity-70" />
          </button>
        </AnchoredPopover>
      )}
      {open && selected && (
        <AnchoredPopover
          anchor={open.anchor}
          placement="above"
          label={t("Uso de {name}", { name: selectedName })}
          onClose={() => setOpen(null)}
          ignoreEl={refs.current[selected.source]}
          width={MINI_MAP_SOURCES.has(selected.source) ? 284 : 260}
        >
          <p className="text-[13px] font-medium text-[var(--foreground)]">{selectedName}</p>
          {selectedHasQuota ? (
            <>
              {selectedRings?.session !== null && selected.primary && (
                <LimitRow label={`${t("Cuota de 5 h")}${selected.primary.label ? ` · ${selected.primary.label}` : ""}`} limit={selected.primary} />
              )}
              {selectedRings?.weekly !== null && selected.secondary && (
                <LimitRow label={`${windowLabel(selected.secondary)}${selected.secondary.label ? ` · ${selected.secondary.label}` : ""}`} limit={selected.secondary} />
              )}
            </>
          ) : (
            <p className="text-[11px] leading-relaxed text-[var(--muted-foreground)]">
              {selected.source === "codex"
                ? t("Codex no ha anotado su cuota en las últimas horas.")
                : selected.source === "claude-code"
                  ? t("Claude Code no devolvió datos de cuota.")
                  : selected.source === "opencode"
                    ? t("Sin cuota que mostrar: las cuotas de 5 h y semanales son de OpenCode Go; con tu propia clave de API (Mistral, etc.) solo se registra el consumo.")
                    : selected.source === "mistral"
                      ? t("La cuota mensual de Vibe Code no llegó: ejecuta vibe --setup una vez con tu cuenta de Mistral.")
                      : t("Antigravity no devolvió datos de cuota.")}
            </p>
          )}
          {selected.source !== "mistral" && (
            <div className="grid grid-cols-2 gap-2 text-[12px]">
              <div className="rounded-md border border-[var(--border)] px-2 py-1.5">
                <p className="text-[11px] text-[var(--muted-foreground)]">{selected.source === "opencode" ? t("Hoy") : t("Últimas 5 h")}</p>
                <p className="font-mono tabular-nums text-[var(--foreground)]">{amount(selected.last_5h, selected.unit)}</p>
              </div>
              <div className="rounded-md border border-[var(--border)] px-2 py-1.5">
                <p className="text-[11px] text-[var(--muted-foreground)]">{t("Últimos 7 días")}</p>
                <p className="font-mono tabular-nums text-[var(--foreground)]">{amount(selected.last_7d, selected.unit)}</p>
              </div>
            </div>
          )}
          {MINI_MAP_SOURCES.has(selected.source) && <UsageMiniMap source={selected.source} onOpen={() => openFullPanel(null, "daily", selected.source)} />}
          <button
            type="button"
            onClick={(event) => openFullPanel(event, "quotas", selected.source)}
            className="mt-0.5 flex w-full items-center justify-center gap-1.5 rounded-lg border border-[var(--border)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--foreground)] hover:bg-[var(--secondary)] cursor-pointer"
          >
            <span>{t("Abrir panel completo")}</span>
            <ArrowUpRight className="h-3 w-3 opacity-70" />
          </button>
        </AnchoredPopover>
      )}
    </div>
  );
};
