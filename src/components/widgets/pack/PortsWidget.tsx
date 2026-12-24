import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Copy, ExternalLink, RefreshCw, X } from "lucide-react";
import type { WorkspaceNode } from "../../../types/workspace";
import { portsList, processKill, type PortInfo } from "../../../lib/tauriBridge";
import { useWorkspaceStore } from "../../../store/useWorkspaceStore";
import { toast } from "../../../lib/toast";
import { Btn, copyText, Empty, Field, Shell } from "./ui";

/** Ports usually taken by a web server in development: they are the ones worth opening in a browser */
const WEB_PORTS = new Set([80, 443, 1420, 3000, 3001, 4000, 4200, 5000, 5173, 5174, 8000, 8080, 8081, 8888, 9000]);

/** What is listening on this machine, and the button to free a port that is stuck. */
export const PortsWidget: React.FC<{ node: WorkspaceNode }> = () => {
  const [rows, setRows] = useState<PortInfo[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [filter, setFilter] = useState("");
  const [onlyDev, setOnlyDev] = useState(true);
  const [confirm, setConfirm] = useState<number | null>(null);
  const addNode = useWorkspaceStore((s) => s.addNode);

  const refresh = useCallback(() => {
    setLoading(true);
    portsList()
      .then((list) => {
        setRows(list);
        setError(null);
      })
      .catch((e) => setError(String(e).replace(/^Error:\s*/, "")))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    refresh();
    const id = window.setInterval(refresh, 5000);
    return () => window.clearInterval(id);
  }, [refresh]);

  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return rows.filter((r) => {
      if (q && !`${r.port} ${r.name} ${r.pid}`.toLowerCase().includes(q)) return false;
      // by default hide what the system itself listens on, which is never what the user is looking for
      if (onlyDev && (r.port < 1024 || ["system", "svchost.exe", "lsass.exe", "services.exe", "wininit.exe", "spoolsv.exe", "vmms.exe"].includes(r.name.toLowerCase()))) return false;
      return true;
    });
  }, [rows, filter, onlyDev]);

  const kill = async (r: PortInfo) => {
    setConfirm(null);
    try {
      await processKill(r.pid);
      toast(`Puerto ${r.port} liberado (${r.name || r.pid} cerrado)`, "info", 4000);
      refresh();
    } catch (e) {
      toast(`No se pudo cerrar el proceso: ${String(e).replace(/^Error:\s*/, "")}`, "error", 6000);
    }
  };

  const url = (r: PortInfo) => `http://localhost:${r.port}`;

  return (
    <Shell>
      <div className="flex shrink-0 items-center gap-2 border-b border-neutral-900 p-2">
        <Field value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filtrar por puerto o programa…" className="flex-1" />
        <label className="flex shrink-0 items-center gap-1.5 text-[11px] text-neutral-500">
          <input type="checkbox" checked={onlyDev} onChange={(e) => setOnlyDev(e.target.checked)} className="accent-white" />
          Sin los del sistema
        </label>
        <Btn aria-label="Actualizar" onClick={refresh} className="px-2">
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
        </Btn>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {error && <p className="px-2 py-3 text-red-300">{error}</p>}
        {!error && !shown.length && <Empty>{rows.length ? "Nada coincide con el filtro." : "No hay nada escuchando."}</Empty>}
        {shown.map((r) => (
          <div key={`${r.port}-${r.pid}`} className="group flex items-center gap-2 rounded-md px-2 py-1.5 hover:bg-neutral-950">
            <span className={`w-14 shrink-0 font-mono text-sm tabular-nums ${WEB_PORTS.has(r.port) ? "text-emerald-300" : ""}`}>{r.port}</span>
            <span className="min-w-0 flex-1 truncate">
              {r.name || "—"} <span className="text-[10px] text-neutral-600">{`pid ${r.pid} · ${r.address}`}</span>
            </span>
            {confirm === r.pid ? (
              <span className="flex items-center gap-1">
                <Btn tone="danger" className="h-6 px-2" onClick={() => void kill(r)}>{`Cerrar ${r.name || r.pid}`}</Btn>
                <Btn className="h-6 px-2" onClick={() => setConfirm(null)}>
                  No
                </Btn>
              </span>
            ) : (
              <span className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
                {WEB_PORTS.has(r.port) && (
                  <button type="button" title="Abrir en un navegador del pizarrón" aria-label={`Abrir el puerto ${r.port}`} onClick={() => addNode("browser", { title: `localhost:${r.port}`, config: { url: url(r) } })} className="rounded p-1 text-neutral-500 hover:text-white cursor-pointer">
                    <ExternalLink className="h-3.5 w-3.5" />
                  </button>
                )}
                <button type="button" title="Copiar la dirección" aria-label="Copiar la dirección" onClick={() => void copyText(url(r)).then(() => toast("Dirección copiada", "info", 1500))} className="rounded p-1 text-neutral-500 hover:text-white cursor-pointer">
                  <Copy className="h-3.5 w-3.5" />
                </button>
                <button type="button" title="Cerrar el programa que usa este puerto" aria-label={`Liberar el puerto ${r.port}`} onClick={() => setConfirm(r.pid)} className="rounded p-1 text-neutral-500 hover:text-red-400 cursor-pointer">
                  <X className="h-3.5 w-3.5" />
                </button>
              </span>
            )}
          </div>
        ))}
      </div>
    </Shell>
  );
};
