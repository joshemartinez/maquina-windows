import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Copy, ExternalLink, Globe, Power } from "lucide-react";
import { create } from "zustand";
import { t } from "../../../lib/i18n";
import { terminalPorts } from "../../../lib/agentPilot/api";
import { portUrl, sortPorts, type PanePort } from "../../../lib/agentPilot/ports";
import { openExternalUrl, processKill } from "../../../lib/tauriBridge";
import { pushAppToast } from "../../../lib/toast";
import { useTerminalViewStore } from "../../../store/useTerminalViewStore";
import { useViewStore } from "../../../store/useViewStore";
import "./pilot.css";

/** The servers every terminal started, refreshed every few seconds while a terminal view shows them. */
interface PortsState {
  byPane: Record<string, PanePort[]>;
  supported: boolean;
  watchers: number;
  set: (byPane: Record<string, PanePort[]>, supported: boolean) => void;
  watch: () => () => void;
}

const POLL_MS = 5000;
let timer: ReturnType<typeof setInterval> | undefined;

async function poll(): Promise<void> {
  // only while someone can see the chips: the window is visible, the Terminal view is open and it has terminals
  if (typeof document !== "undefined" && document.hidden) return;
  if (useViewStore.getState().view !== "terminal" || !useTerminalViewStore.getState().stations.length) return;
  try {
    const { supported, ports } = await terminalPorts();
    const byPane: Record<string, PanePort[]> = {};
    for (const port of ports) (byPane[port.pane_id] ??= []).push(port);
    for (const id of Object.keys(byPane)) byPane[id] = sortPorts(byPane[id]);
    const prev = usePanePorts.getState().byPane;
    // keep the same objects when nothing changed, so headers do not redraw every five seconds
    const same = JSON.stringify(prev) === JSON.stringify(byPane);
    usePanePorts.getState().set(same ? prev : byPane, supported);
  } catch { /* the next round tries again */ }
}

export const usePanePorts = create<PortsState>((set, get) => ({
  byPane: {},
  supported: true,
  watchers: 0,
  set: (byPane, supported) => set({ byPane, supported }),
  watch: () => {
    set({ watchers: get().watchers + 1 });
    if (!timer) { void poll(); timer = setInterval(() => void poll(), POLL_MS); }
    return () => {
      const left = get().watchers - 1;
      set({ watchers: left });
      if (left <= 0 && timer) { clearInterval(timer); timer = undefined; }
    };
  },
}));

/** Keeps the ports fresh while mounted (the terminal view mounts it once). */
export function usePanePortsPolling(): void {
  useEffect(() => usePanePorts.getState().watch(), []);
}

const NONE: PanePort[] = [];

/** «● :5173» chips in a pane's header for the servers this terminal started; a click opens a small menu. */
export function PortChips({ paneId }: { paneId: string }) {
  const ports = usePanePorts((s) => s.byPane[paneId]) ?? NONE;
  const [menu, setMenu] = useState<{ port: PanePort; x: number; y: number } | null>(null);
  if (!ports.length) return null;
  const shown = ports.slice(0, 3);
  return <span className="pilot-ports" onMouseDown={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
    {shown.map((port) => <button key={port.port} type="button" className={`pilot-port${port.status ? "" : " is-plain"}`}
      title={`${port.title || port.name} · ${portUrl(port)} · PID ${port.pid}`}
      onClick={(e) => { e.stopPropagation(); const r = (e.currentTarget as HTMLElement).getBoundingClientRect(); setMenu({ port, x: r.left, y: r.bottom + 4 }); }}>
      <i />:{port.port}
    </button>)}
    {ports.length > shown.length && <span className="pilot-port is-plain">+{ports.length - shown.length}</span>}
    {menu && <PortMenu paneId={paneId} port={menu.port} x={menu.x} y={menu.y} onClose={() => setMenu(null)} />}
  </span>;
}

function PortMenu({ paneId, port, x, y, onClose }: { paneId: string; port: PanePort; x: number; y: number; onClose: () => void }) {
  const url = portUrl(port);
  useEffect(() => {
    const close = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", close, true);
    return () => window.removeEventListener("keydown", close, true);
  }, [onClose]);
  const item = (icon: ReactNode, label: string, run: () => void, danger = false) =>
    <button type="button" role="menuitem" onClick={() => { run(); onClose(); }} style={{ display: "flex", alignItems: "center", gap: 8, width: "100%", padding: "6px 10px", borderRadius: 7, color: danger ? "var(--terminal-ansi-red, #d04a3a)" : undefined }}
      onMouseEnter={(e) => (e.currentTarget.style.background = "color-mix(in srgb, var(--foreground) 7%, transparent)")} onMouseLeave={(e) => (e.currentTarget.style.background = "")}>{icon}{label}</button>;
  return createPortal(<div style={{ position: "fixed", inset: 0, zIndex: 1200 }} onMouseDown={onClose}>
    <div role="menu" className="pilot" onMouseDown={(e) => e.stopPropagation()}
      style={{ position: "fixed", left: Math.min(x, window.innerWidth - 250), top: Math.min(y, window.innerHeight - 190), width: 240, padding: 5, borderRadius: 11, background: "var(--popover)", boxShadow: "var(--shadow-lg), inset 0 0 0 1px var(--border)", gap: 0 }}>
      <p className="pilot-muted" style={{ padding: "4px 10px 6px" }}><b style={{ color: "var(--foreground)" }}>{port.title || url}</b><br />{port.name} · PID {port.pid}</p>
      {port.status > 0 && item(<Globe size={13} />, t("Abrir al lado en Maquina"), () => useTerminalViewStore.getState().split(paneId, "horizontal", "browser", url))}
      {item(<ExternalLink size={13} />, t("Abrir en el navegador"), () => void openExternalUrl(url))}
      {item(<Copy size={13} />, t("Copiar dirección"), () => void navigator.clipboard.writeText(url))}
      {item(<Power size={13} />, t("Cerrar el servidor"), () => void processKill(port.pid)
        .then(() => pushAppToast({ title: t("Puerto {port} liberado", { port: port.port }), body: port.name, tone: "done" }))
        .catch((err) => pushAppToast({ title: t("No se pudo cerrar"), body: String(err), tone: "error" })), true)}
    </div>
  </div>, document.body);
}
