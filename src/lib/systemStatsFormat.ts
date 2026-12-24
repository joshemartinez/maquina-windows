export interface DiskSample {
  name: string;
  mount: string;
  used: number;
  total: number;
}

export interface GpuSample {
  name: string;
  usage: number | null;
  vram_used?: number | null;
  vram_total?: number | null;
}

export interface NormalizedGpuSample {
  name: string;
  usage: number | null;
  vramUsed: number | null;
  vramTotal: number | null;
  vramPct: number | null;
}

/** Formats a byte count into a compact human-readable unit, safe for zero or non-finite values. */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = n;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx++;
  }
  return `${value >= 100 || idx === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[idx]}`;
}

/** Formats a throughput in bytes per second. */
export function formatRate(bytesPerSec: number): string {
  return `${formatBytes(bytesPerSec)}/s`;
}

/** Formats uptime seconds into a concise duration label. */
export function formatUptime(seconds: number): string {
  const clean = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const d = Math.floor(clean / 86_400);
  const h = Math.floor((clean % 86_400) / 3600);
  const m = Math.floor((clean % 3600) / 60);
  return d ? `${d} d ${h} h` : h ? `${h} h ${m} min` : `${m} min`;
}

/** Computes a clamped 0..100 percentage while guarding against zero or invalid totals. */
export function safePercent(used: number, total: number): number {
  if (!Number.isFinite(used) || !Number.isFinite(total) || total <= 0) return 0;
  return Math.min(100, Math.max(0, (used / total) * 100));
}

/** Picks the primary OS disk across Windows, macOS, and Linux, falling back to the largest drive. */
export function primaryDisk<T extends DiskSample>(disks: readonly T[]): T | null {
  if (!disks.length) return null;
  const root = disks.find((d) => d.mount === "/" || /^c:[/\\]?$/i.test(d.mount.trim()));
  if (root) return root;
  return disks.reduce((best, cur) => (cur.total > best.total ? cur : best), disks[0]);
}

/** Normalizes sysinfo's per-core process CPU percentage to 0..100% of total machine capacity. */
export function normalizeProcessCpu(procCpu: number, coreCount: number): number {
  if (!Number.isFinite(procCpu) || procCpu <= 0) return 0;
  const divisor = Number.isFinite(coreCount) && coreCount > 1 ? coreCount : 1;
  return Math.min(100, Math.max(0, procCpu / divisor));
}

/** Theme-aware tone color for system usage indicators (green -> amber -> red). */
export function usageToneColor(pct: number): string {
  if (pct > 85) return "var(--destructive)";
  if (pct > 65) return "color-mix(in srgb, var(--terminal-ansi-yellow, #f59e0b) 75%, var(--destructive))";
  return "var(--terminal-ansi-green, #22c55e)";
}

/** Clamps and validates a GPU telemetry sample so UI meters handle partial driver metrics cleanly. */
export function normalizeGpu(gpu: GpuSample | null | undefined): NormalizedGpuSample | null {
  if (!gpu || typeof gpu.name !== "string" || !gpu.name.trim()) return null;
  const usage =
    typeof gpu.usage === "number" && Number.isFinite(gpu.usage)
      ? Math.min(100, Math.max(0, gpu.usage))
      : null;
  const vramTotal =
    typeof gpu.vram_total === "number" && Number.isFinite(gpu.vram_total) && gpu.vram_total > 0
      ? gpu.vram_total
      : null;
  const vramUsed =
    typeof gpu.vram_used === "number" && Number.isFinite(gpu.vram_used) && gpu.vram_used >= 0
      ? gpu.vram_used
      : null;
  const vramPct = vramTotal !== null && vramUsed !== null ? safePercent(vramUsed, vramTotal) : null;
  return {
    name: gpu.name.trim(),
    usage,
    vramUsed,
    vramTotal,
    vramPct,
  };
}

/** Guards against malformed or mocked non-object IPC payloads before rendering stats. */
export function isSysStatsPayload(value: unknown): value is {
  cpu: number;
  mem_used: number;
  mem_total: number;
  cores: number[];
  disks: DiskSample[];
  net_rx: number;
  net_tx: number;
  uptime: number;
  gpu?: GpuSample | null;
  gpus?: GpuSample[];
  top: { pid: number; name: string; cpu: number; memory: number }[];
} {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.cpu === "number" &&
    typeof v.mem_used === "number" &&
    typeof v.mem_total === "number" &&
    Array.isArray(v.cores) &&
    Array.isArray(v.disks) &&
    Array.isArray(v.top)
  );
}
