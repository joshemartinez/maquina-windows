import { useEffect, useRef, useState, type RefObject } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { FolderOpen, PinOff, Trash2 } from "lucide-react";
import type { DockItemData } from "../dock/Dock";
import { AnchoredPopover, Button, Select } from "../ui/kit";
import { TuxIcon } from "../widgets/TuxIcon";
import { AppImageIcon } from "../widgets/AppImageIcon";
import { appImageName, appImagePin, installsPackage, linuxAppKind, parseAppImagePins, type AppImagePin } from "../../lib/appImages";
import { isTauriEnvironment, listWslDistros } from "../../lib/tauriBridge";
import { t } from "../../lib/i18n";
import { toast } from "../../lib/toast";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { closeAppImage, startAppImage, uninstallLinuxApp, type LinuxAppNameDetail } from "../../lib/appImageCanvas";

const KEY = "maquina.dock.appimages.v1";
const DOCK_ITEM = '.dock-item[data-id="linux-apps"]';

function readPins(fallback: AppImagePin[] = []) {
  try { return parseAppImagePins(localStorage.getItem(KEY)); }
  catch { return fallback; }
}

export function useAppImageDock(root: RefObject<HTMLDivElement | null>) {
  const enabled = isTauriEnvironment() && /Windows/i.test(navigator.userAgent);
  const [pins, setPins] = useState(readPins);
  const stored = useRef(true);
  const pending = useRef(new Set<string>());
  const [panel, setPanel] = useState<{ anchor: DOMRect; path?: string } | null>(null);
  const [dragOver, setDragOver] = useState(false);

  useEffect(() => {
    if (!enabled) return;
    const onStorage = (event: StorageEvent) => {
      if (event.key === KEY || event.key === null) setPins(readPins());
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    let hasAppImage = false;
    void getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (payload.type === "leave") {
        hasAppImage = false;
        setDragOver(false);
        return;
      }
      const scale = window.devicePixelRatio || 1;
      const x = payload.position.x / scale;
      const y = payload.position.y / scale;
      const overDock = document.elementFromPoint(x, y)?.closest(".dock");
      const ours = !!overDock && root.current?.contains(overDock);
      if (payload.type === "enter") hasAppImage = payload.paths.some(appImageName);
      if (payload.type !== "drop") {
        setDragOver(Boolean(ours && hasAppImage));
        return;
      }
      hasAppImage = false;
      setDragOver(false);
      if (!ours) return;
      const paths = payload.paths.filter(appImageName);
      if (paths.length > 1) toast(t("Arrastra una aplicación de Linux a la vez."), "error");
      if (paths.length !== 1) return;
      const anchor = root.current?.querySelector(DOCK_ITEM)?.getBoundingClientRect() ?? new DOMRect(x, y);
      setPanel({ anchor, path: paths[0] });
    }).then((stop) => { if (disposed) stop(); else unlisten = stop; }).catch(() => {});
    return () => { disposed = true; unlisten?.(); };
  }, [enabled, root]);

  const savePins = (change: (items: AppImagePin[]) => AppImagePin[]) => {
    const next = change(stored.current ? readPins(pins) : pins);
    try {
      localStorage.setItem(KEY, JSON.stringify(next));
      stored.current = true;
    } catch {
      stored.current = false;
      toast(t("Solo se pudo guardar el acceso para esta sesión."), "error");
    }
    setPins(next);
  };

  useEffect(() => {
    if (!enabled) return;
    // A pinned package shows the name the app reports (Sublime Text), not its filename (sublime-text_build-4200_amd64).
    const onName = (event: Event) => {
      const { path, distro, name } = (event as CustomEvent<LinuxAppNameDetail>).detail;
      const id = appImagePin(path, distro)?.id;
      setPins((items) => {
        if (!items.some((item) => item.id === id && item.name !== name)) return items;
        const next = items.map((item) => item.id === id ? { ...item, name } : item);
        try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* the name stays for this session */ }
        return next;
      });
    };
    window.addEventListener("maquina:appimage-name", onName);
    return () => window.removeEventListener("maquina:appimage-name", onName);
  }, [enabled]);

  const uninstall = async (pin: AppImagePin) => {
    if (pending.current.has(pin.id)) return;
    pending.current.add(pin.id);
    toast(t("Desinstalando {name} de {distro}…", { name: pin.name, distro: pin.distro }));
    try {
      // Close its windows first: removing the files of a running app can crash it mid-write.
      const store = useWorkspaceStore.getState();
      const active = store.getActiveWorkspace().id;
      for (const workspace of store.workspaces) {
        for (const node of workspace.nodes) {
          if (node.type !== "appimage" || !node.config.appImagePath || !node.config.appImageDistro ||
            appImagePin(node.config.appImagePath, node.config.appImageDistro)?.id !== pin.id) continue;
          if (workspace.id === active) store.removeNode(node.id);
          else await closeAppImage(node.id).catch(() => {});
        }
      }
      const removed = await uninstallLinuxApp(pin.path, pin.distro);
      savePins((items) => items.filter((item) => item.id !== pin.id));
      toast(removed === null ? t("{name} ya no estaba instalada en {distro}.", { name: pin.name, distro: pin.distro })
        : removed ? t("Se desinstaló {name} de {distro}.", { name: pin.name, distro: pin.distro })
        : t("Se borraron los archivos de {name} en {distro}.", { name: pin.name, distro: pin.distro }));
    } catch (error) {
      toast(t(String(error).replace(/^Error: /, "")), "error");
    } finally {
      pending.current.delete(pin.id);
    }
  };

  const launch = async (pin: AppImagePin, remember: boolean) => {
    if (pending.current.has(pin.id)) return false;
    pending.current.add(pin.id);
    try {
      const store = useWorkspaceStore.getState();
      const workspace = store.getActiveWorkspace();
      const existing = workspace.nodes.find((node) => node.type === "appimage" && node.config.appImagePath && node.config.appImageDistro &&
        appImagePin(node.config.appImagePath, node.config.appImageDistro)?.id === pin.id);
      const owner = existing?.id ?? store.addNode("appimage", {
        title: pin.name, config: { appImagePath: pin.path, appImageDistro: pin.distro },
      });
      if (existing) {
        if (workspace.layoutMode === "canvas") store.focusAndFrameNode(owner);
        else store.focusNode(owner);
      }
      let reported: string | undefined;
      const onName = (event: Event) => {
        const detail = (event as CustomEvent<LinuxAppNameDetail>).detail;
        if (detail.owner === owner) reported = detail.name;
      };
      window.addEventListener("maquina:appimage-name", onName);
      try { await startAppImage(owner, pin.path, pin.distro); }
      finally { window.removeEventListener("maquina:appimage-name", onName); }
      if (remember) {
        savePins((items) => items.some((item) => item.id === pin.id) ? items : [...items, { ...pin, name: reported ?? pin.name }]);
      }
      return true;
    } catch (error) {
      toast(t(String(error).replace(/^Error: /, "")), "error");
      return false;
    } finally {
      pending.current.delete(pin.id);
    }
  };

  const launcher: DockItemData = {
    id: "linux-apps",
    label: t("Apps de Linux"),
    icon: <TuxIcon className="w-[1em] h-[1em]" strokeWidth={1.7} />,
    className: dragOver ? "ring-2 ring-[var(--tint)]" : undefined,
    onClick: () => {
      const anchor = root.current?.querySelector(DOCK_ITEM)?.getBoundingClientRect();
      if (anchor) setPanel((open) => open ? null : { anchor });
    },
  };
  const pinnedItems = pins.map<DockItemData>((pin) => ({
    id: pin.id,
    label: `${pin.name} · ${pin.distro}`,
    icon: <AppImageIcon path={pin.path} className="h-[1em] w-[1em]" />,
    onClick: () => void launch(pin, false),
    menu: [{
      label: t("Quitar del Dock"),
      icon: <PinOff className="w-[1em] h-[1em]" />,
      onClick: () => savePins((items) => items.filter((item) => item.id !== pin.id)),
    }, ...(linuxAppKind(pin.path) === "appimage" ? [] : [{
      label: t(installsPackage(pin.path) ? "Desinstalar de {distro}" : "Borrar archivos de {distro}", { distro: pin.distro }),
      icon: <Trash2 className="w-[1em] h-[1em]" />,
      danger: true,
      items: [{
        label: t(installsPackage(pin.path) ? "Sí, desinstalar {name}" : "Sí, borrar sus archivos", { name: pin.name }),
        danger: true,
        onClick: () => void uninstall(pin),
      }],
    }])],
  }));

  return {
    launcher: enabled ? launcher : null,
    pinnedItems: enabled ? pinnedItems : [],
    popover: panel && <AppImagePopover
      key={panel.path ?? "picker"} anchor={panel.anchor} initialPath={panel.path}
      ignoreEl={root.current?.querySelector(DOCK_ITEM)}
      onClose={() => setPanel((open) => open === panel ? null : open)} onLaunch={launch}
    />,
  };
}

