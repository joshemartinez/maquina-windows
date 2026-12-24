import React, { useCallback, useEffect, useRef, useState } from "react";
import { ShieldCheck } from "lucide-react";
import type { WorkspaceNode } from "../../types/workspace";
import { widgetLoad, type WidgetManifest, writePtyData } from "../../lib/tauriBridge";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { notifyDesktop } from "../../lib/notify";
import { toast } from "../../lib/toast";
import { grantsFor, PERMISSION_LABEL, saveGrants, widgetUrl, type Permission } from "../../lib/widgetHost";

interface Props {
  node: WorkspaceNode;
}

/** What each permission-gated call needs. */
const NEEDS: Record<string, Permission> = {
  "workspace.info": "workspace.read",
  "terminals.list": "terminals.read",
  "terminals.read": "terminals.read",
  "terminals.write": "terminals.write",
  "terminals.open": "terminals.write",
  "browser.open": "browser.open",
  notify: "notify",
  "storage.get": "storage",
  "storage.set": "storage",
};

const STORAGE_LIMIT = 256 * 1024;

function themeFromApp() {
  const cs = getComputedStyle(document.documentElement);
  const pick = (name: string, fallback: string) => cs.getPropertyValue(name).trim() || fallback;
  return {
    bg: pick("--background", "#000"),
    fg: pick("--foreground", "#fff"),
    border: pick("--border", "#262626"),
    accent: pick("--primary", "#fff"),
  };
}

/**
 * Hosts a community widget. The page is served by the `mqwidget` protocol with a policy that forbids all network
 * access, runs in an opaque-origin sandbox, and can only act through the calls the user granted it.
 */
