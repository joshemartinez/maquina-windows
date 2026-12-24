import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AppWindow,
  Cast,
  Camera,
  PictureInPicture2,
  Check,
  ExternalLink,
  Play,
  RefreshCw,
  RotateCw,
  Settings,
  Smartphone,
  Square,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { WorkspaceNode } from "../../types/workspace";
import {
  openExternalUrl,
  UxPlayConfig,
  uxplayOpenControlPanel,
  uxplayStart,
  uxplayStatus,
  UxPlayStatus,
  uxplayStop,
  uxplaySyncWindow,
} from "../../lib/tauriBridge";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { useSettingsStore } from "../../store/useSettingsStore";
import { IS_WINDOWS } from "../../lib/platform";
import { useResizeHold } from "../../lib/resizeHold";
import { iosCapture, hiddenMirror } from "../../lib/screenMirrorApi";
import { mirrorPlacement } from "../../lib/mirrorPlacement";
import { captureMirrorNote } from "./captureMirrorNote";
import { useMirrorFit } from "./useMirrorFit";
import { t } from "../../lib/i18n";
import {
  ActionButton,
  Button,
  Divider,
  EmptyHint,
  Field,
  MiniSelect,
  StatusDot,
  TextInput,
  Toolbar,
  ToolButton,
} from "../ui/kit";

// On Windows the bundled uxplay-windows build is offered; Linux desktops ship uxplay in their own
// package manager (pacman -S uxplay on Omarchy/Arch), so the link points there instead.
const UXPLAY_RELEASE_URL = IS_WINDOWS
  ? "https://github.com/leapbtw/uxplay-windows/releases/tag/2.0.0.1736"
  : "https://archlinux.org/packages/extra/x86_64/uxplay/";
const SYNC_INTERVAL_MS = 400;

type AirPlayRotation = "" | "R" | "L" | "I";
type AirPlayRenderer = "auto" | "d3d11" | "d3d12";

const ROTATION_STEPS: { value: AirPlayRotation; label: string }[] = [
  { value: "", label: "0°" },
  { value: "R", label: "90° Der" },
  { value: "L", label: "90° Izq" },
  { value: "I", label: "180°" },
];

interface Props {
  node: WorkspaceNode;
}

