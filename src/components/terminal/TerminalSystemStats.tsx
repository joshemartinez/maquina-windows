import React, { useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Cpu, Feather, HardDrive, MemoryStick, Microchip, Monitor, Settings2, Waves, Zap } from "lucide-react";
import { AnchoredPopover, Segmented } from "../ui/kit";
import { DockPopupMenu } from "../dock/Dock";
import { MemoryCleanerPanel } from "./MemoryCleanerPanel";
import { useMemoryCleanerStore } from "../../store/useMemoryCleanerStore";
import { Bar, Ring, Spark } from "../widgets/pack/ui";
import { systemStats, type SysStats } from "../../lib/tauriBridge";
import { useSettingsStore } from "../../store/useSettingsStore";
import {
  formatBytes,
  formatRate,
  formatUptime,
  isSysStatsPayload,
  normalizeGpu,
  normalizeProcessCpu,
  primaryDisk,
  safePercent,
  usageToneColor,
  type NormalizedGpuSample,
} from "../../lib/systemStatsFormat";
import { t } from "../../lib/i18n";

const POLL_MS = 2000;
const HISTORY = 60;

/** Last sample kept at module level so switching views restores values without flicker. */
let lastStats: SysStats | null = null;
let lastCpuHistory: number[] = [];
let lastGpuHistory: number[] = [];
let lastNetHistory: number[] = [];
/** The popover reopens on the tab it was left on. */
let lastTab: "machine" | "memory" = "machine";

function coreSummary(stats: SysStats): string {
  const logical = stats.cores.length;
  const physical = stats.physical_cores;
  if (physical && physical !== logical) {
    return t("{physical} núcleos · {logical} hilos", { physical, logical });
  }
  return t("{n} núcleos", { n: logical });
}

/**
 * Compact PC telemetry button on the bottom-left of Terminal's status bar,
 * expanding into an anchored popover with CPU, RAM, swap, disks, network, and top processes.
 */