export const PluginWidget: React.FC<Props> = ({ node }) => {
  const pluginId = node.config.pluginId ?? "";
  const [manifest, setManifest] = useState<WidgetManifest | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [granted, setGranted] = useState<Permission[]>(() => grantsFor(pluginId));
  const frame = useRef<HTMLIFrameElement>(null);
  const grantedRef = useRef(granted);
  grantedRef.current = granted;

  useEffect(() => {
    let alive = true;
    setManifest(null);
    setError(null);
    widgetLoad(pluginId)
      .then((m) => alive && setManifest(m))
      .catch((e) => alive && setError(String(e).replace(/^Error:\s*/, "")));
    return () => {
      alive = false;
    };
  }, [pluginId]);

  const wanted = (manifest?.permissions ?? []) as Permission[];
  const pending = wanted.filter((p) => !granted.includes(p));

  const handle = useCallback(
    async (method: string, params: Record<string, unknown>): Promise<unknown> => {
      if (method === "__init") {
        return { theme: themeFromApp(), widget: { id: pluginId, title: manifest?.title, permissions: grantedRef.current } };
      }
      const need = NEEDS[method];
      if (!need) throw new Error(`Método desconocido: ${method}`);
      if (!(manifest?.permissions ?? []).includes(need)) throw new Error(`Este widget no declara el permiso ${need}`);
      if (!grantedRef.current.includes(need)) throw new Error(`Permiso ${need} no concedido por el usuario`);

      const store = useWorkspaceStore.getState();
      const ws = store.getActiveWorkspace();
      const terminalNodes = ws.nodes.filter((n) => n.type === "terminal");
      const str = (v: unknown, max = 100_000) => (typeof v === "string" ? v.slice(0, max) : "");
      const terminal = (v: unknown) => {
        const id = str(v, 200);
        if (!terminalNodes.some((n) => n.id === id)) throw new Error("No existe esa terminal en este espacio");
        return id;
      };

      switch (method) {
        case "workspace.info":
          return { name: ws.name, rootPath: ws.rootPath };
        case "terminals.list":
          return terminalNodes.map((n) => ({ id: n.id, title: n.title }));
        case "terminals.read": {
          const max = Math.min(60_000, Math.max(1, Number(params.maxChars) || 4000));
          return (store.terminalBuffers[terminal(params.id)] ?? "").slice(-max);
        }
        case "terminals.write": {
          const id = terminal(params.id);
          const text = str(params.text, 20_000);
          await writePtyData(id, params.enter === false ? text : `${text}\r`);
          return true;
        }
        case "terminals.open":
          return store.addNode("terminal", {
            title: str(params.title, 80) || "Terminal (widget)",
            config: {
              ...(str(params.cwd, 500) ? { cwd: str(params.cwd, 500) } : {}),
              ...(str(params.command, 2000) ? { initCommand: str(params.command, 2000) } : {}),
            },
          });
        case "browser.open": {
          const url = str(params.url, 2000);
          if (!/^https?:\/\//i.test(url)) throw new Error("La dirección debe empezar por http:// o https://");
          store.addNode("browser", { config: { url } });
          return true;
        }
        case "notify":
          void notifyDesktop(str(params.title, 120) || manifest?.title || "Widget", str(params.body, 400));
          return true;
        case "storage.get": {
          try {
            const all = JSON.parse(localStorage.getItem(`maquina_widget_data_${pluginId}`) || "{}");
            return all[str(params.key, 200)] ?? null;
          } catch {
            return null;
          }
        }
        case "storage.set": {
          let all: Record<string, unknown> = {};
          try {
            all = JSON.parse(localStorage.getItem(`maquina_widget_data_${pluginId}`) || "{}");
          } catch {
            // start over
          }
          all[str(params.key, 200)] = params.value ?? null;
          const next = JSON.stringify(all);
          if (next.length > STORAGE_LIMIT) throw new Error("El almacenamiento del widget supera 256 KB");
          localStorage.setItem(`maquina_widget_data_${pluginId}`, next);
          return true;
        }
      }
      throw new Error(`Método desconocido: ${method}`);
    },
    [manifest, pluginId]
  );

  // Calls from the page. Only messages that really come from our own iframe count.
  useEffect(() => {
    const onMessage = async (e: MessageEvent) => {
      const win = frame.current?.contentWindow;
      if (!win || e.source !== win) return;
      const msg = e.data;
      if (!msg || msg.maquina !== 1 || typeof msg.id !== "number" || typeof msg.method !== "string") return;
      try {
        const result = await handle(msg.method, msg.params && typeof msg.params === "object" ? msg.params : {});
        win.postMessage({ maquina: 1, id: msg.id, result }, "*");
      } catch (err) {
        win.postMessage({ maquina: 1, id: msg.id, error: String((err as Error).message ?? err) }, "*");
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [handle]);

  const allow = () => {
    const next = [...new Set([...granted, ...wanted])];
    saveGrants(pluginId, next);
    setGranted(next);
    toast(`Permisos concedidos a “${manifest?.title}”`);
  };

  if (error) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
        <p className="text-xs text-red-400">{error}</p>
        <p className="max-w-xs text-[11px] text-neutral-500">Revisa que la carpeta del widget tenga widget.json e index.html.</p>
      </div>
    );
  }
  if (!manifest) return <div className="grid h-full place-items-center text-xs text-neutral-500">Cargando widget…</div>;

  return (
    <div className="flex h-full w-full flex-col bg-black">
      {pending.length > 0 && (
        <div className="flex shrink-0 items-start gap-2.5 border-b border-neutral-800 bg-neutral-950 px-3 py-2">
          <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
          <div className="min-w-0 flex-1 text-[11px] leading-relaxed text-neutral-300">
            <p>{`“${manifest.title}”${manifest.author ? ` (${manifest.author})` : ""} pide permiso para:`}</p>
            <ul className="mt-0.5 list-disc pl-4 text-neutral-400">
              {pending.map((p) => (
                <li key={p}>{PERMISSION_LABEL[p] ?? p}</li>
              ))}
            </ul>
            <p className="mt-1 text-neutral-500">El widget no tiene acceso a internet. Concédelo solo si confías en quien lo escribió.</p>
          </div>
          <button type="button" onClick={allow} className="h-7 shrink-0 rounded-md bg-white px-2.5 text-[11px] font-medium text-black hover:bg-neutral-200 cursor-pointer">
            Permitir
          </button>
        </div>
      )}
      <iframe
        ref={frame}
        title={manifest.title}
        sandbox="allow-scripts"
        src={widgetUrl(manifest.id, manifest.entry)}
        className="min-h-0 flex-1 border-0 bg-transparent"
      />
    </div>
  );
};
