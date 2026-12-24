import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AppWindow,
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronUp,
  Code2,
  ExternalLink,
  Globe,
  Home,
  Lock,
  Monitor,
  MoreHorizontal,
  PanelLeft,
  PanelLeftClose,
  Printer,
  RotateCw,
  Search,
  Server,
  Smartphone,
  Star,
  Tablet,
  TriangleAlert,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { WorkspaceNode, type WidgetConfig } from "../../types/workspace";
import {
  browserStatus,
  BrowserAction,
  BrowserStatus,
  closeChildWebview,
  controlChildWebview,
  isTauriEnvironment,
  navigateChildWebview,
  onBrowserExtensionsChanged,
  onBrowserFocused,
  onBrowserHotkey,
  onBrowserDownload,
  onBrowserLoading,
  onBrowserUrlChanged,
  openExternalUrl,
  openNativeBrowserWindow,
  syncChildWebview,
  browserSnapshot,
} from "../../lib/tauriBridge";
import { describeAddress, engineById, resolveOmniboxInput, SEARCH_ENGINES, type SearchEngineId } from "../../lib/browserUrl";
import { useRecorderStore } from "../../store/useRecorderStore";
import { IS_LINUX } from "../../lib/platform";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { useSettingsStore } from "../../store/useSettingsStore";
import { AnchoredPopover, EmptyHint, Select, Toolbar, ToolButton } from "../ui/kit";
import { useWebServers } from "./useWebServers";
import { BrowserSidebar } from "./BrowserSidebar";
import { inList } from "../../lib/browserLibrary";
import { useBrowserLibrary } from "../../store/useBrowserLibraryStore";
import type { WebServer } from "../../lib/tauriBridge";
import { useResizeHold } from "../../lib/resizeHold";
import { BROWSER_OVERLAY_SELECTOR, NATIVE_MODAL_COVER, browserOverlayExclusions, hasAnimatingBrowserOverlay, type BrowserExclusion } from "../../lib/browserOverlays";
import { overlapsSettingsPanel } from "../../lib/settingsWindow";
import { instantMotion } from "../../lib/instantMotion";

/** Pixels the native page leaves free along the right and bottom edges, for the window's resize handles (6 px wide) */
const RESIZE_GUTTER = 8;

interface Props {
  node: WorkspaceNode;
  /** Where the browser saves its address, zoom… (default: the board window's node). The terminal view keeps its own panes. */
  onConfigChange?: (id: string, patch: Partial<WidgetConfig>) => void;
  /** Opens an address in another browser (default: a new browser window on the board) */
  onOpenElsewhere?: (url: string) => void;
  /** Whether this browser still exists, checked after it unmounts before its native page is closed (default: a board window) */
  isAlive?: (id: string) => boolean;
  /** A blank page takes the focus in its address bar when it opens (on the board: only the window just opened) */
  autoFocus?: boolean;
}

/** The screens a page can be seen at. A tablet or a phone gets that device's CSS width (and its height, when the card
 * is tall enough), centred in the card, so the page lays itself out as it would there. */
type ScreenMode = NonNullable<WidgetConfig["viewportMode"]>;
const SCREENS: Record<ScreenMode, { label: string; icon: typeof Monitor; width?: number; height?: number }> = {
  desktop: { label: "Escritorio", icon: Monitor },
  tablet: { label: "Tablet", icon: Tablet, width: 820, height: 1180 },
  mobile: { label: "Móvil", icon: Smartphone, width: 390, height: 844 },
};
const SCREEN_ORDER: ScreenMode[] = ["desktop", "tablet", "mobile"];

const POLL_MS = 700;
/** A load that never reports "finished" must not leave the spinner running forever. */
const LOADING_TIMEOUT_MS = 45_000;
const COVER_COLUMNS = 6;
const COVER_ROWS = 5;

interface Placement {
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
  /** hidden because something is on top of the page (not because it is out of view): a picture stands in for it */
  cover?: boolean;
  exclusions?: BrowserExclusion[];
}

/** One placement as sent to the native page (and the last one sent, to skip repeats). */
type SyncJob = Placement & { url: string; label: string };

/** How long covering the page waits for its picture: whatever covers it is already there. */
const SNAPSHOT_WAIT_MS = 450;

const FULL_WINDOW_LAYER = ".fixed.inset-0:not(.pointer-events-none)";
const LAYER_SELECTOR = `${BROWSER_OVERLAY_SELECTOR}, ${FULL_WINDOW_LAYER}`;

/** Whether a change in the app's tree brings, removes, shows or hides a layer that could lie over a browser. */
function touchesOverlayLayer(record: MutationRecord): boolean {
  const target = record.target instanceof Element ? record.target : null;
  // the terminal rewrites its own rows all the time: nothing in there floats over a browser
  if (target?.closest(".xterm")) return false;
  if (record.type === "attributes") return Boolean(target?.closest(LAYER_SELECTOR));
  for (const list of [record.addedNodes, record.removedNodes]) {
    for (const node of list) {
      if (node instanceof Element && (node.matches(LAYER_SELECTOR) || node.querySelector(LAYER_SELECTOR))) return true;
    }
  }
  return false;
}

/**
 * A full-window layer (a modal's scrim, the recording countdown) that is really over this page. One that is mounted
 * but not shown — inside a hidden view, invisible — or that lies under the page must not freeze the browser.
 */
function hasFullWindowCover(page: HTMLElement, rect: DOMRect): boolean {
  for (const layer of document.querySelectorAll<HTMLElement>(FULL_WINDOW_LAYER)) {
    if (layer.contains(page) || !layer.getClientRects().length) continue;
    const box = layer.getBoundingClientRect();
    const left = Math.max(box.left, rect.left), right = Math.min(box.right, rect.right);
    const top = Math.max(box.top, rect.top), bottom = Math.min(box.bottom, rect.bottom);
    if (right <= left || bottom <= top) continue;
    if (getComputedStyle(layer).visibility === "hidden") continue;
    // under the page (a background layer): only when both are hit and the page is the one on top
    const stack = document.elementsFromPoint((left + right) / 2, (top + bottom) / 2);
    const layerIndex = stack.findIndex((hit) => layer.contains(hit));
    const pageIndex = stack.findIndex((hit) => page.contains(hit));
    if (layerIndex >= 0 && pageIndex >= 0 && pageIndex < layerIndex) continue;
    return true;
  }
  return false;
}