export const TerminalSystemStats: React.FC<{ active: boolean }> = ({ active }) => {
  const showCpu = useSettingsStore((s) => s.showCpuWidget);
  const showRam = useSettingsStore((s) => s.showRamWidget);
  const showGpu = useSettingsStore((s) => s.showGpuWidget);
  const enabled = showCpu || showRam || showGpu;
  const [stats, setStats] = useState<SysStats | null>(lastStats);
  const [error, setError] = useState<string | null>(null);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const [tab, setTabState] = useState<"machine" | "memory">(lastTab);
  const [menu, setMenu] = useState<DOMRect | null>(null);
  const memoryAuto = useSettingsStore((s) => s.memoryCleaner.auto);
  const [, redraw] = useState(0);
  const setTab = (next: "machine" | "memory") => {
    lastTab = next;
    setTabState(next);
  };
  const openMemorySettings = () => {
    setAnchor(null);
    useSettingsStore.getState().openSettings("terminalMemory");
  };
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!enabled) {
      setAnchor(null);
      setMenu(null);
    }
  }, [enabled]);

  useEffect(() => {
    if (!active || !enabled) return;
    let alive = true;
    let timer: number | null = null;

    const poll = () => {
      if (document.hidden) return;
      void systemStats()
        .then((next) => {
          if (!alive || !isSysStatsPayload(next)) return;
          lastStats = next;
          lastCpuHistory = [...lastCpuHistory, next.cpu].slice(-HISTORY);
          const nextGpu = normalizeGpu(next.gpu ?? next.gpus?.[0]);
          if (nextGpu?.usage !== null && nextGpu?.usage !== undefined) {
            lastGpuHistory = [...lastGpuHistory, nextGpu.usage].slice(-HISTORY);
          }
          lastNetHistory = [...lastNetHistory, next.net_rx + next.net_tx].slice(-HISTORY);
          setStats(next);
          setError(null);
          redraw((n) => n + 1);
        })
        .catch((err) => {
          if (alive) setError(String(err).replace(/^Error:\s*/, ""));
        });
    };

    const start = () => {
      poll();
      if (timer === null) timer = window.setInterval(poll, POLL_MS);
    };

    const onVisibility = () => {
      if (document.hidden) {
        if (timer !== null) {
          window.clearInterval(timer);
          timer = null;
        }
      } else {
        start();
      }
    };

    if (!document.hidden) start();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      alive = false;
      if (timer !== null) window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [active, enabled]);

  if (!enabled) return null;

  const cpuPct = stats ? Math.min(100, Math.max(0, stats.cpu)) : 0;
  const memPct = stats ? safePercent(stats.mem_used, stats.mem_total) : 0;
  const swapPct = stats ? safePercent(stats.swap_used, stats.swap_total) : 0;
  const gpus = (stats?.gpus?.length ? stats.gpus : stats?.gpu ? [stats.gpu] : [])
    .map((g) => normalizeGpu(g))
    .filter((g): g is NormalizedGpuSample => g !== null);
  const primaryGpu = (stats?.gpu ? normalizeGpu(stats.gpu) : null) ?? gpus[0] ?? null;
  const orderedGpus = primaryGpu ? [primaryGpu, ...gpus.filter((g) => g.name !== primaryGpu.name)] : gpus;
  const gpuTonePct = primaryGpu?.usage ?? primaryGpu?.vramPct ?? 0;
  const gpuBarText =
    primaryGpu?.usage !== null && primaryGpu?.usage !== undefined
      ? `${Math.round(primaryGpu.usage)}%`
      : primaryGpu?.vramPct !== null && primaryGpu?.vramPct !== undefined
        ? `${Math.round(primaryGpu.vramPct)}%`
        : "--";
  const showGpuItem = showGpu && (primaryGpu !== null || (!showCpu && !showRam));
  const mainDisk = stats ? primaryDisk(stats.disks) : null;
  const mainDiskPct = mainDisk ? safePercent(mainDisk.used, mainDisk.total) : 0;

  const summaryTitle = stats
    ? [
        stats.host || t("este equipo"),
        showCpu ? `CPU ${Math.round(cpuPct)}%` : null,
        showRam ? `RAM ${Math.round(memPct)}% (${formatBytes(stats.mem_used)} / ${formatBytes(stats.mem_total)})` : null,
        showGpu && primaryGpu
          ? `GPU ${gpuBarText}${primaryGpu.vramUsed !== null && primaryGpu.vramTotal !== null ? ` (${formatBytes(primaryGpu.vramUsed)} / ${formatBytes(primaryGpu.vramTotal)})` : ""} · ${primaryGpu.name}`
          : null,
        `${t("Red")} ↓ ${formatRate(stats.net_rx)} ↑ ${formatRate(stats.net_tx)}`,
        mainDisk ? `${mainDisk.mount} ${Math.round(mainDiskPct)}%` : null,
        t("Clic para ver detalles del equipo"),
      ]
        .filter(Boolean)
        .join(" · ")
    : error ?? t("Leyendo el sistema…");

  return (
    <div data-native-overlay="clip" className="terminal-system-wrap shrink-0">
      <button
        ref={buttonRef}
        type="button"
        className={`terminal-system-btn${anchor ? " is-open" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={!!anchor}
        aria-label={t("Estado del equipo")}
        title={summaryTitle}
        onClick={(event) => setAnchor(anchor ? null : event.currentTarget.getBoundingClientRect())}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          setAnchor(null);
          setMenu(event.currentTarget.getBoundingClientRect());
        }}
      >
        {stats ? (
          <>
            {showCpu && (
              <span className="terminal-sys-item">
                <span className="terminal-sys-dot" style={{ background: usageToneColor(cpuPct) }} aria-hidden="true" />
                <Cpu size={12} aria-hidden="true" />
                <span className="terminal-sys-label">CPU</span>
                <span className="terminal-sys-val">{`${Math.round(cpuPct)}%`}</span>
              </span>
            )}
            {showCpu && showRam && <span className="terminal-sys-sep" aria-hidden="true" />}
            {showRam && (
              <span className="terminal-sys-item">
                {!showCpu && <span className="terminal-sys-dot" style={{ background: usageToneColor(memPct) }} aria-hidden="true" />}
                <MemoryStick size={12} aria-hidden="true" />
                <span className="terminal-sys-label">RAM</span>
                <span className="terminal-sys-val">{`${Math.round(memPct)}%`}</span>
              </span>
            )}
            {(showCpu || showRam) && showGpuItem && <span className="terminal-sys-sep" aria-hidden="true" />}
            {showGpuItem && (
              <span className="terminal-sys-item">
                {!showCpu && !showRam && (
                  <span className="terminal-sys-dot" style={{ background: usageToneColor(gpuTonePct) }} aria-hidden="true" />
                )}
                <Microchip size={12} aria-hidden="true" />
                <span className="terminal-sys-label">{t("GPU")}</span>
                <span className="terminal-sys-val">{gpuBarText}</span>
              </span>
            )}
            <span className="terminal-sys-sep terminal-sys-net" aria-hidden="true" />
            <span className="terminal-sys-item terminal-sys-net">
              <ArrowDown size={11} className="terminal-sys-rx" aria-hidden="true" />
              <span className="terminal-sys-val">{formatRate(stats.net_rx)}</span>
              <ArrowUp size={11} className="terminal-sys-tx" aria-hidden="true" />
              <span className="terminal-sys-val">{formatRate(stats.net_tx)}</span>
            </span>
            {mainDisk && (
              <>
                <span className="terminal-sys-sep terminal-sys-disk" aria-hidden="true" />
                <span className="terminal-sys-item terminal-sys-disk">
                  <HardDrive size={12} aria-hidden="true" />
                  <span className="terminal-sys-val">{`${Math.round(mainDiskPct)}%`}</span>
                </span>
              </>
            )}
          </>
        ) : (
          <span className="terminal-sys-item">
            {showCpu ? <Cpu size={12} aria-hidden="true" /> : showRam ? <MemoryStick size={12} aria-hidden="true" /> : <Microchip size={12} aria-hidden="true" />}
            <span className="terminal-sys-label">{error ? t("Sin datos") : t("Equipo…")}</span>
          </span>
        )}
      </button>

      {anchor && (
        <AnchoredPopover
          anchor={anchor}
          placement="above"
          label={t("Estado del equipo")}
          onClose={() => setAnchor(null)}
          ignoreEl={buttonRef.current}
          width={360}
        >
          <div className="mb-2.5 flex items-center justify-between gap-2">
            <Segmented<"machine" | "memory">
              value={tab}
              onChange={setTab}
              options={[
                { value: "machine", label: t("Equipo") },
                { value: "memory", label: t("Memoria") },
              ]}
            />
          </div>
          {tab === "memory" ? (
            <div className="max-h-[min(calc(100vh-160px),520px)] overflow-y-auto pr-0.5">
              <MemoryCleanerPanel onOpenSettings={openMemorySettings} />
            </div>
          ) : stats ? (
            <div className="max-h-[min(calc(100vh-160px),520px)] overflow-y-auto pr-0.5 space-y-3 text-xs">
              <div className="flex items-start justify-between gap-3 border-b border-[var(--border)] pb-2.5">
                <div className="min-w-0">
                  <p className="flex items-center gap-1.5 text-[13px] font-semibold text-[var(--foreground)] truncate">
                    <Monitor size={13} className="shrink-0 text-[var(--muted-foreground)]" />
                    <span className="truncate">{stats.host || t("este equipo")}</span>
                  </p>
                  <p className="text-[11px] text-[var(--muted-foreground)] truncate">
                    {[stats.os, stats.arch].filter(Boolean).join(" · ") || t("Información del sistema")}
                  </p>
                </div>
                <span className="shrink-0 rounded-md bg-[var(--secondary)] px-2 py-0.5 font-mono text-[10.5px] tabular-nums text-[var(--muted-foreground)]">
                  {t("Encendido {up}", { up: formatUptime(stats.uptime) })}
                </span>
              </div>

              {showCpu && (
                <div className="flex items-center gap-3">
                  <Ring value={cpuPct / 100} size={74} stroke={6} tone={usageToneColor(cpuPct)}>
                    <div className="text-center leading-tight">
                      <p className="font-mono text-sm font-semibold tabular-nums text-[var(--foreground)]">
                        {`${Math.round(cpuPct)}%`}
                      </p>
                      <p className="text-[9.5px] text-[var(--muted-foreground)]">{t("CPU")}</p>
                    </div>
                  </Ring>
                  <div className="min-w-0 flex-1 space-y-1">
                    <Spark values={lastCpuHistory} max={100} width={220} height={36} tone={usageToneColor(cpuPct)} />
                    <p className="truncate text-[10.5px] text-[var(--muted-foreground)]" title={stats.cpu_brand || undefined}>
                      {stats.cpu_brand ? `${stats.cpu_brand} · ${coreSummary(stats)}` : coreSummary(stats)}
                    </p>
                  </div>
                </div>
              )}

              {showCpu && stats.cores.length > 0 && (
                <div className="flex items-end gap-0.5" aria-label={t("Uso por núcleo")}>
                  {stats.cores.map((c, idx) => (
                    <div
                      key={idx}
                      className="flex h-6 flex-1 items-end rounded-sm bg-[var(--secondary)]"
                      title={t("Núcleo {n}: {p}%", { n: idx + 1, p: c.toFixed(0) })}
                    >
                      <div
                        className="w-full rounded-sm"
                        style={{
                          height: `${Math.max(4, Math.min(100, c))}%`,
                          background: usageToneColor(c),
                          transition: "height 0.4s ease",
                        }}
                      />
                    </div>
                  ))}
                </div>
              )}

              {showRam && (
                <div className="space-y-2 border-t border-[var(--border)] pt-2.5">
                  <div className="space-y-1">
                    <div className="flex items-baseline justify-between gap-2 text-[11.5px]">
                      <span className="font-medium text-[var(--foreground)]">{t("Memoria")}</span>
                      <span className="font-mono tabular-nums text-[var(--muted-foreground)]">
                        {`${formatBytes(stats.mem_used)} / ${formatBytes(stats.mem_total)} (${Math.round(memPct)}%)`}
                      </span>
                    </div>
                    <Bar value={memPct / 100} tone={usageToneColor(memPct)} />
                  </div>

                  {stats.swap_total > 0 && (
                    <div className="space-y-1">
                      <div className="flex items-baseline justify-between gap-2 text-[11px] text-[var(--muted-foreground)]">
                        <span>{t("Intercambio")}</span>
                        <span className="font-mono tabular-nums">
                          {`${formatBytes(stats.swap_used)} / ${formatBytes(stats.swap_total)} (${Math.round(swapPct)}%)`}
                        </span>
                      </div>
                      <Bar value={swapPct / 100} tone={usageToneColor(swapPct)} height={4} />
                    </div>
                  )}
                </div>
              )}

              {showGpu && orderedGpus.length > 0 && (
                <div className="space-y-2 border-t border-[var(--border)] pt-2.5">
                  {orderedGpus.map((gpu, idx) => {
                    const usageVal = gpu.usage;
                    const tonePct = usageVal ?? gpu.vramPct ?? 0;
                    return (
                      <div key={gpu.name} className="space-y-1">
                        <div className="flex items-baseline justify-between gap-2 text-[11.5px]">
                          <span className="flex min-w-0 items-center gap-1.5 font-medium text-[var(--foreground)]" title={gpu.name}>
                            <Microchip size={12} className="shrink-0 text-[var(--muted-foreground)]" />
                            <span className="truncate">{gpu.name}</span>
                          </span>
                          <span className="shrink-0 font-mono tabular-nums text-[var(--foreground)]">
                            {usageVal !== null ? `${Math.round(usageVal)}%` : gpu.vramPct !== null ? `${Math.round(gpu.vramPct)}%` : "--"}
                          </span>
                        </div>
                        {idx === 0 && lastGpuHistory.length > 1 && usageVal !== null && (
                          <Spark values={lastGpuHistory} max={100} width={320} height={24} tone={usageToneColor(tonePct)} />
                        )}
                        {usageVal !== null && <Bar value={usageVal / 100} tone={usageToneColor(usageVal)} height={idx === 0 ? 5 : 4} />}
                        {gpu.vramTotal !== null && gpu.vramUsed !== null && (
                          <div className="space-y-1">
                            <div className="flex items-baseline justify-between gap-2 text-[10.5px] text-[var(--muted-foreground)]">
                              <span>{t("VRAM")}</span>
                              <span className="font-mono tabular-nums">
                                {`${formatBytes(gpu.vramUsed)} / ${formatBytes(gpu.vramTotal)} (${Math.round(gpu.vramPct ?? 0)}%)`}
                              </span>
                            </div>
                            <Bar value={(gpu.vramPct ?? 0) / 100} tone={usageToneColor(gpu.vramPct ?? 0)} height={4} />
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              <div className="flex items-center gap-3 rounded-xl border border-[var(--border)] bg-[var(--secondary)]/45 px-2.5 py-2">
                <div className="space-y-0.5 font-mono text-[11px] tabular-nums">
                  <p className="flex items-center gap-1.5 text-[var(--foreground)]">
                    <ArrowDown size={12} className="terminal-sys-rx" />
                    <span>{formatRate(stats.net_rx)}</span>
                  </p>
                  <p className="flex items-center gap-1.5 text-[var(--foreground)]">
                    <ArrowUp size={12} className="terminal-sys-tx" />
                    <span>{formatRate(stats.net_tx)}</span>
                  </p>
                </div>
                <div className="ml-auto">
                  <Spark values={lastNetHistory} width={175} height={28} tone="var(--tint, #38bdf8)" />
                </div>
              </div>

              {stats.disks.length > 0 && (
                <div className="space-y-1.5 border-t border-[var(--border)] pt-2.5">
                  <p className="text-[11px] font-medium text-[var(--muted-foreground)]">{t("Almacenamiento")}</p>
                  {stats.disks.map((d) => {
                    const pct = safePercent(d.used, d.total);
                    return (
                      <div key={d.mount} className="space-y-1">
                        <div className="flex items-baseline justify-between gap-2 text-[11px]">
                          <span className="min-w-0 truncate text-[var(--foreground)]">
                            {d.mount}
                            {d.name ? <span className="text-[var(--muted-foreground)]">{` · ${d.name}`}</span> : null}
                          </span>
                          <span className="shrink-0 font-mono tabular-nums text-[var(--muted-foreground)]">
                            {`${formatBytes(d.used)} / ${formatBytes(d.total)}`}
                          </span>
                        </div>
                        <Bar value={pct / 100} tone={usageToneColor(pct)} height={4} />
                      </div>
                    );
                  })}
                </div>
              )}

              {stats.top.length > 0 && (
                <div className="space-y-1 border-t border-[var(--border)] pt-2.5">
                  <p className="text-[11px] font-medium text-[var(--muted-foreground)]">
                    {t("Procesos que más consumen")}
                  </p>
                  {stats.top.slice(0, 5).map((p) => {
                    const normCpu = normalizeProcessCpu(p.cpu, stats.cores.length);
                    return (
                      <div key={p.pid} className="flex items-center gap-2 text-[11px]">
                        <span className="min-w-0 flex-1 truncate text-[var(--foreground)]">{p.name}</span>
                        <span className="w-12 text-right font-mono tabular-nums text-[var(--muted-foreground)]">
                          {`${normCpu.toFixed(1)}%`}
                        </span>
                        <span className="w-16 text-right font-mono tabular-nums text-[var(--muted-foreground)]">
                          {formatBytes(p.memory)}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ) : (
            <p className="py-4 text-center text-[11.5px] text-[var(--muted-foreground)]">
              {error ?? t("Leyendo el sistema…")}
            </p>
          )}
        </AnchoredPopover>
      )}

      {menu && (
        <DockPopupMenu
          anchor={menu}
          label={t("Liberar memoria")}
          onClose={() => setMenu(null)}
          rows={[
            { label: t("Liberar: Suave"), icon: <Feather className="h-3.5 w-3.5" />, onClick: () => void useMemoryCleanerStore.getState().clean("light", { toast: true }) },
            { label: t("Liberar: Normal"), icon: <Waves className="h-3.5 w-3.5" />, onClick: () => void useMemoryCleanerStore.getState().clean("normal", { toast: true }) },
            { label: t("Liberar: A fondo"), icon: <Zap className="h-3.5 w-3.5" />, onClick: () => void useMemoryCleanerStore.getState().clean("deep", { toast: true }) },
            { separator: true },
            {
              label: t("Limpieza automática"),
              checked: memoryAuto,
              onClick: () => useSettingsStore.getState().updateMemoryCleaner({ auto: !memoryAuto }),
            },
            {
              label: t("Ver memoria"),
              icon: <MemoryStick className="h-3.5 w-3.5" />,
              onClick: () => {
                setTab("memory");
                const rect = buttonRef.current?.getBoundingClientRect();
                if (rect) setAnchor(rect);
              },
            },
            { label: t("Ajustes de memoria"), icon: <Settings2 className="h-3.5 w-3.5" />, onClick: openMemorySettings },
          ]}
        />
      )}
    </div>
  );
};
