import { getCurrentWebview } from "@tauri-apps/api/webview";
import { listen } from "@tauri-apps/api/event";
import { ArrowLeft, Download, ExternalLink, LayoutGrid, Loader2, PictureInPicture2, Power, RefreshCw, Search, Smartphone, Trash2, Undo2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import {
  androidAppsClose, androidAppsGetScrcpy, androidAppsInstall, androidAppsKey, androidAppsLaunch, androidAppsList,
  androidAppsOpen, androidAppsPick, androidAppsPowerOff, androidAppsPowerOn, androidAppsStatus, androidAppsSync,
  androidAppsUninstall, isAndroidPackage, type AndroidApp, type AndroidAppsStatus, type AndroidAppWindow,
} from "../../lib/androidAppsApi";
import { t } from "../../lib/i18n";
import { fitSize } from "../../lib/mirrorFit";
import { mirrorPlacement } from "../../lib/mirrorPlacement";
import { useResizeHold } from "../../lib/resizeHold";
import { isTauriEnvironment, openExternalUrl } from "../../lib/tauriBridge";
import { toast } from "../../lib/toast";
import { useSettingsStore } from "../../store/useSettingsStore";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import type { WorkspaceNode } from "../../types/workspace";
import { ActionButton, Button, EmptyHint, StatusDot, TextInput, Toolbar, ToolButton } from "../ui/kit";
import { AndroidAppsIcon } from "./AndroidAppsIcon";

const STUDIO_URL = "https://developer.android.com/studio";
const IMAGES_URL = "https://developer.android.com/studio/run/managing-avds";
const WIDGET_TITLE = "Android APK";
const PHONE_TITLE = "Android";
/** Right after Android starts, scrcpy can fail to connect; the widget tries again on its own this many times */
const OPEN_ATTEMPTS = 3;
/** Rust's answer while Android is not on (android_apps.rs, ready_adb) */
const NOT_READY = "Android todavía no está listo.";

/**
 * The whole phone has a known shape (scrcpy reports the picture's size, also when the phone turns): the widget takes
 * it instead of showing black bars. When the user resizes the widget, the other side follows.
 */
function useFrameFit(node: WorkspaceNode, body: RefObject<HTMLDivElement | null>, frame: readonly [number, number] | null | undefined, active: boolean) {
  const nodeRef = useRef(node);
  nodeRef.current = node;
  const fitted = useRef<{ w: number; h: number } | null>(null);
  const aspect = frame && frame[0] > 0 && frame[1] > 0 ? frame[0] / frame[1] : 0;
  useEffect(() => {
    if (!active || !aspect) return;
    const fit = () => {
      const current = nodeRef.current;
      const element = body.current;
      const root = element?.closest<HTMLElement>("[data-tiling-node-id]");
      const state = useWorkspaceStore.getState();
      const space = state.workspaces.find((w) => w.id === state.activeWorkspaceId);
      if (!element || !root || useResizeHold.getState().resizing || space?.layoutMode === "tiling" ||
          current.maximized || current.minimized || current.pinned) return;
      const rect = element.getBoundingClientRect();
      if (rect.width < 40 || rect.height < 40) return;
      if (Math.abs(aspect / (rect.width / rect.height) - 1) < 0.02) {
        fitted.current = { w: current.width, h: current.height };
        return;
      }
      const scale = root.getBoundingClientRect().width / current.width;
      if (!(scale > 0)) return;
      const size = fitSize({ aspect, nodeW: current.width, nodeH: current.height, bodyW: rect.width / scale, bodyH: rect.height / scale, fitted: fitted.current });
      if (size.width === current.width && size.height === current.height) return;
      fitted.current = { w: size.width, h: size.height };
      state.updateNode(current.id, size);
    };
    fit();
    const observer = new ResizeObserver(fit);
    if (body.current) observer.observe(body.current);
    const unsubscribe = useResizeHold.subscribe((current, previous) => {
      if (previous.resizing && !current.resizing) fit();
    });
    return () => { observer.disconnect(); unsubscribe(); };
  }, [active, aspect, body, node.pinned, node.minimized, node.maximized]);
}

function tileColor(name: string) {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  return `hsl(${Math.abs(hash) % 360} 55% 42%)`;
}

function AppTile({ app, onOpen, onRemove }: { app: AndroidApp; onOpen: () => void; onRemove?: () => void }) {
  const [confirm, setConfirm] = useState(false);
  return (
    <div className="group relative">
      <button type="button" title={app.package} onClick={onOpen} onMouseLeave={() => setConfirm(false)}
        className="flex w-full flex-col items-center gap-1.5 rounded-xl p-2 text-center hover:bg-[var(--tint-soft)] focus-visible:outline focus-visible:outline-[var(--tint)] cursor-pointer">
        {app.icon
          ? <img src={app.icon} alt="" draggable={false} className="size-11 select-none object-contain" />
          : <span className="grid size-11 place-items-center rounded-full text-base font-semibold text-white shadow-sm"
              style={{ background: tileColor(app.name) }}>
              {app.name.trim().charAt(0).toUpperCase() || "?"}
            </span>}
        <span className="line-clamp-2 w-full text-[11px] leading-tight text-neutral-300">{app.name}</span>
      </button>
      {onRemove && (confirm
        ? <button type="button" onClick={onRemove}
            className="absolute right-0 top-0 rounded-full bg-[var(--destructive)] px-2 py-0.5 text-[10px] font-medium text-white cursor-pointer">
            {t("Desinstalar")}
          </button>
        : <button type="button" aria-label={t("Desinstalar {name}", { name: app.name })} title={t("Desinstalar")}
            onClick={() => setConfirm(true)}
            className="absolute right-0.5 top-0.5 hidden size-6 place-items-center rounded-full bg-neutral-900/90 text-neutral-400 hover:text-white group-hover:grid group-focus-within:grid cursor-pointer">
            <Trash2 size={12} />
          </button>)}
    </div>
  );
}

/**
 * «Android APK». By default it is the phone itself: Android's own home screen, apps and buttons, shown in the
 * widget. A toolbar button switches to Maquina's lighter list of apps, where each app opens on its own, the size of
 * the widget.
 */
export function AndroidAppsWidget({ node }: { node: WorkspaceNode }) {
  const updateConfig = useWorkspaceStore((state) => state.updateNodeConfig);
  const updateNode = useWorkspaceStore((state) => state.updateNode);
  const zoom = useSettingsStore((state) => state.zoomLevel) || 1;
  const resizing = useResizeHold((state) => state.resizing);
  const viewport = useWorkspaceStore((state) => state.workspaces.find((space) => space.id === state.activeWorkspaceId)?.viewport);
  const root = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<AndroidAppsStatus>();
  const [apps, setApps] = useState<AndroidApp[]>();
  const [loadingApps, setLoadingApps] = useState(false);
  const [view, setView] = useState<AndroidAppWindow>({ state: "idle", package: null, error: null });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [query, setQuery] = useState("");
  const [dropping, setDropping] = useState(false);
  const autoStarted = useRef(false);
  /** set after a failed opening, so the widget does not retry in a loop; any choice of the user clears it */
  const paused = useRef(false);
  const opening = useRef(false);
  const syncing = useRef(false);
  /** failed openings in a row (reset once the app shows) */
  const attempts = useRef(0);
  const retryTimer = useRef<number | undefined>(undefined);
  /** bumped to open the app again after a pause (a retry, or a switch to or from the floating window) */
  const [retryTick, setRetryTick] = useState(0);
  /** the widget looked once for an app window left open by its previous mount */
  const adoptChecked = useRef(false);
  /** bumped whenever the widget closes its window on purpose, so an answer about the old window is ignored */
  const epoch = useRef(0);

  const listMode = node.config.androidView === "apps";
  // the app to show: a package, "" for the whole phone, or none (the app list)
  const target = node.config.androidAppPackage ?? (listMode ? undefined : "");
  const wantsApp = typeof target === "string";
  const phone = target === "";
  const floating = node.config.androidAppFloating === true;
  const floatingRef = useRef(floating);
  floatingRef.current = floating;
  const ready = status?.power === "ready";
  const missing = !!status && (!status.supported || !status.emulator || !status.image || !status.scrcpy);
  const shown = wantsApp && view.state !== "idle";
  const appOpen = shown && view.state === "open";
  const waitingForPicture = shown && !view.frame;

  // the whole phone has a fixed shape: the widget takes it instead of showing black bars
  useFrameFit(node, body, view.frame, phone && appOpen && !floating);

  const refreshStatus = useCallback(async () => {
    try { setStatus(await androidAppsStatus()); }
    catch (err) { setError(String(err)); }
  }, []);

  // Show a resumed device as soon as Rust sees boot_completed; polling also covers a missed event.
  useEffect(() => {
    if (!isTauriEnvironment()) return;
    const listener = listen("android-apps-ready", refreshStatus).catch(() => undefined);
    return () => { void listener.then((stop) => stop?.()); };
  }, [refreshStatus]);

  // status: often while Android starts, calmly otherwise (it also tells Maquina the widget is still in use)
  useEffect(() => {
    void refreshStatus();
    const busyState = status?.power === "starting" || status?.power === "stopping" || status?.downloading;
    const timer = window.setInterval(() => void refreshStatus(), busyState ? 700 : 5000);
    return () => window.clearInterval(timer);
  }, [refreshStatus, status?.power, status?.downloading]);

  // Android starts on its own when the widget is shown and everything it needs is installed
  useEffect(() => {
    if (!status || missing || autoStarted.current || status.power !== "off" || status.error) return;
    autoStarted.current = true;
    void androidAppsPowerOn().catch((err) => setError(String(err))).finally(() => void refreshStatus());
  }, [missing, refreshStatus, status]);

  // Android closed while showing something: its window is gone
  useEffect(() => {
    if (status && status.power !== "ready" && view.state !== "idle") setView({ state: "idle", package: null, error: null });
  }, [status, view.state]);

  const loadApps = useCallback(async (refresh = false) => {
    setLoadingApps(true);
    try { setApps(await androidAppsList(refresh)); }
    catch (err) { setError(String(err)); }
    finally { setLoadingApps(false); }
  }, []);

  useEffect(() => {
    if (ready && !wantsApp) void loadApps();
    if (!ready) setApps(undefined);
  }, [loadApps, ready, wantsApp]);

  const open = useCallback(async (pkg: string, name: string) => {
    const element = body.current;
    if (!element || opening.current) return;
    opening.current = true;
    setError("");
    const rect = element.getBoundingClientRect();
    try {
      await androidAppsOpen(node.id, pkg, { x: rect.left * zoom, y: rect.top * zoom, width: rect.width * zoom, height: rect.height * zoom },
        zoom, floatingRef.current, pkg ? name : "");
      updateConfig(node.id, { androidAppPackage: pkg || undefined, androidAppName: pkg ? name : undefined });
      updateNode(node.id, { title: pkg ? name : PHONE_TITLE });
      setView({ state: "opening", package: pkg, error: null });
    } catch (err) {
      // Android went to sleep or is restarting (another Maquina, or the widget's status is a moment old): the app
      // opens again by itself once Android is ready, so the widget keeps it
      if (String(err).includes(NOT_READY)) { void refreshStatus(); return; }
      paused.current = true;
      setError(String(err));
      updateConfig(node.id, { androidAppPackage: undefined, androidAppName: undefined });
    } finally {
      opening.current = false;
    }
  }, [node.id, refreshStatus, updateConfig, updateNode, zoom]);

  /** Shows the phone, or Maquina's app list (closing whatever the widget showed) */
  const switchTo = useCallback(async (mode: "phone" | "apps") => {
    epoch.current += 1;
    paused.current = false;
    setError("");
    const current = node.config.androidAppPackage;
    updateConfig(node.id, { androidView: mode, androidAppPackage: undefined, androidAppName: undefined, androidAppFloating: false,
      ...(current ? { androidPrevApp: { package: current, name: node.config.androidAppName ?? "" } } : {}) });
    updateNode(node.id, { title: mode === "phone" ? PHONE_TITLE : WIDGET_TITLE });
    setView({ state: "idle", package: null, error: null });
    attempts.current = 0;
    await androidAppsClose(node.id).catch(() => {});
  }, [node.config.androidAppName, node.config.androidAppPackage, node.id, updateConfig, updateNode]);

  /** The nav bar's □: Android's recents does nothing on an app's own display, so it swaps to the previous app */
  const switchToPrevious = useCallback(async () => {
    const prev = node.config.androidPrevApp;
    const current = node.config.androidAppPackage;
    if (!prev || !current || prev.package === current) return;
    epoch.current += 1;
    paused.current = true;
    setError("");
    attempts.current = 0;
    await androidAppsClose(node.id).catch(() => {});
    updateConfig(node.id, { androidAppPackage: prev.package, androidAppName: prev.name,
      androidPrevApp: { package: current, name: node.config.androidAppName ?? "" } });
    updateNode(node.id, { title: prev.name || WIDGET_TITLE });
    paused.current = false;
    setView({ state: "idle", package: null, error: null });
    setRetryTick((tick) => tick + 1);
  }, [node.config.androidAppName, node.config.androidAppPackage, node.config.androidPrevApp, node.id, updateConfig, updateNode]);

  /** A floating window has scrcpy's own frame (to move and resize it), so it opens again in the other mode */
  const setFloating = useCallback(async (value: boolean) => {
    epoch.current += 1;
    paused.current = true;
    await androidAppsClose(node.id).catch(() => {});
    updateConfig(node.id, { androidAppFloating: value });
    floatingRef.current = value;
    paused.current = false;
    setView({ state: "idle", package: null, error: null });
    setRetryTick((tick) => tick + 1);
  }, [node.id, updateConfig]);

  useEffect(() => () => window.clearTimeout(retryTimer.current), []);

  // the widget remembers what it showed: once Android is ready, it opens again (after a restart or a sleep)
  useEffect(() => {
    if (!ready || !wantsApp || view.state !== "idle" || opening.current || paused.current) return;
    const name = node.config.androidAppName ?? "";
    if (adoptChecked.current) { void open(target, name); return; }
    // Coming back to this space (or a reload): the app may still be open, only hidden. Showing it again is instant;
    // opening it anew would take a second or two.
    adoptChecked.current = true;
    opening.current = true;
    void androidAppsSync(node.id, mirrorPlacement(body.current, zoom, false, floatingRef.current))
      .catch(() => null)
      .then((current) => {
        opening.current = false;
        const alive = current && (current.state === "open" || current.state === "opening");
        if (alive && current.package === target && !!current.floating === floatingRef.current) setView(current);
        else void open(target, name);
      });
  }, [node.config.androidAppName, node.id, open, ready, retryTick, target, view.state, wantsApp, zoom]);

  const sync = useCallback(async () => {
    if (syncing.current) return;
    syncing.current = true;
    try {
      const asked = epoch.current;
      const placement = mirrorPlacement(body.current, zoom, !!node.minimized, floating);
      const result = await androidAppsSync(node.id, { ...placement, resizing });
      // the widget closed this window itself meanwhile (to show something else): the answer is about the old one
      if (asked !== epoch.current) return;
      if (result.state === "closed") {
        setView({ state: "idle", package: null, error: null });
        if (result.floating && !result.error) {
          // the floating window was closed: the app comes back into the widget
          floatingRef.current = false;
          updateConfig(node.id, { androidAppFloating: false });
          return;
        }
        if (result.error && attempts.current + 1 < OPEN_ATTEMPTS) {
          // usually Android had only just started: try again in a moment
          attempts.current += 1;
          paused.current = true;
          window.clearTimeout(retryTimer.current);
          retryTimer.current = window.setTimeout(() => { paused.current = false; setRetryTick((tick) => tick + 1); }, 1500);
          return;
        }
        attempts.current = 0;
        paused.current = !!result.error;
        if (result.error) setError(result.error);
        // a single app goes back to the list; the phone stays (it opens again unless it failed)
        if (node.config.androidAppPackage) {
          updateConfig(node.id, { androidAppPackage: undefined, androidAppName: undefined,
            androidPrevApp: { package: node.config.androidAppPackage, name: node.config.androidAppName ?? "" } });
          updateNode(node.id, { title: WIDGET_TITLE });
        }
      } else {
        if (result.state === "open" && result.frame) attempts.current = 0;
        // "idle": Android went to sleep or restarted; it opens again once Android is ready
        setView((prev) => prev.state === result.state && prev.package === result.package &&
          prev.needsNativeSize === result.needsNativeSize &&
          prev.frame?.[0] === result.frame?.[0] && prev.frame?.[1] === result.frame?.[1] ? prev : result);
      }
    } catch (err) {
      setError(String(err));
    } finally {
      syncing.current = false;
    }
  }, [floating, node.config.androidAppName, node.config.androidAppPackage, node.id, node.minimized, resizing, updateConfig, updateNode, zoom]);

  // scrcpy chooses the encoder size at launch. Upgrade once after an enlargement settles.
  useEffect(() => {
    if (!appOpen || !phone || floating || resizing || !view.needsNativeSize) return;
    const timer = window.setTimeout(() => void open("", ""), 500);
    return () => window.clearTimeout(timer);
  }, [appOpen, phone, floating, resizing, view.needsNativeSize, open]);

  useEffect(() => {
    if (!wantsApp || view.state === "idle") return;
    let retryFrame = 0;
    const refresh = () => {
      if (syncing.current) {
        if (!retryFrame) retryFrame = window.requestAnimationFrame(() => { retryFrame = 0; refresh(); });
        return;
      }
      void sync();
    };
    refresh();
    const observer = new ResizeObserver(refresh);
    if (body.current) observer.observe(body.current);
    // quick while the window appears, calmer once it is in place (Maquina also moves it on layout changes)
    const timer = window.setInterval(refresh, view.state === "opening" ? 120 : 450);
    window.addEventListener("maquina:overlay-layout", refresh);
    return () => {
      observer.disconnect();
      window.cancelAnimationFrame(retryFrame);
      window.clearInterval(timer);
      window.removeEventListener("maquina:overlay-layout", refresh);
    };
  }, [sync, view.state, viewport, wantsApp]);

  // leaving the board hides the app window; closing the widget closes it (see the workspace store)
  useEffect(() => () => {
    void androidAppsSync(node.id, { x: 0, y: 0, width: 0, height: 0, visible: false, floating: floatingRef.current, exclusions: [] }).catch(() => {});
  }, [node.id]);

  const installFile = useCallback(async (path: string) => {
    if (!isAndroidPackage(path)) {
      setError(t("Elige un archivo .apk, .xapk o .apks."));
      return;
    }
    setBusy(t("Instalando {name}…", { name: path.split(/[\\/]/).pop() ?? "" }));
    setError("");
    try {
      const installed = await androidAppsInstall(path);
      toast(t("App instalada"), "done");
      if (phone) {
        if (installed) await androidAppsLaunch(installed);
        return;
      }
      const list = await androidAppsList(true);
      setApps(list);
      const app = installed ? list.find((item) => item.package === installed) : undefined;
      if (app) { paused.current = false; await open(app.package, app.name); }
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy("");
    }
  }, [open, phone]);

  async function pickAndInstall() {
    try {
      const path = await androidAppsPick();
      if (path) await installFile(path);
    } catch (err) {
      setError(String(err));
    }
  }

  // APK files dropped on the widget get installed (over the phone or an app, scrcpy's own window takes the drop)
  useEffect(() => {
    if (!isTauriEnvironment() || !ready) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (payload.type === "leave") { setDropping(false); return; }
      const scale = window.devicePixelRatio || 1;
      const over = document.elementFromPoint(payload.position.x / scale, payload.position.y / scale);
      const ours = !!over && !!root.current?.contains(over);
      if (payload.type !== "drop") {
        setDropping(ours && (payload.type !== "enter" || payload.paths.some(isAndroidPackage)));
        return;
      }
      setDropping(false);
      if (!ours) return;
      const files = payload.paths.filter(isAndroidPackage);
      if (files.length === 0) setError(t("Elige un archivo .apk, .xapk o .apks."));
      else void installFile(files[0]);
    }).then((stop) => { if (disposed) stop(); else unlisten = stop; }).catch(() => {});
    return () => { disposed = true; unlisten?.(); };
  }, [installFile, ready]);

  async function uninstall(app: AndroidApp) {
    setBusy(t("Desinstalando {name}…", { name: app.name }));
    try {
      await androidAppsUninstall(app.package);
      setApps(await androidAppsList(true));
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy("");
    }
  }

  async function getScrcpy() {
    setError("");
    const pending = androidAppsGetScrcpy();
    void refreshStatus();
    try { await pending; toast(t("scrcpy está listo"), "done"); }
    catch (err) { setError(String(err)); }
    finally { void refreshStatus(); }
  }

  async function powerOn() {
    setError("");
    paused.current = false;
    autoStarted.current = true;
    try { await androidAppsPowerOn(); }
    catch (err) { setError(String(err)); }
    finally { void refreshStatus(); }
  }

  async function powerOff() {
    paused.current = true;
    setView({ state: "idle", package: null, error: null });
    await androidAppsClose(node.id).catch(() => {});
    autoStarted.current = true;
    try { await androidAppsPowerOff(); }
    catch (err) { setError(String(err)); }
    finally { paused.current = false; void refreshStatus(); }
  }

  const filtered = useMemo(() => {
    const words = query.trim().toLowerCase();
    return (apps ?? []).filter((app) => !words || app.name.toLowerCase().includes(words) || app.package.includes(words));
  }, [apps, query]);
  const userApps = filtered.filter((app) => !app.system);
  const systemApps = filtered.filter((app) => app.system);

  const statusText = status?.downloading ? t("Descargando scrcpy…")
    : status?.power === "starting" ? t("Encendiendo Android… {s} s", { s: status.seconds })
    : status?.power === "stopping" ? t("Apagando Android…")
    : ready ? status?.image ?? t("Android")
    : t("Android apagado");
  const single = shown && !phone;
  // shown as soon as an app is chosen, so the app's window opens at its final height
  const navBar = ready && !!node.config.androidAppPackage && !floating;
  const prevApp = node.config.androidPrevApp && node.config.androidPrevApp.package !== node.config.androidAppPackage
    ? node.config.androidPrevApp : undefined;

  const installButton = <ToolButton aria-label={t("Instalar app")} title={t("Instalar app (.apk, .xapk)")} icon={<Download size={13} />}
    disabled={!!busy} onClick={() => void pickAndInstall()}>{phone ? undefined : t("Instalar app")}</ToolButton>;
  const floatButton = <ToolButton title={t(floating ? "Volver al widget" : "Ventana flotante")} aria-label={t(floating ? "Volver al widget" : "Ventana flotante")}
    active={floating} icon={<PictureInPicture2 size={14} />} onClick={() => void setFloating(!floating)} />;
  const powerButton = <ToolButton aria-label={t("Apagar Android")} title={t("Apagar Android")} icon={<Power size={13} />} onClick={() => void powerOff()} />;

  return (
    <div ref={root} className="relative flex h-full min-h-0 flex-col overflow-hidden text-xs">
      <Toolbar className="!h-auto min-h-10 flex-wrap py-1.5">
        {single ? (
          <div className="flex min-w-0 items-center gap-1">
            <ToolButton aria-label={t("Volver a las apps")} title={t("Volver a las apps")} icon={<ArrowLeft size={14} />} onClick={() => void switchTo("apps")} />
            <span className="truncate font-medium">{node.config.androidAppName}</span>
            {waitingForPicture && <Loader2 size={12} className="shrink-0 animate-spin text-neutral-500" />}
          </div>
        ) : (
          <div className="flex min-w-0 items-center gap-2 px-1">
            <StatusDot tone={ready ? "ok" : status?.power === "starting" || status?.power === "stopping" ? "warn" : "idle"} />
            <span role="status" className="truncate">{phone && ready ? t(waitingForPicture ? "Conectando Android…" : "Android") : statusText}</span>
            {phone && waitingForPicture && <Loader2 size={12} className="shrink-0 animate-spin text-neutral-500" />}
          </div>
        )}
        <div className="flex shrink-0 items-center gap-0.5">
          {single ? <>
            {floating && <ToolButton aria-label={t("Atrás (Android)")} title={t("Atrás (Android)")} icon={<Undo2 size={13} />} disabled={!appOpen}
              onClick={() => void androidAppsKey(node.id, "back").catch((err) => setError(String(err)))} />}
            {floatButton}
          </> : phone ? <>
            {ready && installButton}
            <ToolButton aria-label={t("Lista de apps de Maquina (más ligera)")} title={t("Lista de apps de Maquina (más ligera)")}
              icon={<LayoutGrid size={13} />} onClick={() => void switchTo("apps")} />
            {appOpen && floatButton}
            {ready && powerButton}
          </> : <>
            {ready && installButton}
            <ToolButton aria-label={t("Ver el teléfono Android")} title={t("Ver el teléfono Android")} icon={<Smartphone size={13} />}
              onClick={() => void switchTo("phone")} />
            {ready && <ToolButton aria-label={t("Actualizar la lista de apps")} title={t("Actualizar la lista de apps")} icon={<RefreshCw size={13} />}
              disabled={loadingApps} onClick={() => void loadApps(true)} />}
            {ready && powerButton}
          </>}
        </div>
      </Toolbar>
      {error && <p role="alert" className="border-b border-red-500/20 bg-red-500/10 px-3 py-2 text-[11px] text-red-300">{error}</p>}
      {busy && <p role="status" className="flex items-center gap-2 border-b border-neutral-800 px-3 py-2 text-[11px] text-neutral-300">
        <Loader2 size={12} className="animate-spin" />{busy}
      </p>}
      <div ref={body} className={`relative min-h-0 flex-1 overflow-hidden ${shown ? "bg-black" : ""}`}>
        {shown ? (floating ? <EmptyHint icon={<PictureInPicture2 size={20} />} title={t("Ventana flotante")}>
          {t("La app se muestra en una ventana aparte.")}
        </EmptyHint> : !appOpen && <div className="grid h-full place-items-center"><Loader2 size={18} className="animate-spin text-neutral-500" /></div>)
        : !status ? null : missing ? (
          <div className="h-full overflow-y-auto">
            <div className="mx-auto flex min-h-full max-w-[340px] flex-col justify-center gap-3 px-5 py-4">
              <AndroidAppsIcon className="size-[22px] text-neutral-400" strokeWidth={1.7} />
              <h3 className="font-semibold">{t("Apps de Android en Maquina")}</h3>
              {!status.supported ? <p className="text-neutral-400">{t("Las apps de Android en Maquina requieren Windows.")}</p>
              : !status.emulator ? <>
                <p className="leading-relaxed text-neutral-400">{t("Maquina usa el emulador oficial de Android. Instala Android Studio; trae el emulador y una imagen de Android lista para usar.")}</p>
                <Button size="sm" className="self-start" onClick={() => void openExternalUrl(STUDIO_URL).catch((err) => setError(String(err)))}>
                  {t("Descargar Android Studio")}<ExternalLink size={12} />
                </Button>
              </> : !status.image ? <>
                <p className="leading-relaxed text-neutral-400">{t("Falta una imagen de Android. En Android Studio, abre Device Manager y descarga una (mejor la que incluye Google Play).")}</p>
                <Button size="sm" className="self-start" onClick={() => void openExternalUrl(IMAGES_URL).catch((err) => setError(String(err)))}>
                  {t("Cómo descargarla")}<ExternalLink size={12} />
                </Button>
              </> : <>
                <p className="leading-relaxed text-neutral-400">{t("Falta scrcpy, la pieza que muestra las apps dentro del widget. Maquina la descarga por ti (unos 10 MB).")}</p>
                <ActionButton className="self-start" icon={status.downloading ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />}
                  disabled={status.downloading} onClick={() => void getScrcpy()}>
                  {t(status.downloading ? "Descargando scrcpy…" : "Descargar scrcpy")}
                </ActionButton>
              </>}
              <Button size="sm" variant="ghost" className="self-start" onClick={() => void refreshStatus()}>
                <RefreshCw size={12} />{t("Volver a comprobar")}
              </Button>
            </div>
          </div>
        ) : !ready ? (
          <div className="grid h-full place-items-center">
            {status.power === "starting" || status.power === "stopping" ? (
              <EmptyHint icon={<Loader2 size={20} className="animate-spin" />} title={statusText}>
                {status.power === "starting" && t(status.firstBoot
                  ? "La primera vez tarda unos minutos. Después arranca en segundos."
                  : "Unos segundos y estará listo.")}
              </EmptyHint>
            ) : (
              <div className="flex flex-col items-center gap-3 p-6 text-center">
                <EmptyHint icon={<AndroidAppsIcon className="size-5" strokeWidth={1.7} />} title={t("Android apagado")}>
                  {status.error ?? t("Se apaga solo cuando no lo usas, para liberar memoria.")}
                </EmptyHint>
                <ActionButton icon={<Power size={13} />} onClick={() => void powerOn()}>{t("Encender Android")}</ActionButton>
              </div>
            )}
          </div>
        ) : wantsApp ? (
          // the phone could not open (the error says why): offer to try again
          <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
            <EmptyHint icon={<Smartphone size={20} />} title={t("Android")} />
            <ActionButton icon={<RefreshCw size={13} />} onClick={() => { paused.current = false; void open(target, node.config.androidAppName ?? ""); }}>
              {t("Reintentar")}
            </ActionButton>
          </div>
        ) : (
          <div className="h-full overflow-y-auto p-3">
            {(apps?.length ?? 0) > 8 && (
              <div className="relative mb-3">
                <Search size={12} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-neutral-500" />
                <TextInput aria-label={t("Buscar apps")} placeholder={t("Buscar apps")} value={query}
                  onChange={(event) => setQuery(event.target.value)} className="!pl-7" />
              </div>
            )}
            {!apps ? (
              <div className="flex items-center justify-center gap-2 py-10 text-neutral-500"><Loader2 size={14} className="animate-spin" />{t("Cargando apps…")}</div>
            ) : <>
              {(userApps.length > 0 || !query) && <h4 className="mb-1 px-1 text-[11px] font-medium text-neutral-500">{t("Tus apps")}</h4>}
              <div className="grid grid-cols-[repeat(auto-fill,minmax(76px,1fr))] gap-1">
                {userApps.map((app) => <AppTile key={app.package} app={app} onOpen={() => { paused.current = false; void open(app.package, app.name); }} onRemove={() => void uninstall(app)} />)}
              </div>
              {userApps.length === 0 && !query && (
                <p className="px-1 pb-2 pt-1 text-[11px] leading-relaxed text-neutral-500">
                  {t("Arrastra aquí un archivo .apk para instalarlo, o usa «Instalar app».")}
                </p>
              )}
              {systemApps.length > 0 && <>
                <h4 className="mb-1 mt-3 px-1 text-[11px] font-medium text-neutral-500">{t("Del sistema")}</h4>
                <div className="grid grid-cols-[repeat(auto-fill,minmax(76px,1fr))] gap-1">
                  {systemApps.map((app) => <AppTile key={app.package} app={app} onOpen={() => { paused.current = false; void open(app.package, app.name); }} />)}
                </div>
              </>}
            </>}
          </div>
        )}
        {dropping && !shown && (
          <div className="pointer-events-none absolute inset-2 grid place-items-center rounded-xl border-2 border-dashed border-[var(--tint)] bg-[var(--tint-soft)] text-sm font-medium">
            {t("Suelta para instalar")}
          </div>
        )}
      </div>
      {navBar && (
        // an app on its own display has no Android navigation bar: the widget draws one under it (outside the app's
        // window, which sits over the body only)
        <nav aria-label={t("Navegación de Android")} className="flex h-9 shrink-0 items-stretch justify-center gap-6 bg-black">
          <NavButton label={t("Atrás (Android)")} disabled={!appOpen}
            onClick={() => void androidAppsKey(node.id, "back").catch((err) => setError(String(err)))}>
            <path d="M15.5 5.5 7.5 12l8 6.5z" />
          </NavButton>
          <NavButton label={t("Inicio: lista de apps")} onClick={() => void switchTo("apps")}>
            <circle cx="12" cy="12" r="6.5" />
          </NavButton>
          <NavButton label={prevApp ? t("Cambiar a {name}", { name: prevApp.name || prevApp.package }) : t("Sin app anterior")}
            disabled={!prevApp} onClick={() => void switchToPrevious()}>
            <rect x="6" y="6" width="12" height="12" rx="1.5" />
          </NavButton>
        </nav>
      )}
    </div>
  );
}

function NavButton({ label, disabled, onClick, children }: { label: string; disabled?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" aria-label={label} title={label} disabled={disabled} onClick={onClick}
      className="grid w-14 place-items-center text-neutral-300 hover:bg-white/10 hover:text-white disabled:opacity-35 disabled:hover:bg-transparent cursor-pointer disabled:cursor-default">
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true">
        {children}
      </svg>
    </button>
  );
}