function AppImagePopover({ anchor, initialPath, ignoreEl, onClose, onLaunch }: {
  anchor: DOMRect;
  initialPath?: string;
  ignoreEl?: Element | null;
  onClose: () => void;
  onLaunch: (pin: AppImagePin, remember: boolean) => Promise<boolean>;
}) {
  const [distros, setDistros] = useState<string[] | null>(null);
  const [path, setPath] = useState(initialPath ?? "");
  const [distro, setDistro] = useState("");
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState<"pick" | "launch" | null>(null);
  const selected = distro || distros?.[0] || "";
  const pin = appImagePin(path, selected);

  useEffect(() => {
    let alive = true;
    void listWslDistros().then((list) => { if (alive) setDistros(list); });
    return () => { alive = false; };
  }, []);

  const pick = async () => {
    setBusy("pick");
    try {
      const file = await invoke<string | null>("appimage_pick");
      if (file) setPath(file);
    } catch (error) {
      toast(t(String(error).replace(/^Error: /, "")), "error");
    } finally {
      setBusy(null);
    }
  };

  const kind = path ? linuxAppKind(path) : null;
  return <AnchoredPopover anchor={anchor} label={t("Apps de Linux")} placement="above" width={340}
    ignoreEl={ignoreEl} onClose={onClose}>
    <div className="flex flex-col gap-3 p-1">
      <div className="flex items-center gap-2 text-sm font-semibold"><TuxIcon className="size-4" />{t("Apps de Linux")}</div>
      {path ? <div className="truncate text-sm" title={path}>{path.split(/[\\/]/).pop()}</div>
        : <p className="text-xs text-[var(--muted-foreground)]">{t("Arrastra al Dock un AppImage, un paquete .deb, .rpm o .snap, o un archivo .tar, o elige un archivo.")}</p>}
      <Button type="button" size="sm" disabled={!!busy} onClick={() => void pick()}>
        <FolderOpen size={14} /> {t("Elegir archivo…")}
      </Button>
      {distros && (distros.length > 0
        ? <Select aria-label={t("Distribución de Linux")} value={selected} disabled={!!busy}
            onChange={(event) => setDistro(event.target.value)} options={distros.map((name) => ({ value: name, label: name }))} />
        : <p role="status" className="text-xs text-[var(--muted-foreground)]">{t("Para abrir aplicaciones de Linux, instala una distribución de WSL 2.")}</p>)}
      {pin && kind && kind !== "appimage" && <p className="text-xs text-[var(--muted-foreground)]" data-linux-app-note="">
        {t(kind === "tar" ? "Se descomprimirá en tu carpeta de {distro} la primera vez."
          : kind === "rpm" ? "Se instalará en {distro} con su gestor de paquetes (o se descomprimirá si no admite .rpm)."
          : kind === "deb" ? "Se instalará en {distro} con su gestor de paquetes (o se descomprimirá si no admite .deb)."
          : "Se instalará en {distro} con snap.", { distro: selected })}
      </p>}
      {pin && <>
        <label className="flex items-center gap-2 text-xs">
          <input type="checkbox" checked={remember} disabled={!!busy} onChange={(event) => setRemember(event.target.checked)} />
          {t("Fijar en el Dock")}
        </label>
        <Button type="button" variant="primary" size="sm" disabled={!!busy} onClick={async () => {
          setBusy("launch");
          if (await onLaunch(pin, remember)) onClose();
          setBusy(null);
        }}>{t(busy === "launch" ? "Abriendo aplicación de Linux…" : "Abrir con {distro}", { distro: selected })}</Button>
      </>}
    </div>
  </AnchoredPopover>;
}
