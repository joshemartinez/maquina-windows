import React, { useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import type { WorkspaceNode } from "../../../types/workspace";
import { normalizeGpu } from "../../../lib/systemStatsFormat";
import { systemStats, type SysStats } from "../../../lib/tauriBridge";
import { Bar, bytes, Ring, Shell, Spark } from "./ui";

const HISTORY = 60;

function uptimeText(s: number): string {
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d ? `${d} d ${h} h` : h ? `${h} h ${m} min` : `${m} min`;
}

/** CPU, memory, disks, network and the heaviest processes, refreshed every two seconds while it is on screen. */
export const SystemWidget: React.FC<{ node: WorkspaceNode }> = () => {
  const [stats, setStats] = useState<SysStats | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cpuHistory = useRef<number[]>([]);
  const netHistory = useRef<number[]>([]);
  const [, redraw] = useState(0);

  useEffect(() => {
    let alive = true;
    const poll = () => {
      systemStats()
        .then((s) => {
          if (!alive) return;
          cpuHistory.current = [...cpuHistory.current, s.cpu].slice(-HISTORY);
          netHistory.current = [...netHistory.current, s.net_rx + s.net_tx].slice(-HISTORY);
          setStats(s);
          setError(null);
          redraw((n) => n + 1);
        })
        .catch((e) => alive && setError(String(e)));
    };
    poll();
    const id = window.setInterval(poll, 2000);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, []);

  if (!stats) return <Shell><p className="m-auto text-neutral-600">{error ?? "Leyendo el sistema…"}</p></Shell>;

  const mem = stats.mem_total ? stats.mem_used / stats.mem_total : 0;
  const swap = stats.swap_total ? stats.swap_used / stats.swap_total : 0;
  const primaryGpu = normalizeGpu(stats.gpu ?? stats.gpus?.[0]);
  const tone = stats.cpu > 90 ? "#ef4444" : stats.cpu > 70 ? "#f59e0b" : "#e5e5e5";

  return (
    <Shell>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
        <div className="flex items-center gap-4">
          <Ring value={stats.cpu / 100} size={92} stroke={8} tone={tone}>
            <div className="text-center">
              <p className="font-mono text-xl tabular-nums">{stats.cpu.toFixed(0)}%</p>
              <p className="text-[10px] text-neutral-500">CPU</p>
            </div>
          </Ring>
          <div className="min-w-0 flex-1 space-y-1">
            <Spark values={cpuHistory.current} max={100} width={170} height={44} tone={tone} />
            <p className="text-[10px] text-neutral-600">{`${stats.cores.length} núcleos · ${stats.host || "este equipo"} · encendido ${uptimeText(stats.uptime)}`}</p>
          </div>
        </div>

        <div className="flex items-end gap-0.5" aria-label="Uso por núcleo">
          {stats.cores.map((c, i) => (
            <div key={i} className="flex h-8 flex-1 items-end rounded-sm bg-neutral-900" title={`Núcleo ${i + 1}: ${c.toFixed(0)}%`}>
              <div className="w-full rounded-sm bg-neutral-300" style={{ height: `${Math.max(3, c)}%`, transition: "height 0.4s ease" }} />
            </div>
          ))}
        </div>

        <div className="space-y-2">
          <div className="space-y-1">
            <div className="flex justify-between">
              <span>Memoria</span>
              <span className="font-mono tabular-nums text-neutral-400">
                {bytes(stats.mem_used)} / {bytes(stats.mem_total)}
              </span>
            </div>
            <Bar value={mem} />
          </div>
          {stats.swap_total > 0 && (
            <div className="space-y-1">
              <div className="flex justify-between text-neutral-500">
                <span>Intercambio</span>
                <span className="font-mono tabular-nums">
                  {bytes(stats.swap_used)} / {bytes(stats.swap_total)}
                </span>
              </div>
              <Bar value={swap} height={4} />
            </div>
          )}
          {primaryGpu && (
            <div className="space-y-1">
              <div className="flex justify-between gap-2">
                <span className="truncate">{primaryGpu.name}</span>
                <span className="shrink-0 font-mono tabular-nums text-neutral-400">
                  {primaryGpu.usage !== null ? `${primaryGpu.usage.toFixed(0)}%` : ""}
                  {primaryGpu.vramUsed !== null && primaryGpu.vramTotal !== null
                    ? `${primaryGpu.usage !== null ? " · " : ""}${bytes(primaryGpu.vramUsed)} / ${bytes(primaryGpu.vramTotal)}`
                    : ""}
                </span>
              </div>
              {primaryGpu.usage !== null && <Bar value={primaryGpu.usage / 100} />}
              {primaryGpu.vramPct !== null && <Bar value={primaryGpu.vramPct / 100} height={4} />}
            </div>
          )}
          {stats.disks.map((d) => (
            <div key={d.mount} className="space-y-1">
              <div className="flex justify-between">
                <span>
                  {d.mount} <span className="text-neutral-600">{d.name}</span>
                </span>
                <span className="font-mono tabular-nums text-neutral-400">
                  {bytes(d.used)} / {bytes(d.total)}
                </span>
              </div>
              <Bar value={d.used / d.total} height={4} />
            </div>
          ))}
        </div>

        <div className="flex items-center gap-3 rounded-lg border border-neutral-900 p-2.5">
          <div className="space-y-0.5 font-mono text-[11px] tabular-nums">
            <p className="flex items-center gap-1">
              <ArrowDown className="h-3 w-3 text-emerald-400" /> {bytes(stats.net_rx)}/s
            </p>
            <p className="flex items-center gap-1">
              <ArrowUp className="h-3 w-3 text-sky-400" /> {bytes(stats.net_tx)}/s
            </p>
          </div>
          <div className="ml-auto">
            <Spark values={netHistory.current} width={150} height={32} tone="#38bdf8" />
          </div>
        </div>

        <div className="space-y-1">
          <p className="text-[11px] font-medium text-neutral-400">Procesos que más consumen</p>
          {stats.top.map((p) => (
            <div key={p.pid} className="flex items-center gap-2 text-[11px]">
              <span className="min-w-0 flex-1 truncate">{p.name}</span>
              <span className="w-12 text-right font-mono tabular-nums text-neutral-400">{p.cpu.toFixed(0)}%</span>
              <span className="w-16 text-right font-mono tabular-nums text-neutral-500">{bytes(p.memory)}</span>
            </div>
          ))}
        </div>
      </div>
    </Shell>
  );
};