export const AirPlayWidget: React.FC<Props> = ({ node }) => {
  const updateNodeConfig = useWorkspaceStore((s) => s.updateNodeConfig);
  const commandPaletteOpen = useWorkspaceStore((s) => s.commandPaletteOpen);
  const settingsModalOpen = useSettingsStore((s) => s.settingsModalOpen);
  const zoomLevel = useSettingsStore((s) => s.zoomLevel);
  const resizing = useResizeHold((s) => s.resizing);

  const viewport = useWorkspaceStore(
    (s) => (s.workspaces.find((w) => w.id === s.activeWorkspaceId) || s.workspaces[0]).viewport
  );
  const layoutSignature = useWorkspaceStore((s) => {
    const ws = s.workspaces.find((w) => w.id === s.activeWorkspaceId) || s.workspaces[0];
    return ws.nodes
      .map((n) => `${n.id}:${n.x},${n.y},${n.width},${n.height},${n.zIndex},${n.maximized ? 1 : 0},${n.minimized ? 1 : 0}`)
      .join("|");
  });

  const cfg = node.config;

  const [serverName, setServerName] = useState<string>(cfg.airplayServerName || "Maquina");
  const [resolution, setResolution] = useState<string>(cfg.airplayResolution || "1920x1080");
  const [fps, setFps] = useState<number>(cfg.airplayFps || 60);
  const [renderer, setRenderer] = useState<AirPlayRenderer>(cfg.airplayRenderer || "d3d11");
  const [bleEnabled, setBleEnabled] = useState<boolean>(cfg.airplayBle !== false);
  const [audioEnabled, setAudioEnabled] = useState<boolean>(cfg.airplayAudio !== false);
  const [rotation, setRotation] = useState<AirPlayRotation>(cfg.airplayRotation || "");

  const [status, setStatus] = useState<UxPlayStatus | null>(null);
  const [busy, setBusy] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState<boolean>(false);
  const floating = cfg.iosMirrorFloating === true;
  const [wasStreaming, setWasStreaming] = useState(false);
  const [capturing, setCapturing] = useState(false);

  const containerRef = useRef<HTMLDivElement>(null);

  const isModalOverlayOpen = commandPaletteOpen;

  const buildConfigPayload = useCallback(
    (overrides?: Partial<UxPlayConfig>): UxPlayConfig => ({
      server_name: (overrides?.server_name ?? serverName).trim() || "Maquina",
      resolution: overrides?.resolution ?? resolution,
      fps: overrides?.fps ?? fps,
      renderer: overrides?.renderer ?? renderer,
      ble_enabled: overrides?.ble_enabled ?? bleEnabled,
      audio_enabled: overrides?.audio_enabled ?? audioEnabled,
      rotation: overrides?.rotation ?? rotation,
      no_close: false,
      pin: cfg.airplayPin,
    }),
    [serverName, resolution, fps, renderer, bleEnabled, audioEnabled, rotation, cfg.airplayPin]
  );

  const syncNativeViewport = useCallback(async () => {
    const placement = mirrorPlacement(containerRef.current, zoomLevel || 1, !!node.minimized || resizing, floating);
    try {
      const result = await uxplaySyncWindow(node.id, placement);
      setStatus((prev) => prev ? { ...prev, ...result } : prev);
      if (result.streaming) setWasStreaming(true);
    } catch (error) {
      setErrorMsg(String(error));
    }
  }, [floating, node.id, node.minimized, resizing, zoomLevel]);

  const floatingRef = useRef(floating);
  floatingRef.current = floating;

  const refreshStatus = useCallback(async () => {
    try {
      const st = await uxplayStatus();
      setStatus(st);
    } catch (err) {
      setErrorMsg(String(err));
    }
  }, []);

  // Initial status fetch and cleanup on unmount
  useEffect(() => {
    refreshStatus();
    return () => {
      uxplaySyncWindow(node.id, hiddenMirror(floatingRef.current)).catch(() => {});
    };
  }, [node.id, refreshStatus]);

  // Poll status & sync window every 400ms while server is running
  useEffect(() => {
    if (!status?.server_running) return;
    syncNativeViewport();
    const onOverlayLayout = () => syncNativeViewport();
    window.addEventListener("maquina:overlay-layout", onOverlayLayout);
    const timer = window.setInterval(() => {
      syncNativeViewport();
      refreshStatus();
    }, SYNC_INTERVAL_MS);
    return () => {
      window.removeEventListener("maquina:overlay-layout", onOverlayLayout);
      window.clearInterval(timer);
    };
  }, [status?.server_running, syncNativeViewport, refreshStatus]);

  // Re-sync immediately when canvas viewport, layout, or modal state changes
  useEffect(() => {
    if (!status?.server_running) return;
    syncNativeViewport();
  }, [
    viewport.x,
    viewport.y,
    viewport.zoom,
    layoutSignature,
    isModalOverlayOpen,
    settingsModalOpen,
    resizing,
    settingsOpen,
    status?.server_running,
    syncNativeViewport,
  ]);

  const handleStartServer = async (customCfg?: UxPlayConfig) => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const payload = customCfg || buildConfigPayload();
      const st = await uxplayStart(payload, node.id);
      setStatus(st);
      setTimeout(() => {
        syncNativeViewport();
      }, 150);
    } catch (err) {
      setErrorMsg(String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleStopServer = async () => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const st = await uxplayStop(node.id);
      setWasStreaming(false);
      setStatus(st);
    } catch (err) {
      setErrorMsg(String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCycleRotation = async () => {
    const idx = ROTATION_STEPS.findIndex((r) => r.value === rotation);
    const next = ROTATION_STEPS[(idx + 1) % ROTATION_STEPS.length].value;
    setRotation(next);
    updateNodeConfig(node.id, { airplayRotation: next });
    if (status?.server_running) {
      await handleStartServer(buildConfigPayload({ rotation: next }));
    }
  };

  const handleToggleAudio = async () => {
    const nextAudio = !audioEnabled;
    setAudioEnabled(nextAudio);
    updateNodeConfig(node.id, { airplayAudio: nextAudio });
    if (status?.server_running) {
      await handleStartServer(buildConfigPayload({ audio_enabled: nextAudio }));
    }
  };

  const handleApplyAndRestart = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = serverName.trim() || "Maquina";
    setServerName(cleanName);
    updateNodeConfig(node.id, {
      airplayServerName: cleanName,
      airplayResolution: resolution,
      airplayFps: fps,
      airplayRenderer: renderer,
      airplayBle: bleEnabled,
      airplayAudio: audioEnabled,
      airplayRotation: rotation,
    });
    setSettingsOpen(false);
    await handleStartServer(
      buildConfigPayload({
        server_name: cleanName,
        resolution,
        fps,
        renderer,
        ble_enabled: bleEnabled,
        audio_enabled: audioEnabled,
        rotation,
      })
    );
  };

  const otherOwner = !!status?.owner && status.owner !== node.id;
  const streaming = !!status?.streaming && !otherOwner;
  const statusMeta = useMemo(() => {
    if (!status) return { tone: "idle" as const, label: "Comprobando…" };
    if (!status.installed) return { tone: "bad" as const, label: "No instalado" };
    if (otherOwner && status.server_running) return { tone: "warn" as const, label: t("Activo en otro panel") };
    if (streaming) return { tone: "ok" as const, label: "Transmitiendo" };
    if (status.server_running) return { tone: "warn" as const, label: wasStreaming ? t("Esperando reconexión") : "Esperando" };
    return { tone: "idle" as const, label: "Detenido" };
  }, [otherOwner, status, streaming, wasStreaming]);

  useMirrorFit(node, containerRef, streaming && !floating, zoomLevel || 1);

  const rotationLabel = ROTATION_STEPS.find((r) => r.value === rotation)?.label || "0°";
  const name = serverName.trim() || "Maquina";
  const missing = status !== null && !status.installed;

  return (
    <div
      className="flex flex-col h-full w-full bg-black text-white text-xs select-none overflow-hidden"
      onMouseDown={(e) => e.stopPropagation()}
    >
      <Toolbar className="flex-wrap !h-auto min-h-10 py-1.5">
        <div className="flex items-center gap-2 min-w-0 pl-1">
          <StatusDot tone={statusMeta.tone} />
          <span className="text-[11px] text-neutral-300 truncate">{statusMeta.label}</span>
          <Divider />
          {status?.server_running ? (
            <ToolButton onClick={handleStopServer} disabled={busy || otherOwner} icon={<Square className="w-3 h-3" />} title="Detener el receptor">
              Detener
            </ToolButton>
          ) : (
            <ToolButton onClick={() => handleStartServer()} disabled={busy || missing} icon={<Play className="w-3 h-3" />} title="Iniciar el receptor">
              Iniciar
            </ToolButton>
          )}
        </div>

        <div className="flex items-center gap-0.5 shrink-0">
          <ToolButton title={t("Capturar en Notas")} aria-label={t("Capturar en Notas")} icon={<Camera size={14} />}
            disabled={!streaming || capturing} onClick={async () => {
              setCapturing(true);
              setErrorMsg(null);
              try { await captureMirrorNote(() => iosCapture(node.id), t("Captura de iPhone o iPad")); }
              catch (error) { setErrorMsg(floating ? String(error) : `${String(error)} ${t("Prueba la captura desde la ventana flotante.")}`); }
              finally { setCapturing(false); }
            }} />
          <ToolButton title={t(floating ? "Volver al widget" : "Ventana flotante")}
            aria-label={t(floating ? "Volver al widget" : "Ventana flotante")} active={floating}
            icon={<PictureInPicture2 size={14} />}
            onClick={() => updateNodeConfig(node.id, { iosMirrorFloating: !floating })} />
          <ToolButton onClick={handleCycleRotation} disabled={busy} icon={<RotateCw className="w-3.5 h-3.5" />} title="Girar la imagen" mono>
            {rotationLabel}
          </ToolButton>
          <ToolButton
            onClick={handleToggleAudio}
            disabled={busy}
            icon={audioEnabled ? <Volume2 className="w-3.5 h-3.5" /> : <VolumeX className="w-3.5 h-3.5" />}
            title={audioEnabled ? "Silenciar audio" : "Activar audio"}
            aria-label={audioEnabled ? "Silenciar audio" : "Activar audio"}
          />
          <Divider className="mx-0.5" />
          <ToolButton
            active={settingsOpen}
            onClick={() => setSettingsOpen((v) => !v)}
            icon={<Settings className="w-3.5 h-3.5" />}
            title="Ajustes del receptor"
            aria-label="Ajustes del receptor"
          />
          <ToolButton
            onClick={() => {
              uxplayOpenControlPanel().catch((err) => setErrorMsg(String(err)));
            }}
            icon={<AppWindow className="w-3.5 h-3.5" />}
            title="Abrir el panel de uxplay-windows"
            aria-label="Abrir el panel de uxplay-windows"
          />
        </div>
      </Toolbar>

      {settingsOpen && (
        <form onSubmit={handleApplyAndRestart} className="p-3 border-b border-neutral-800 bg-neutral-950 space-y-3 shrink-0">
          <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto_auto] gap-2.5">
            <Field label="Nombre en el iPhone">
              <TextInput value={serverName} onChange={(e) => setServerName(e.target.value)} placeholder="Maquina" />
            </Field>
            <Field label="Resolución">
              <MiniSelect
                value={resolution}
                onChange={(e) => setResolution(e.target.value)}
                className="w-full !h-8 !px-2.5"
                options={[
                  { value: "1280x720", label: "720p" },
                  { value: "1920x1080", label: "1080p" },
                  { value: "2560x1440", label: "1440p" },
                  { value: "3840x2160", label: "4K" },
                ]}
              />
            </Field>
            <Field label="FPS">
              <MiniSelect
                value={String(fps)}
                onChange={(e) => setFps(Number(e.target.value) || 60)}
                className="w-full !h-8 !px-2.5"
                options={[
                  { value: "60", label: "60" },
                  { value: "30", label: "30" },
                ]}
              />
            </Field>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-1.5 text-[11px] text-neutral-400">
              Render
              <MiniSelect
                value={renderer}
                onChange={(e) => setRenderer(e.target.value as AirPlayRenderer)}
                options={[
                  { value: "d3d11", label: "Direct3D 11" },
                  { value: "d3d12", label: "Direct3D 12" },
                  { value: "auto", label: "Automático" },
                ]}
              />
            </label>
            <button
              type="button"
              role="checkbox"
              aria-checked={bleEnabled}
              onClick={() => setBleEnabled((v) => !v)}
              className="flex items-center gap-2 text-[11px] text-neutral-400 hover:text-white cursor-pointer"
              title="Permite encontrar el receptor por Bluetooth si mDNS no funciona"
            >
              <span
                className={`w-3.5 h-3.5 rounded-sm flex items-center justify-center border ${
                  bleEnabled ? "bg-white border-white text-black" : "border-neutral-700"
                }`}
              >
                {bleEnabled && <Check className="w-2.5 h-2.5" strokeWidth={3} />}
              </span>
              Descubrir por Bluetooth
            </button>
            <ActionButton
              type="submit"
              disabled={busy}
              className="ml-auto"
              icon={<RefreshCw className={`w-3 h-3 ${busy ? "animate-spin" : ""}`} />}
            >
              Aplicar
            </ActionButton>
          </div>
        </form>
      )}

      {errorMsg && (
        <div className="px-3 py-1.5 bg-red-500/10 border-b border-red-500/20 text-red-300 text-[11px] flex items-center justify-between gap-2 shrink-0">
          <span className="truncate">{errorMsg}</span>
          <button type="button" onClick={() => setErrorMsg(null)} className="text-red-300/70 hover:text-red-200 cursor-pointer" aria-label="Descartar">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* The native video window is placed over this box */}
      <div ref={containerRef} className="relative flex-1 w-full min-h-0 bg-black overflow-hidden">
        {streaming ? (
          floating ? <div className="grid h-full place-items-center p-4">
            <EmptyHint icon={<PictureInPicture2 size={20} />} title={t("Ventana flotante")}>
              {t("La pantalla del teléfono se muestra en una ventana aparte.")}
            </EmptyHint>
          </div> : null
        ) : (
          <div className="h-full w-full overflow-y-auto">
            <div className="min-h-full flex flex-col items-center justify-center gap-4 p-6 text-center">
              <Smartphone className="w-6 h-6 text-neutral-500" strokeWidth={1.5} />
              <div className="space-y-1">
                <p className="text-xs font-medium text-neutral-200">{t("iPhone y iPad")}</p>
                <p className="text-[11px] text-neutral-500 max-w-[260px] leading-relaxed">
                  {missing
                    ? IS_WINDOWS
                      ? "Hace falta uxplay-windows para recibir AirPlay en esta PC."
                      : "Hace falta uxplay (pacman -S uxplay) para recibir AirPlay en este equipo."
                    : "Ve la pantalla de tu iPhone o iPad aquí, en vivo."}
                </p>
              </div>

              {missing ? (
                <Button size="sm" onClick={() => openExternalUrl(UXPLAY_RELEASE_URL).catch(() => {})}>
                  {IS_WINDOWS ? "Descargar uxplay-windows" : "Cómo instalar uxplay"}
                  <ExternalLink className="w-3 h-3" />
                </Button>
              ) : (
                <>
                  <ol className="w-full max-w-[260px] space-y-1.5 text-left text-[11px] text-neutral-400">
                    {[
                      "Conecta el iPhone a la misma red Wi-Fi.",
                      "Abre el Centro de control y toca Duplicar pantalla.",
                      `Elige «${name}».`,
                    ].map((step, i) => (
                      <li key={i} className="flex gap-2.5 leading-relaxed">
                        <span className="font-mono text-neutral-500 shrink-0">{i + 1}</span>
                        <span>{step}</span>
                      </li>
                    ))}
                  </ol>
                  {wasStreaming && !streaming && <p className="text-[11px] text-neutral-400">{t("Vuelve a elegir Maquina en Duplicar pantalla del iPhone o iPad.")}</p>}
                  {status?.server_running ? (
                    <p className="flex items-center gap-2 text-[11px] text-neutral-500">
                      <StatusDot tone="warn" />
                      {`Esperando conexión · ${resolution.split("x")[1]}p ${fps} fps`}
                    </p>
                  ) : (
                    <ActionButton onClick={() => handleStartServer()} disabled={busy || status === null} icon={<Cast className="w-3.5 h-3.5" />}>
                      Iniciar receptor
                    </ActionButton>
                  )}
                </>
              )}

              {status?.installed && !status.bonjour_running && (
                <p className="text-[10px] text-neutral-500 max-w-[260px]">
                  {bleEnabled ? "Bonjour no está activo; se usará Bluetooth." : "Bonjour no está activo: el iPhone podría no encontrar esta PC."}
                </p>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
