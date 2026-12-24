import { t } from "../../lib/i18n";
import { askText } from "../ui/ask";
import React, { useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, ExternalLink, Globe, Loader2, Plus, RefreshCw, X } from "lucide-react";
import { browserStatus, controlChildWebview, isTauriEnvironment, navigateChildWebview, openExternalUrl, syncChildWebview, type BrowserStatus } from "../../lib/tauriBridge";
import { resolveOmniboxInput } from "../../lib/browserUrl";
import { team, type TeamAgent } from "../../lib/team";
import { useSettingsStore } from "../../store/useSettingsStore";
import { useTeamStore } from "../../store/useTeamStore";
import { useResizeHold } from "../../lib/resizeHold";
import { overlapsSettingsPanel } from "../../lib/settingsWindow";

/** The window label of one of the bot's tabs (tab 1 keeps the label it always had). */
export const botTabLabel = (agentId: string, tab: number) => (tab <= 1 ? `bot-browser-${agentId}` : `bot-browser-${agentId}-${tab}`);

export function BotBrowserPane({ agent, active }: { agent: TeamAgent; active: boolean }) {
  const tabs = useTeamStore((s) => s.botTabs[agent.id]);
  const activeTab = tabs?.active ?? 1;
  const label = botTabLabel(agent.id, activeTab);
  const key = `maquina:bot-browser:${agent.id}:${activeTab}`;
  const [url, setUrl] = useState(() => {
    try { return localStorage.getItem(key) ?? ""; } catch { return ""; }
  });
  const [address, setAddress] = useState(url);
  const [status, setStatus] = useState<BrowserStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const surface = useRef<HTMLDivElement>(null);
  const latestUrl = useRef(url); latestUrl.current = url;
  const editing = useRef(false);
  const navigation = useRef<{ from: string; until: number } | null>(null);
  const zoom = useSettingsStore((s) => s.zoomLevel);
  const settingsModalOpen = useSettingsStore((s) => s.settingsModalOpen);
  const resizing = useResizeHold((s) => s.resizing);
  const native = isTauriEnvironment();
  const queue = useRef(Promise.resolve());
  const adopt = (next: string) => {
    if (!/^https?:\/\//i.test(next)) return;
    latestUrl.current = next; setUrl(next);
    if (!editing.current) setAddress(next);
    try { localStorage.setItem(key, next); } catch { /* session only */ }
  };
  useEffect(() => {
    // a tab switch changes the page this pane shows: the address bar follows it
    setUrl(latestUrl.current); setAddress(latestUrl.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab]);

  useEffect(() => {
    let alive = true, polling = false;
    const poll = async () => {
      if (polling) return;
      polling = true;
      try { const s = await browserStatus(label); if (alive && s) { setStatus(s); if (!(navigation.current && navigation.current.until > Date.now() && s.url === navigation.current.from && s.url !== latestUrl.current)) adopt(s.url); } } finally { polling = false; }
    };
    void poll(); const timer = window.setInterval(poll, 1000);
    return () => { alive = false; clearInterval(timer); };
  }, [label]);

  useEffect(() => {
    if (!native) return;
    let alive = true, previous = "";
    // the other tabs' windows stay hidden: only the active one paints over the pane
    const others = (tabs?.tabs ?? [{ tab: 1, url: "", title: "" }]).map((t) => t.tab).filter((t) => t !== activeTab);
    const sync = () => {
      const rect = surface.current?.getBoundingClientRect();
      if (!rect || !latestUrl.current) return;
      const points = [[0.15, 0.15], [0.5, 0.5], [0.85, 0.85]];
      const visible =
        active &&
        rect.width > 60 &&
        rect.height > 60 &&
        !resizing &&
        !overlapsSettingsPanel(rect) &&
        !document.querySelector(".fixed.inset-0:not(.pointer-events-none)") &&
        points.every(([x, y]) => {
          const top = document.elementFromPoint(rect.left + rect.width * x, rect.top + rect.height * y);
          return top && surface.current?.contains(top);
        });
      const bounds = { label, url: latestUrl.current, x: rect.left * zoom, y: rect.top * zoom, width: rect.width * zoom, height: rect.height * zoom, visible: !!visible };
      const signature = JSON.stringify(bounds);
      if (signature === previous) return;
      previous = signature;
      queue.current = queue.current.catch(() => {}).then(async () => {
        if (!alive) return;
        await syncChildWebview(bounds);
        // keep the hidden tabs parked out of the way too
        for (const t of others) {
          await syncChildWebview({ label: botTabLabel(agent.id, t), url: "", x: 0, y: 0, width: 100, height: 100, visible: false }).catch(() => {});
        }
      }).catch((e) => { if (alive) { previous = ""; setError(String(e)); } });
    };
    sync(); const timer = window.setInterval(sync, 250);
    window.addEventListener("maquina:overlay-layout", sync);
    const observer = new ResizeObserver(sync); if (surface.current) observer.observe(surface.current);
    return () => {
      alive = false; clearInterval(timer); window.removeEventListener("maquina:overlay-layout", sync); observer.disconnect();
      queue.current = queue.current.catch(() => {}).then(async () => {
        await syncChildWebview({ label, url: latestUrl.current, x: 0, y: 0, width: 100, height: 100, visible: false }).catch(() => {});
        for (const t of others) {
          await syncChildWebview({ label: botTabLabel(agent.id, t), url: "", x: 0, y: 0, width: 100, height: 100, visible: false }).catch(() => {});
        }
      }).catch(() => {});
    };
  }, [label, active, native, zoom, !!url, activeTab, tabs?.tabs.length, resizing, settingsModalOpen]);

  const go = async () => {
    const next = resolveOmniboxInput(address, "google");
    if (!next) return;
    navigation.current = { from: status?.url ?? latestUrl.current, until: Date.now() + 8000 };
    setError(null); setBusy(true);
    try { await navigateChildWebview(label, next); adopt(next); } catch (e) { setError(String(e)); } finally { setBusy(false); }
  };
  const act = async (action: "back" | "forward" | "reload") => { try { await controlChildWebview(label, action); } catch (e) { setError(String(e)); } };
  const btn = "flex h-8 w-7 shrink-0 items-center justify-center rounded-md text-neutral-400 hover:bg-neutral-800 hover:text-white disabled:opacity-30 cursor-pointer";

  const strip = tabs?.tabs ?? (tabs ? [] : [{ tab: 1, url: "", title: "" }]);
  const tabBtn = (t: number, on: boolean) =>
    `group flex h-7 max-w-44 min-w-16 shrink-0 items-center gap-1.5 rounded-md px-2 text-[11px] cursor-pointer ${on ? "bg-neutral-800 text-white" : "text-neutral-400 hover:bg-neutral-900"}`;

  const openTab = async () => {
    const next = resolveOmniboxInput(address, "google") || "https://www.google.com";
    const typed = await askText({ title: t("Nueva pestaña"), label: t("Dirección de la nueva pestaña"), value: next, confirm: t("Abrir") });
    if (!typed) return;
    const url = resolveOmniboxInput(typed, "google");
    if (!url) return;
    void team.botTabOpen(agent.id, url).catch((e) => setError(String(e)));
  };

  return <div className="flex min-h-0 flex-1 flex-col">
    {strip.length > 0 && (
      <div className="no-scrollbar flex shrink-0 items-center gap-1 border-b border-neutral-800 px-2 py-1.5">
        {strip.map((t) => (
          <div key={t.tab} className={`relative ${tabBtn(t.tab, t.tab === activeTab)}`} onClick={() => { if (t.tab !== activeTab) void team.botTabSwitch(agent.id, t.tab).catch((e) => setError(String(e))); }} title={t.url}>
            <Globe className="h-3 w-3 shrink-0 opacity-70" />
            <span className="min-w-0 flex-1 truncate">{t.title || t.url || `Pestaña ${t.tab}`}</span>
            <button
              type="button"
              aria-label={`Cerrar pestaña ${t.tab}`}
              className="hidden shrink-0 rounded p-0.5 hover:bg-neutral-700 hover:text-white group-hover:block"
              onClick={(e) => { e.stopPropagation(); void team.botTabClose(agent.id, t.tab).catch((err) => setError(String(err))); }}
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        ))}
        <button type="button" aria-label="Nueva pestaña" onClick={() => void openTab()} className={btn} title="Nueva pestaña">
          <Plus className="h-3.5 w-3.5" />
        </button>
      </div>
    )}
    <div className="flex shrink-0 items-center gap-1 border-b border-neutral-800 p-2">
      <button type="button" aria-label="Atrás" disabled={!status?.can_back} onClick={() => void act("back")} className={btn}><ArrowLeft className="h-3.5 w-3.5" /></button>
      <button type="button" aria-label="Adelante" disabled={!status?.can_forward} onClick={() => void act("forward")} className={btn}><ArrowRight className="h-3.5 w-3.5" /></button>
      <button type="button" aria-label="Recargar página" disabled={!url} onClick={() => void act("reload")} className={btn}><RefreshCw className="h-3.5 w-3.5" /></button>
      <form onSubmit={(e) => { e.preventDefault(); void go(); }} className="flex min-w-0 flex-1 items-center rounded-lg bg-neutral-900 px-2">
        <input aria-label="Dirección o búsqueda" value={address} onChange={(e) => setAddress(e.target.value)} onFocus={() => { editing.current = true; }} onBlur={() => { editing.current = false; }} placeholder="Dirección o búsqueda" className="h-8 min-w-0 flex-1 bg-transparent text-[12px] text-white outline-none" />
        <button type="submit" aria-label="Ir" disabled={busy || !address.trim()} className={btn}>{busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ArrowRight className="h-3.5 w-3.5" />}</button>
      </form>
      <button type="button" aria-label="Abrir en el navegador del sistema" disabled={!url} onClick={() => void openExternalUrl(url).catch((e) => setError(String(e)))} className={btn}><ExternalLink className="h-3.5 w-3.5" /></button>
    </div>
    {error && <p role="alert" className="p-3 text-xs text-red-400 break-words">{error}</p>}
    <div ref={surface} className="relative min-h-0 flex-1 bg-black">
      {(!url || !native) && <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-[12px] text-neutral-500"><Globe className="h-8 w-8" /><p>{native ? "Abre una página para navegar con este bot." : "El navegador integrado está disponible en la app de escritorio."}</p></div>}
    </div>
  </div>;
}