export const BrowserWidget: React.FC<Props> = ({ node, onConfigChange, onOpenElsewhere, isAlive, autoFocus }) => {
  // A new browser opens on the home page of the chosen search engine. Addresses saved by older versions that pointed
  // at this very app (localhost:1420) are ignored too.
  const savedUrl = node.config.url ?? "";
  const restored = Boolean(savedUrl) && !/^https?:\/\/localhost:1420\/?$/i.test(savedUrl);
  const engineId = useBrowserLibrary((s) => s.engine);
  const [initialUrl] = useState(() => (restored ? savedUrl : engineById(useBrowserLibrary.getState().engine).homeUrl));
  const [url, setUrl] = useState<string>(initialUrl);
  const [inputVal, setInputVal] = useState<string>(initialUrl);
  const [editing, setEditing] = useState(false);
  const [loading, setLoading] = useState(false);
  const [status, setStatus] = useState<BrowserStatus | null>(null);
  const [webviewError, setWebviewError] = useState<string | null>(null);
  const [menuAnchor, setMenuAnchor] = useState<DOMRect | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  // Fallback for platforms without native clipping, and fully covering modals/resizing.
  const [snapshot, setSnapshot] = useState<string | null>(null);
  const snapshotRef = useRef<string | null>(null);
  // the native page was last left on screen (so covering it now first takes its picture)
  const shownRef = useRef(false);
  const inFlightRef = useRef(false);
  const pendingRef = useRef<SyncJob | null>(null);
  const mountedRef = useRef(true);
  // A video in full screen: the page fills the whole card of this browser (its bar and side panel included), not the screen
  const [pageFullscreen, setPageFullscreen] = useState(false);
  const fullscreenRef = useRef(false);
  const sidebarOpen = node.config.browserSidebar !== false;
  const toggleSidebarRef = useRef<() => void>(() => {});
  const toggleSidebar = () => toggleSidebarRef.current();
  // The side panel opens and folds with the terminal side panels' motion (240 ms ease-in-out, contents fading). It
  // stays mounted while it folds away; a toggle in mid-glide turns back from wherever the panel is.
  const [sidebarMounted, setSidebarMounted] = useState(sidebarOpen);
  const sidebarSlotRef = useRef<HTMLDivElement>(null);
  const sidebarSlide = useRef<Animation | null>(null);
  const sidebarShown = useRef(sidebarOpen);
  useLayoutEffect(() => {
    // opening from nothing: mount the slot first (before paint), this effect then runs again with it in place
    if (sidebarOpen && !sidebarMounted) { setSidebarMounted(true); return; }
    if (sidebarShown.current === sidebarOpen) return;
    sidebarShown.current = sidebarOpen;
    const slot = sidebarSlotRef.current;
    if (!slot) return;
    const gliding = sidebarSlide.current;
    const from = gliding ? { width: slot.getBoundingClientRect().width, opacity: Number(getComputedStyle(slot).opacity) } : { width: sidebarOpen ? 0 : slot.offsetWidth, opacity: sidebarOpen ? 0 : 1 };
    gliding?.cancel();
    sidebarSlide.current = null;
    if (instantMotion()) {
      slot.style.overflow = "";
      if (!sidebarOpen) setSidebarMounted(false);
      return;
    }
    // clipped only while it glides: at rest the resize grip reaches past the panel's edge
    slot.style.overflow = "hidden";
    const to = sidebarOpen ? { width: slot.offsetWidth, opacity: 1 } : { width: 0, opacity: 0 };
    const slide = slot.animate(
      [{ width: `${from.width}px`, opacity: from.opacity }, { width: `${to.width}px`, opacity: to.opacity }],
      { duration: 240, easing: "ease-in-out", fill: sidebarOpen ? "none" : "forwards" }
    );
    sidebarSlide.current = slide;
    slide.onfinish = () => {
      if (sidebarSlide.current !== slide) return;
      sidebarSlide.current = null;
      if (sidebarOpen) slot.style.overflow = "";
      else setSidebarMounted(false);
    };
  }, [sidebarOpen, sidebarMounted]);
  useEffect(() => () => sidebarSlide.current?.cancel(), []);
  const isFavorite = useBrowserLibrary((s) => Boolean(url && inList(s.favorites, url)));

  const rootRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const findRef = useRef<HTMLInputElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const urlRef = useRef<string>(initialUrl);
  urlRef.current = url;
  const editingRef = useRef(false);
  editingRef.current = editing;
  const zoomAppliedRef = useRef(false);
  const loadingTimer = useRef(0);
  // Dev servers running on this machine (Vite, Flask…), one click away. This app's own dev server is not one of them.
  const ownPort = typeof window !== "undefined" && /^(localhost|127\.0\.0\.1)$/.test(window.location.hostname) ? window.location.port : "";
  const servers = useWebServers().filter((s) => String(s.port) !== ownPort);
  const serverLabel = (s: WebServer) => (s.title || s.name.replace(/\.exe$/i, "")).slice(0, 24);
  const serverUrl = (s: WebServer) => `http://localhost:${s.port}`;
  const isOpen = (s: WebServer) => {
    try {
      const u = new URL(urlRef.current);
      return u.port === String(s.port) && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname);
    } catch {
      return false;
    }
  };
  const sameAddress = (a: string, b: string) => {
    try {
      return new URL(a).href === new URL(b).href;
    } catch {
      return a === b;
    }
  };
  // Right after typing an address the engine still reports the page we are leaving; that stale answer must not
  // win over what the user asked for (it would send the browser back to the old page).
  const navGuardRef = useRef<{ from: string; until: number } | null>(null);
  const isStaleAddress = (next: string) => {
    const guard = navGuardRef.current;
    if (!guard) return false;
    if (Date.now() > guard.until) {
      navGuardRef.current = null;
      return false;
    }
    return next === guard.from;
  };

  const lastSyncRef = useRef<SyncJob | null>(null);

  const updateBoardNodeConfig = useWorkspaceStore((s) => s.updateNodeConfig);
  const updateNodeConfig = onConfigChange ?? updateBoardNodeConfig;
  const commandPaletteOpen = useWorkspaceStore((s) => s.commandPaletteOpen);
  const settingsModalOpen = useSettingsStore((s) => s.settingsModalOpen);
  const zoomLevel = useSettingsStore((s) => s.zoomLevel);
  const widgetOpacity = useSettingsStore((s) => s.widgetOpacity);
  const effectiveAlpha = node.opacity ?? widgetOpacity;

  const viewport = useWorkspaceStore(
    (s) => (s.workspaces.find((w) => w.id === s.activeWorkspaceId) || s.workspaces[0]).viewport
  );
  // Moving, resizing or raising any other window can cover (or uncover) this browser: re-check on every change
  const layoutSignature = useWorkspaceStore((s) => {
    const ws = s.workspaces.find((w) => w.id === s.activeWorkspaceId) || s.workspaces[0];
    return ws.nodes
      .map((n) => `${n.id}:${n.x},${n.y},${n.width},${n.height},${n.zIndex},${n.maximized ? 1 : 0}`)
      .join("|");
  });

  const native = isTauriEnvironment();
  const nativeClipping = native && /Windows/i.test(navigator.userAgent);
  const childLabel = `child-wv-${node.id}`;
  const isModalOverlayOpen = commandPaletteOpen;
  // while the window is being resized by its edge the page steps aside (see resizeHold.ts)
  const resizing = useResizeHold((s) => s.resizing);
  const address = useMemo(() => describeAddress(url), [url]);

  /**
   * Where the native webview may be drawn. It is a separate OS surface that always paints above the HTML, so
   * anything that covers the card (another window, a menu, a dropdown, the dock) has to be detected by sampling
   * what is actually on top of the card.
   */
  const computePlacement = useCallback((): Placement | null => {
    if (!containerRef.current) return null;
    const page = fullscreenRef.current && rootRef.current ? rootRef.current : containerRef.current;
    const rect = page.getBoundingClientRect();
    const scale = zoomLevel || 1;
    const gutter = fullscreenRef.current ? 0 : RESIZE_GUTTER;
    // A tablet or phone screen sits in the middle of the card: only a side that reaches the card's edge leaves room
    // for the resize handles (with the desktop screen the page fills its area, so both do, as before)
    const area = fullscreenRef.current ? undefined : page.parentElement?.getBoundingClientRect();
    const gutterX = area && rect.right < area.right - 1 ? 0 : gutter;
    const gutterY = area && rect.bottom < area.bottom - 1 ? 0 : gutter;

    const onScreen =
      rect.width >= 60 &&
      rect.height >= 60 &&
      rect.right > 0 &&
      rect.bottom > 44 &&
      rect.left < window.innerWidth &&
      rect.top < window.innerHeight;
    const coveredByNativeModal = Boolean(document.querySelector(NATIVE_MODAL_COVER));
    const blockedByModal =
      coveredByNativeModal ||
      isModalOverlayOpen ||
      resizing ||
      (!nativeClipping && overlapsSettingsPanel(rect)) ||
      hasFullWindowCover(page, rect);

    let visible = onScreen && !blockedByModal;
    let height = rect.height;
    // An opaque top-layer dialog can hide the native child immediately, without taking a snapshot.
    let cover = onScreen && blockedByModal && !coveredByNativeModal;

    if (visible && nativeClipping) {
      // Terminal's wallpaper also uses data-widget-glass on its whole content
      // area. Only a canvas widget window owns this browser's DOM subtree.
      const root = rootRef.current?.closest(".widget-window") ?? rootRef.current;
      return {
        x: Math.round(rect.left * scale), y: Math.round(rect.top * scale),
        width: Math.round(Math.max(0, rect.width - gutterX) * scale),
        height: Math.round(Math.max(0, rect.height - gutterY) * scale),
        visible: true,
        exclusions: root ? browserOverlayExclusions(page, root, rect, scale) : [],
      };
    }

    if (visible) {
      const root = rootRef.current?.closest("[data-widget-glass]") ?? rootRef.current;
      let clipTop = Infinity;
      const left = Math.max(rect.left, 0);
      const right = Math.min(rect.right, window.innerWidth);
      const top = Math.max(rect.top, 44);
      const bottom = Math.min(rect.bottom, window.innerHeight);

      sampling: for (let r = 0; r < COVER_ROWS; r++) {
        for (let c = 0; c < COVER_COLUMNS; c++) {
          const px = left + 4 + ((right - left - 8) * c) / (COVER_COLUMNS - 1);
          const py = top + 4 + ((bottom - top - 8) * r) / (COVER_ROWS - 1);
          const el = document.elementFromPoint(px, py);
          if (!el || (root && root.contains(el))) continue;
          // The board itself showing through the window's rounded corners is behind the page, not on top of it
          if (el.closest("[data-canvas-backdrop]") || (root && el.contains(root))) continue;
          const clip = el.closest('[data-native-overlay="clip"]');
          if (clip) {
            // the dock: the page just ends above it
            clipTop = Math.min(clipTop, el.getBoundingClientRect().top, clip.getBoundingClientRect().top);
            continue;
          }
          visible = false; // another window, a menu or a dropdown is on top
          cover = true;
          break sampling;
        }
      }
      if (visible && clipTop < rect.bottom) {
        height = Math.max(0, clipTop - 4 - rect.top);
        if (height < 80) visible = false;
      }
    }

    // The page stops short of the right and bottom edges: the window's resize handles live there, and a native page
    // drawn over them could not be grabbed
    return {
      x: Math.round(rect.left * scale),
      y: Math.round(rect.top * scale),
      width: Math.round(Math.max(0, rect.width - gutterX) * scale),
      height: Math.round(Math.max(0, height - gutterY) * scale),
      visible,
      cover: cover && !visible,
    };
  }, [isModalOverlayOpen, resizing, zoomLevel, nativeClipping]);

  const showSnapshot = (blob: Blob) => {
    const next = URL.createObjectURL(blob);
    if (snapshotRef.current) URL.revokeObjectURL(snapshotRef.current);
    snapshotRef.current = next;
    setSnapshot(next);
  };
  const clearSnapshot = () => {
    // not while the page is hidden again
    if (lastSyncRef.current && !lastSyncRef.current.visible) return;
    if (snapshotRef.current) URL.revokeObjectURL(snapshotRef.current);
    snapshotRef.current = null;
    setSnapshot(null);
  };

  /**
   * The native page is told where to be one request at a time, in order. Two requests in flight together could land in
   * the wrong order (the engine serves them on different threads) and leave the page drawn over a menu that has already
   * opened, or cut around one that has already closed — with nothing left to correct it. While one is in flight only the
   * newest placement waits; one that fails is forgotten, so the next check sends it again.
   */
  const runPlacement = async (job: SyncJob) => {
    // Something is about to cover the page: take a picture of it first, so the card shows the page under the cover
    // instead of going black. On Windows the page is cut out whole first (it keeps rendering, so it can still be
    // photographed) and the cover is never drawn under the live page while the picture is taken.
    if (!job.visible && job.cover && shownRef.current) {
      if (nativeClipping) {
        await syncChildWebview({ ...job, visible: true, exclusions: [{ x: 0, y: 0, width: job.width, height: job.height }] }).catch(() => {});
      }
      const blob = await Promise.race([
        browserSnapshot(childLabel),
        new Promise<null>((resolve) => window.setTimeout(() => resolve(null), SNAPSHOT_WAIT_MS)),
      ]);
      if (blob && mountedRef.current) showSnapshot(blob);
    }
    await syncChildWebview({ label: job.label, url: job.url, x: job.x, y: job.y, width: job.width, height: job.height, visible: job.visible, exclusions: job.exclusions });
    shownRef.current = job.visible;
    if (!mountedRef.current) return;
    setWebviewError(null);
    // the live page is back on top: the picture is not needed (a moment later, so there is no flash)
    if (job.visible) window.setTimeout(clearSnapshot, 140);
  };

  const sendPlacement = (job: SyncJob) => {
    if (!mountedRef.current) return;
    if (inFlightRef.current) {
      pendingRef.current = job;
      return;
    }
    inFlightRef.current = true;
    runPlacementRef.current(job)
      .catch((err) => {
        // forget it, so the next check (at most a quarter of a second away) sends it again
        if (lastSyncRef.current === job) lastSyncRef.current = null;
        if (mountedRef.current) setWebviewError(String(err));
      })
      .finally(() => {
        inFlightRef.current = false;
        const next = pendingRef.current;
        pendingRef.current = null;
        if (next) sendPlacementRef.current(next);
      });
  };

  const syncBounds = (targetUrlOverride?: string, force = false) => {
    if (!native) return;
    const effectiveUrl = targetUrlOverride || urlRef.current;
    if (!effectiveUrl) return; // blank tab: nothing to show
    const placement = computePlacement();
    if (!placement) return;

    const prev = lastSyncRef.current;

    if (
      !force &&
      prev &&
      prev.x === placement.x &&
      prev.y === placement.y &&
      prev.width === placement.width &&
      prev.height === placement.height &&
      prev.visible === placement.visible &&
      JSON.stringify(prev.exclusions) === JSON.stringify(placement.exclusions) &&
      prev.url === effectiveUrl
    ) {
      return;
    }
    const job: SyncJob = { ...placement, url: effectiveUrl, label: childLabel };
    lastSyncRef.current = job;
    sendPlacement(job);
  };

  // The listeners below are registered once but must always call the freshest syncBounds (it closes over
  // zoom level / modal state), otherwise they would act on stale values.
  const syncBoundsRef = useRef(syncBounds);
  syncBoundsRef.current = syncBounds;
  const runPlacementRef = useRef(runPlacement);
  runPlacementRef.current = runPlacement;
  const sendPlacementRef = useRef(sendPlacement);
  sendPlacementRef.current = sendPlacement;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      // a placement still waiting must not bring back a browser that is being closed
      mountedRef.current = false;
      pendingRef.current = null;
    };
  }, []);

  const adoptUrl = useCallback(
    (next: string) => {
      urlRef.current = next;
      if (lastSyncRef.current) lastSyncRef.current.url = next;
      setUrl(next);
      if (!editingRef.current) setInputVal(next);
      updateNodeConfig(node.id, { url: next });
      useRecorderStore.getState().url(node.id, next);
    },
    [node.id, updateNodeConfig]
  );

  toggleSidebarRef.current = () => updateNodeConfig(node.id, { browserSidebar: !sidebarOpen });

  /** The page enters or leaves full screen: it fills the card of this browser while it lasts */
  const setFullscreenMode = (on: boolean) => {
    if (on === fullscreenRef.current) return;
    fullscreenRef.current = on;
    setPageFullscreen(on);
    // place the page again right away and once more as the page settles
    lastSyncRef.current = null;
    for (const ms of [0, 120, 400]) window.setTimeout(() => syncBoundsRef.current(undefined, true), ms);
  };
  const fullscreenModeRef = useRef(setFullscreenMode);
  fullscreenModeRef.current = setFullscreenMode;

  useEffect(() => {
    if (!native) return;
    let disposed = false;
    let off: (() => void) | null = null;
    onBrowserHotkey((p) => {
      if (p.label !== childLabel) return;
      if (p.key === "sidebar") toggleSidebarRef.current();
      else if (p.key === "fullscreen-on") fullscreenModeRef.current(true);
      else if (p.key === "fullscreen-off") fullscreenModeRef.current(false);
    }).then((un) => {
      if (disposed) un();
      else off = un;
    });
    return () => {
      disposed = true;
      off?.();
      fullscreenRef.current = false;
      if (snapshotRef.current) URL.revokeObjectURL(snapshotRef.current);
    };
  }, [native, childLabel]);

  // Address changes reported by the page (clicked links, redirects) and load progress
  useEffect(() => {
    let disposed = false;
    const unlisten: Array<() => void> = [];
    const track = (promise: Promise<() => void>) =>
      promise.then((fn) => {
        // the effect may have been cleaned up while the subscription was still being registered
        if (disposed) fn();
        else unlisten.push(fn);
      });

    track(onBrowserFocused((label) => {
      if (label !== childLabel || !containerRef.current) return;
      // Forward only the outside-click signal, without moving keyboard focus
      // away from the native page or replaying its actual click.
      containerRef.current.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      containerRef.current.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    }));

    track(
      onBrowserUrlChanged((payload) => {
        if (payload.label === childLabel && payload.url && payload.url !== urlRef.current && !isStaleAddress(payload.url)) {
          adoptUrl(payload.url);
        }
      })
    );
    track(
      onBrowserLoading((payload) => {
        if (payload.label !== childLabel) return;
        window.clearTimeout(loadingTimer.current);
        setLoading(payload.loading);
        if (payload.loading) {
          loadingTimer.current = window.setTimeout(() => setLoading(false), LOADING_TIMEOUT_MS);
        }
      })
    );

    return () => {
      disposed = true;
      window.clearTimeout(loadingTimer.current);
      unlisten.forEach((fn) => fn());
    };
  }, [childLabel, adoptUrl]);

  // A download started in this page: show the side bar, where its tray is
  const sidebarOpenRef = useRef(sidebarOpen);
  sidebarOpenRef.current = sidebarOpen;
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    onBrowserDownload((u) => {
      if (u.started && u.label === childLabel && !sidebarOpenRef.current) updateNodeConfig(node.id, { browserSidebar: true });
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [childLabel, node.id, updateNodeConfig]);

  // Reload the embedded browser whenever browser extensions are toggled or added in Settings
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    onBrowserExtensionsChanged(() => {
      lastSyncRef.current = null;
      window.setTimeout(() => syncBoundsRef.current(undefined, true), 50);
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, [childLabel]);

  // What the browser engine says about the page: real back/forward availability, title, zoom
  useEffect(() => {
    if (!native || !url) {
      setStatus(null);
      return;
    }
    let cancelled = false;
    let busy = false;
    const poll = async () => {
      if (busy) return;
      busy = true;
      const st = await browserStatus(childLabel);
      busy = false;
      if (cancelled || !st) return;
      setStatus(st);
      if (/^https?:\/\//i.test(st.url) && st.url !== urlRef.current && !isStaleAddress(st.url)) adoptUrl(st.url);

      const saved = node.config.browserZoom ?? 1;
      if (!zoomAppliedRef.current) {
        zoomAppliedRef.current = true;
        if (Math.abs(st.zoom - saved) > 0.005) controlChildWebview(childLabel, `zoom:${saved}`).catch(() => {});
      } else if (Math.abs(st.zoom - saved) > 0.005) {
        updateNodeConfig(node.id, { browserZoom: st.zoom });
      }
    };
    poll();
    const timer = window.setInterval(poll, POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
    // node.config.browserZoom is read through the closure on purpose: re-subscribing on every zoom step is wasteful
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [native, url, childLabel, adoptUrl]);

  // Mount and synchronize the native child webview with the card
  useEffect(() => {
    if (!native) return;

    // Every DOM mutation anywhere in the app lands here: coalesce them to one sync per frame
    let scheduled = 0;
    const updateBounds = () => {
      if (scheduled) return;
      scheduled = window.requestAnimationFrame(() => {
        scheduled = 0;
        syncBoundsRef.current();
        // Follow short popup/notification entrance animations so their native
        // cutout moves with them. Infinite spinners do not keep this loop alive.
        if (nativeClipping && hasAnimatingBrowserOverlay(rootRef.current)) updateBounds();
      });
    };
    const forceUpdateBounds = () => syncBoundsRef.current(undefined, true);

    forceUpdateBounds();
    const rafId = window.requestAnimationFrame(forceUpdateBounds);
    const timerId = window.setTimeout(forceUpdateBounds, 80);

    const ro = new ResizeObserver(forceUpdateBounds);
    if (containerRef.current) ro.observe(containerRef.current);
    const mo = new MutationObserver(updateBounds);
    // Popovers are portaled as direct children of body, outside #root. Watching body's direct
    // children only (not its whole subtree) still catches their arrival and removal, without the
    // terminal's own DOM churn (inside #root) waking this observer on every frame.
    mo.observe(document.body, { childList: true });
    if (rootRef.current) mo.observe(rootRef.current, { childList: true, subtree: true });
    // Notifications, the top bar's menus and other layers that open inside the app (not as portals) arrive here. Only
    // a change that brings or removes such a layer counts — never the terminal's own output — so the page is cut
    // around it on its first frame instead of being drawn over it until the next check.
    const appRoot = document.getElementById("root");
    const layerMo = new MutationObserver((records) => {
      if (records.some(touchesOverlayLayer)) updateBounds();
    });
    if (appRoot) {
      layerMo.observe(appRoot, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden", "open", "data-state", "aria-hidden"] });
    }
    window.addEventListener("resize", forceUpdateBounds);
    window.addEventListener("maquina:overlay-layout", forceUpdateBounds);
    // Coming back to the window (after another app, the lock screen or a minimize) and moving to a screen with another
    // scale: the native page is placed again from scratch, so it cannot be left where the system put it meanwhile
    const onVisibility = () => {
      if (document.visibilityState === "visible") forceUpdateBounds();
    };
    window.addEventListener("focus", forceUpdateBounds);
    document.addEventListener("visibilitychange", onVisibility);
    let scaleQuery: MediaQueryList | null = null;
    const onScaleChange = () => {
      forceUpdateBounds();
      watchScale();
    };
    const watchScale = () => {
      scaleQuery?.removeEventListener("change", onScaleChange);
      scaleQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      scaleQuery.addEventListener("change", onScaleChange);
    };
    watchScale();
    // the dock grows and shrinks under the pointer without touching the DOM tree
    const poll = window.setInterval(updateBounds, IS_LINUX ? 1000 : 250);

    return () => {
      window.cancelAnimationFrame(rafId);
      if (scheduled) window.cancelAnimationFrame(scheduled);
      window.clearTimeout(timerId);
      window.clearInterval(poll);
      ro.disconnect();
      mo.disconnect();
      layerMo.disconnect();
      window.removeEventListener("resize", forceUpdateBounds);
      window.removeEventListener("maquina:overlay-layout", forceUpdateBounds);
      window.removeEventListener("focus", forceUpdateBounds);
      document.removeEventListener("visibilitychange", onVisibility);
      scaleQuery?.removeEventListener("change", onScaleChange);
    };
  }, [
    native,
    childLabel,
    url,
    isModalOverlayOpen,
    settingsModalOpen,
    resizing,
    pageFullscreen,
    zoomLevel,
    layoutSignature,
    node.maximized,
    viewport.x,
    viewport.y,
    viewport.zoom,
  ]);

  const isAliveRef = useRef(isAlive);
  isAliveRef.current = isAlive;
  // Clean up the native child webview only when the BrowserWidget is actually removed or the workspace changes
  useEffect(() => {
    return () => {
      window.setTimeout(() => {
        if (isAliveRef.current) {
          if (!isAliveRef.current(node.id)) closeChildWebview(childLabel);
          return;
        }
        const state = useWorkspaceStore.getState();
        const activeWs = state.workspaces.find((w) => w.id === state.activeWorkspaceId) || state.workspaces[0];
        if (!activeWs?.nodes.some((n) => n.id === node.id)) closeChildWebview(childLabel);
      }, 60);
    };
  }, [childLabel, node.id]);

  const refreshStatusSoon = () => {
    if (!native) return;
    window.setTimeout(() => browserStatus(childLabel).then((st) => st && setStatus(st)), 150);
  };

  const control = (action: BrowserAction) => {
    navGuardRef.current = null; // back/forward/reload may legitimately return to the previous address
    controlChildWebview(childLabel, action)
      .then(refreshStatusSoon)
      .catch((err) => setWebviewError(String(err)));
  };

  const navigateTo = (rawTarget: string) => {
    const targetUrl = resolveOmniboxInput(rawTarget, engineId);
    if (!targetUrl) return;
    if (native && urlRef.current && sameAddress(targetUrl, urlRef.current)) {
      // pressing Enter on the address you are already on reloads it
      setInputVal(urlRef.current);
      control("reload");
      return;
    }
    setLoading(true);
    window.clearTimeout(loadingTimer.current);
    loadingTimer.current = window.setTimeout(() => setLoading(false), LOADING_TIMEOUT_MS);
    navGuardRef.current = urlRef.current && urlRef.current !== targetUrl ? { from: urlRef.current, until: Date.now() + 4000 } : null;
    adoptUrl(targetUrl);
    setInputVal(targetUrl);
    if (native) {
      syncBounds(targetUrl, true);
      navigateChildWebview(childLabel, targetUrl).catch((err) => setWebviewError(String(err)));
    }
  };

  // remembered for every browser, now and next time
  const changeEngine = (next: string) => useBrowserLibrary.getState().setEngine(next as SearchEngineId);

  const engine = engineById(engineId);

  // ---- find in page
  const runFind = (query: string, back = false) => {
    controlChildWebview(childLabel, `find:${JSON.stringify({ q: query, back })}`).catch(() => {});
  };
  const closeFind = () => {
    setFindOpen(false);
    setFindQuery("");
    runFind("");
  };
  useEffect(() => {
    if (findOpen) findRef.current?.focus();
  }, [findOpen]);

  // A new browser offers its address bar, but only when it is the window just opened and nothing else has the
  // focus. preventScroll matters: focusing a field outside the visible board made the canvas viewport scroll.
  useEffect(() => {
    if (restored) return;
    if (!autoFocus && useWorkspaceStore.getState().activeNodeId !== node.id) return;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    inputRef.current?.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- keyboard (when focus is on the card's own controls; inside the page the engine handles its own keys)
  const onKeyDown = (e: React.KeyboardEvent) => {
    const mod = e.ctrlKey || e.metaKey;
    if ((mod && e.key.toLowerCase() === "l") || e.key === "F6" || (e.altKey && e.key.toLowerCase() === "d")) {
      e.preventDefault();
      inputRef.current?.focus();
      inputRef.current?.select();
    } else if (e.key === "F5" || (mod && e.key.toLowerCase() === "r")) {
      e.preventDefault();
      if (url) control("reload");
    } else if (e.altKey && e.key === "ArrowLeft") {
      e.preventDefault();
      if (status?.can_back) control("back");
    } else if (e.altKey && e.key === "ArrowRight") {
      e.preventDefault();
      if (status?.can_forward) control("forward");
    } else if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "s") {
      // Ctrl+S: show or hide the side bar (inside the page the same key arrives as the "browser-hotkey" event)
      e.preventDefault();
      e.stopPropagation();
      toggleSidebar();
    } else if (mod && !e.altKey && ["+", "=", "-", "0"].includes(e.key) && url) {
      // Ctrl + / Ctrl − / Ctrl 0 zoom the page, as in any browser (inside the page the engine does the same itself)
      e.preventDefault();
      control(e.key === "-" ? "zoom_out" : e.key === "0" ? "zoom_reset" : "zoom_in");
    } else if (mod && e.key.toLowerCase() === "d" && url) {
      e.preventDefault();
      useBrowserLibrary.getState().toggle("favorites", url, pageTitle);
    } else if (mod && e.key.toLowerCase() === "f" && url) {
      e.preventDefault();
      setFindOpen(true);
      findRef.current?.select();
    }
  };

  const zoomPercent = Math.round((status?.zoom ?? node.config.browserZoom ?? 1) * 100);
  const screenMode: ScreenMode = node.config.viewportMode && SCREENS[node.config.viewportMode] ? node.config.viewportMode : "desktop";
  const screen = SCREENS[screenMode];
  const ScreenIcon = screen.icon;
  const nextScreen = SCREEN_ORDER[(SCREEN_ORDER.indexOf(screenMode) + 1) % SCREEN_ORDER.length];
  const setScreen = (mode: ScreenMode) => updateNodeConfig(node.id, { viewportMode: mode });
  // the page takes its new size once the box has been laid out
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => syncBoundsRef.current(undefined, true));
    return () => window.cancelAnimationFrame(frame);
  }, [screenMode]);
  const canBack = native ? Boolean(status?.can_back) : false;
  const canForward = native ? Boolean(status?.can_forward) : false;
  const pageTitle = status?.title?.trim() || "";

  const menuItem = (
    icon: React.ReactNode,
    label: string,
    onClick: () => void,
    opts: { disabled?: boolean; hint?: string } = {}
  ) => (
    <button
      type="button"
      disabled={opts.disabled}
      onClick={() => {
        setMenuAnchor(null);
        onClick();
      }}
      className="w-full h-7 px-2 rounded-md flex items-center gap-2 text-left text-xs text-neutral-200 hover:bg-neutral-900 hover:text-white cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
    >
      <span className="text-neutral-500 shrink-0">{icon}</span>
      <span className="flex-1">{label}</span>
      {opts.hint && <span className="kbd">{opts.hint}</span>}
    </button>
  );

  const sidebar = (
    <BrowserSidebar
      url={url}
      title={pageTitle}
      onOpen={navigateTo}
      onOpenElsewhere={onOpenElsewhere}
    />
  );

  return (
    <div
      ref={rootRef}
      onKeyDown={onKeyDown}
      className="flex h-full w-full bg-black text-white text-xs select-none"
    >
      {sidebarMounted && <div ref={sidebarSlotRef} className="flex h-full shrink-0">{sidebar}</div>}
      <div className="flex min-w-0 flex-1 flex-col">
      {/* a narrow browser gives the room to the address: zoom and screen are also in «Más opciones», favourites in the side
          bar and Ctrl+D, and the search engine comes back with the side bar closed or a wider window */}
      <div className="@container shrink-0">
      <Toolbar className="gap-1">
        <div className="flex items-center gap-0.5 shrink-0">
          <ToolButton
            onClick={() => updateNodeConfig(node.id, { browserSidebar: !sidebarOpen })}
            active={sidebarOpen}
            icon={sidebarOpen ? <PanelLeftClose className="w-3.5 h-3.5" /> : <PanelLeft className="w-3.5 h-3.5" />}
            title={sidebarOpen ? "Ocultar la barra lateral (Ctrl+S)" : "Mostrar la barra lateral: favoritas, fijadas, carpetas y descargas (Ctrl+S)"}
          />
          <ToolButton
            onClick={() => control("back")}
            disabled={!canBack}
            icon={<ArrowLeft className="w-3.5 h-3.5" />}
            title="Atrás (Alt+←)"
          />
          <ToolButton
            onClick={() => control("forward")}
            disabled={!canForward}
            icon={<ArrowRight className="w-3.5 h-3.5" />}
            title="Adelante (Alt+→)"
          />
          {loading ? (
            <ToolButton
              onClick={() => {
                control("stop");
                setLoading(false);
              }}
              icon={<X className="w-3.5 h-3.5" />}
              title="Detener la carga (Esc)"
            />
          ) : (
            <ToolButton
              onClick={() => control("reload")}
              disabled={!url}
              icon={<RotateCw className="w-3.5 h-3.5" />}
              title="Recargar (F5)"
            />
          )}
          <ToolButton
            onClick={() => navigateTo(engine.homeUrl)}
            icon={<Home className="w-3.5 h-3.5" />}
            title={`Ir a ${engine.label}`}
          />
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            navigateTo(inputVal);
            inputRef.current?.blur();
          }}
          className="flex-1 flex items-center min-w-0 h-6 rounded border border-neutral-800 focus-within:border-neutral-600 bg-black"
        >
          <span
            className="ml-2 shrink-0 flex items-center"
            title={
              address.kind === "secure"
                ? "Conexión segura (HTTPS)"
                : address.kind === "insecure"
                ? "Conexión no segura: la página usa HTTP"
                : address.kind === "local"
                ? "Servidor local"
                : "Buscar o escribir una dirección"
            }
          >
            {address.kind === "secure" ? (
              <Lock className="w-3 h-3 text-neutral-500" />
            ) : address.kind === "insecure" ? (
              <TriangleAlert className="w-3 h-3 text-amber-400" />
            ) : address.kind === "local" ? (
              <Globe className="w-3 h-3 text-neutral-500" />
            ) : (
              <Search className="w-3 h-3 text-neutral-600" />
            )}
          </span>
          <input
            ref={inputRef}
            type="text"
            value={inputVal}
            onChange={(e) => setInputVal(e.target.value)}
            onFocus={(e) => {
              setEditing(true);
              e.currentTarget.select();
            }}
            onBlur={() => {
              setEditing(false);
              setInputVal(urlRef.current);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation();
                setInputVal(urlRef.current);
                e.currentTarget.blur();
              }
            }}
            onMouseDown={(e) => e.stopPropagation()}
            spellCheck={false}
            autoComplete="off"
            aria-label="Dirección o búsqueda"
            placeholder={`Buscar en ${engine.label} o escribir una dirección`}
            className="flex-1 min-w-0 h-full bg-transparent px-2 text-[11px] text-white focus:outline-none placeholder:text-neutral-600 select-text"
          />
          <Select
            value={engineId}
            onChange={(e) => changeEngine(e.target.value)}
            className="h-full border-l border-neutral-800 px-1.5 text-[11px] text-neutral-500 hover:text-white @max-[440px]:hidden"
            title="Buscador"
            aria-label="Buscador"
          >
            {SEARCH_ENGINES.map((eng) => (
              <option key={eng.id} value={eng.id}>
                {eng.label}
              </option>
            ))}
          </Select>
        </form>

        <div className="flex items-center gap-0.5 shrink-0">
          {url && (
            <div className="hidden items-center @min-[570px]:flex" role="group" aria-label="Zoom de la página">
              <ToolButton onClick={() => control("zoom_out")} icon={<ZoomOut className="w-3.5 h-3.5" />} title="Alejar (Ctrl −)" />
              <ToolButton onClick={() => control("zoom_reset")} className="tabular-nums min-w-9" title="Restablecer el zoom (Ctrl 0)">
                {zoomPercent}%
              </ToolButton>
              <ToolButton onClick={() => control("zoom_in")} icon={<ZoomIn className="w-3.5 h-3.5" />} title="Acercar (Ctrl +)" />
            </div>
          )}
          <ToolButton
            className="@max-[440px]:hidden"
            onClick={() => setScreen(nextScreen)}
            active={screenMode !== "desktop"}
            icon={<ScreenIcon className="w-3.5 h-3.5" />}
            title={`Pantalla: ${screen.label}${screen.width ? ` (${screen.width} px)` : ""} · clic para ${SCREENS[nextScreen].label.toLowerCase()}`}
            aria-label={`Pantalla: ${screen.label}`}
          />
          <ToolButton
            className="@max-[400px]:hidden"
            onClick={() => useBrowserLibrary.getState().toggle("favorites", url, pageTitle)}
            disabled={!url}
            active={isFavorite}
            icon={<Star className={`w-3.5 h-3.5 ${isFavorite ? "fill-amber-300 text-amber-300" : ""}`} />}
            title={isFavorite ? "Quitar de favoritas (Ctrl+D)" : "Añadir a favoritas (Ctrl+D)"}
          />
          <ToolButton
            ref={menuButtonRef}
            active={Boolean(menuAnchor)}
            onClick={() =>
              setMenuAnchor(menuAnchor ? null : menuButtonRef.current?.getBoundingClientRect() ?? null)
            }
            icon={<MoreHorizontal className="w-3.5 h-3.5" />}
            title="Más opciones"
          />
        </div>
      </Toolbar>
      </div>

      <div className={loading ? "load-line" : "h-[2px]"} aria-hidden="true" />

      {servers.length > 0 && (
        <div className="flex h-7 shrink-0 items-center gap-1.5 overflow-x-auto border-b border-neutral-900 px-2" role="toolbar" aria-label="Servidores locales">
          <span className="flex shrink-0 items-center gap-1 text-[10px] uppercase tracking-wide text-neutral-600">
            <Server className="h-3 w-3" /> Local
          </span>
          {servers.map((s) => (
            <button
              key={s.port}
              type="button"
              onClick={() => navigateTo(serverUrl(s))}
              onMouseDown={(e) => e.stopPropagation()}
              title={`${serverUrl(s)} · ${s.name}${s.title ? ` · «${s.title}»` : ""}${s.server ? ` · ${s.server}` : ""}`}
              aria-label={`Abrir localhost:${s.port}`}
              aria-pressed={isOpen(s)}
              className={`flex h-5 shrink-0 items-center gap-1.5 rounded-md border px-2 text-[11px] cursor-pointer ${
                isOpen(s) ? "border-neutral-500 bg-neutral-800 text-white" : "border-neutral-800 text-neutral-300 hover:border-neutral-600 hover:bg-neutral-900 hover:text-white"
              }`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${s.status >= 200 && s.status < 400 ? "bg-emerald-400" : "bg-amber-400"}`} />
              <span className="font-mono">:{s.port}</span>
              <span className="max-w-[140px] truncate text-neutral-500">{serverLabel(s)}</span>
            </button>
          ))}
        </div>
      )}

      {findOpen && (
        <div className="flex items-center gap-1.5 px-2 h-8 shrink-0 border-b border-neutral-800 bg-neutral-950">
          <Search className="w-3 h-3 text-neutral-600 shrink-0" />
          <input
            ref={findRef}
            value={findQuery}
            onChange={(e) => {
              setFindQuery(e.target.value);
              runFind(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                runFind(findQuery, e.shiftKey);
              } else if (e.key === "Escape") {
                e.stopPropagation();
                closeFind();
              }
            }}
            placeholder="Buscar en la página · Enter siguiente · Mayús+Enter anterior"
            aria-label="Buscar en la página"
            className="flex-1 min-w-0 h-6 bg-transparent text-xs text-white focus:outline-none placeholder:text-neutral-600 select-text"
          />
          <ToolButton
            onClick={() => runFind(findQuery, true)}
            icon={<ChevronUp className="w-3.5 h-3.5" />}
            title="Anterior"
          />
          <ToolButton onClick={() => runFind(findQuery)} icon={<ChevronDown className="w-3.5 h-3.5" />} title="Siguiente" />
          <ToolButton onClick={closeFind} icon={<X className="w-3.5 h-3.5" />} title="Cerrar (Esc)" />
        </div>
      )}

      {url && !findOpen && (
        <div
          className="px-3 h-6 shrink-0 flex items-center gap-2 border-b border-neutral-900 text-[11px] text-neutral-500 truncate"
          title={url}
        >
          <span className="truncate">{pageTitle || address.host || url}</span>
        </div>
      )}

      {/* The page's area; with a tablet or phone screen the page is a device-sized box in its middle */}
      <div className={`flex-1 min-h-0 w-full flex items-center justify-center overflow-hidden ${screen.width ? "bg-neutral-950" : ""}`}>
      {/* The native webview mounts over exactly this rectangle */}
      <div
        ref={containerRef}
        style={{
          opacity: effectiveAlpha,
          ...(screen.width ? { width: `min(100%, ${screen.width}px)`, height: `min(100%, ${screen.height}px)`, flex: "none", outline: "1px solid #262626" } : {}),
        }}
        className="flex-1 w-full h-full bg-black relative overflow-hidden flex items-center justify-center"
        onMouseDown={(e) => e.stopPropagation()}
      >
        {!url ? (
          <div className="flex w-full max-w-sm flex-col items-center gap-4 px-4">
            <EmptyHint icon={<Globe className="w-6 h-6" strokeWidth={1.3} />} title="Nueva pestaña">
              {servers.length ? "Elige uno de tus servidores locales o escribe una dirección." : "Escribe una dirección o una búsqueda en la barra de arriba."}
            </EmptyHint>
            {servers.length > 0 && (
              <div className="w-full space-y-1">
                {servers.map((s) => (
                  <button
                    key={s.port}
                    type="button"
                    onClick={() => navigateTo(serverUrl(s))}
                    className="flex w-full items-center gap-2.5 rounded-lg border border-neutral-800 px-3 py-2 text-left hover:border-neutral-600 hover:bg-neutral-950 cursor-pointer"
                  >
                    <span className={`h-2 w-2 shrink-0 rounded-full ${s.status >= 200 && s.status < 400 ? "bg-emerald-400" : "bg-amber-400"}`} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-xs text-white">{s.title || `localhost:${s.port}`}</span>
                      <span className="block truncate text-[10px] text-neutral-500">{`localhost:${s.port} · ${s.name}${s.server ? ` · ${s.server}` : ""}`}</span>
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : native ? (
          <div className="flex flex-col items-center gap-2 text-center px-6 select-none pointer-events-auto">
            <Globe className="w-5 h-5 text-neutral-700" strokeWidth={1.4} />
            <span className="text-[11px] text-neutral-500 font-mono truncate max-w-md">{url}</span>
            {webviewError && (
              <div className="mt-2 flex flex-col items-center gap-2">
                <span className="text-[11px] text-red-400 max-w-md">{webviewError}</span>
                <ToolButton onClick={() => syncBounds(url, true)} className="border border-neutral-800">
                  Reintentar
                </ToolButton>
              </div>
            )}
          </div>
        ) : (
          <iframe src={url} title={node.title} className="w-full h-full border-0 bg-black" />
        )}
        {/* what the page showed when something covered it: the live page cannot be drawn under other windows */}
        {snapshot && <img src={snapshot} alt="" draggable={false} className="pointer-events-none absolute inset-0 h-full w-full select-none object-fill" />}
      </div>
      </div>

      {menuAnchor && (
        <AnchoredPopover
          anchor={menuAnchor}
          label="Opciones del navegador"
          width={248}
          ignoreEl={menuButtonRef.current}
          onClose={() => setMenuAnchor(null)}
        >
          <div className="-m-1.5 space-y-0.5">
            <div className="flex items-center justify-between h-7 px-2 text-xs text-neutral-300">
              <span>Zoom</span>
              <div className="flex items-center gap-0.5">
                <ToolButton
                  onClick={() => control("zoom_out")}
                  disabled={!url}
                  icon={<ZoomOut className="w-3.5 h-3.5" />}
                  title="Alejar"
                />
                <ToolButton
                  onClick={() => control("zoom_reset")}
                  disabled={!url}
                  className="tabular-nums min-w-10"
                  title="Restablecer"
                >
                  {zoomPercent}%
                </ToolButton>
                <ToolButton
                  onClick={() => control("zoom_in")}
                  disabled={!url}
                  icon={<ZoomIn className="w-3.5 h-3.5" />}
                  title="Acercar"
                />
              </div>
            </div>
            <div className="flex items-center justify-between h-7 px-2 text-xs text-neutral-300">
              <span>Pantalla</span>
              <div className="flex items-center gap-0.5" role="group" aria-label="Pantalla">
                {SCREEN_ORDER.map((mode) => {
                  const Icon = SCREENS[mode].icon;
                  return (
                    <ToolButton
                      key={mode}
                      onClick={() => setScreen(mode)}
                      active={screenMode === mode}
                      icon={<Icon className="w-3.5 h-3.5" />}
                      title={`${SCREENS[mode].label}${SCREENS[mode].width ? ` (${SCREENS[mode].width} × ${SCREENS[mode].height})` : ""}`}
                      aria-label={SCREENS[mode].label}
                    />
                  );
                })}
              </div>
            </div>
            <div className="h-px bg-neutral-800 my-1" />
            {menuItem(<Search className="w-3.5 h-3.5" />, "Buscar en la página", () => setFindOpen(true), {
              disabled: !url,
              hint: "Ctrl F",
            })}
            {menuItem(<Printer className="w-3.5 h-3.5" />, "Imprimir…", () => control("print"), { disabled: !url })}
            {menuItem(<Code2 className="w-3.5 h-3.5" />, "Herramientas de desarrollo", () => control("devtools"), {
              disabled: !url,
              hint: "F12",
            })}
            <div className="h-px bg-neutral-800 my-1" />
            {menuItem(
              <AppWindow className="w-3.5 h-3.5" />,
              "Abrir en una ventana aparte",
              () => {
                openNativeBrowserWindow(`win-${node.id}`, node.title, urlRef.current).catch((err) =>
                  setWebviewError(String(err))
                );
              },
              { disabled: !url }
            )}
            {menuItem(
              <ExternalLink className="w-3.5 h-3.5" />,
              "Abrir en el navegador del sistema",
              () => {
                openExternalUrl(urlRef.current).catch((err) => setWebviewError(String(err)));
              },
              { disabled: !url }
            )}
          </div>
        </AnchoredPopover>
      )}
      </div>

    </div>
  );
};
