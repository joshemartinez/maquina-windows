import { Camera, ExternalLink, PictureInPicture2, Play, RefreshCw, Smartphone, Square } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { t } from "../../lib/i18n";
import { mirrorPlacement } from "../../lib/mirrorPlacement";
import { useResizeHold } from "../../lib/resizeHold";
import { androidCapture, androidDiscover, androidStart, androidStop, androidSync, hiddenMirror, type AndroidDiscovery, type AndroidMirrorStatus } from "../../lib/screenMirrorApi";
import { openExternalUrl } from "../../lib/tauriBridge";
import { useSettingsStore } from "../../store/useSettingsStore";
import { IS_WINDOWS } from "../../lib/platform";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import type { WorkspaceNode } from "../../types/workspace";
import { ActionButton, Button, EmptyHint, MiniSelect, StatusDot, Toolbar, ToolButton } from "../ui/kit";
import { captureMirrorNote } from "./captureMirrorNote";
import { useMirrorFit } from "./useMirrorFit";

// Windows has its own scrcpy install guide; on Linux the package manager carries it.
const INSTALL_URL = IS_WINDOWS
  ? "https://github.com/Genymobile/scrcpy/blob/master/doc/windows.md"
  : "https://github.com/Genymobile/scrcpy/blob/master/doc/linux.md";

export function AndroidMirrorWidget({ node }: { node: WorkspaceNode }) {
  const update = useWorkspaceStore((state) => state.updateNodeConfig);
  const zoom = useSettingsStore((state) => state.zoomLevel);
  const resizing = useResizeHold((state) => state.resizing);
  const viewport = useWorkspaceStore((state) => state.workspaces.find((space) => space.id === state.activeWorkspaceId)?.viewport);
  const video = useRef<HTMLDivElement>(null);
  const [devices, setDevices] = useState<AndroidDiscovery>();
  const [status, setStatus] = useState<AndroidMirrorStatus>();
  const [error, setError] = useState("");
  const [discovering, setDiscovering] = useState(false);
  const [busy, setBusy] = useState(false);
  const floating = node.config.androidMirrorFloating === true;
  const floatingRef = useRef(floating);
  floatingRef.current = floating;
  const ready = devices?.devices.filter((device) => device.state === "device") ?? [];
  const selected = ready.find((item) => item.serial === node.config.androidMirrorSerial) ?? ready[0];
  const streaming = status?.state === "streaming";
  const connecting = status?.state === "connecting";
  const syncing = useRef(false);
  useMirrorFit(node, video, streaming && !floating, zoom || 1);

  const discover = useCallback(async () => {
    setDiscovering(true);
    try { setDevices(await androidDiscover()); }
    catch (err) { setError(String(err)); }
    finally { setDiscovering(false); }
  }, []);

  const sync = useCallback(async () => {
    if (syncing.current) return;
    syncing.current = true;
    try {
      const result = await androidSync(node.id, mirrorPlacement(video.current, zoom || 1, !!node.minimized || resizing, floating));
      setStatus(result);
      if (result.error) {
        setError(t(result.error));
        void discover();
      }
    } catch (err) {
      setError(String(err));
    } finally {
      syncing.current = false;
    }
  }, [discover, floating, node.id, node.minimized, resizing, zoom]);

  useEffect(() => {
    void discover();
    return () => { void androidSync(node.id, hiddenMirror(floatingRef.current)).catch(() => {}); };
  }, [discover, node.id]);

  useEffect(() => {
    const refresh = () => { void sync(); };
    refresh();
    const timer = window.setInterval(refresh, 450);
    window.addEventListener("maquina:overlay-layout", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("maquina:overlay-layout", refresh);
    };
  }, [sync, viewport]);

  async function start() {
    if (!selected || busy) return;
    setBusy(true);
    setError("");
    try {
      await androidStart(node.id, selected.serial);
      update(node.id, { androidMirrorSerial: selected.serial });
      await sync();
    } catch (err) {
      setError(String(err));
      void discover();
    } finally {
      setBusy(false);
    }
  }

  async function stop() {
    setBusy(true);
    setError("");
    try { await androidStop(node.id); await sync(); }
    catch (err) { setError(String(err)); }
    finally { setBusy(false); }
  }

  async function capture() {
    setBusy(true);
    setError("");
    try { await captureMirrorNote(() => androidCapture(node.id), t("Captura de Android")); }
    catch (err) { setError(String(err)); }
    finally { setBusy(false); }
  }

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-black text-white text-xs">
      <Toolbar className="flex-wrap !h-auto min-h-10 py-1.5">
        <div className="flex min-w-0 items-center gap-2 px-1">
          <StatusDot tone={streaming ? "ok" : connecting ? "warn" : "idle"} />
          <span role="status" className="truncate">
            {t(streaming ? "Transmitiendo" : connecting ? "Conectando Android…" : discovering ? "Buscando dispositivos…" : "Android")}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <ToolButton title={t("Capturar en Notas")} aria-label={t("Capturar en Notas")} disabled={!streaming || busy}
            icon={<Camera size={14} />} onClick={capture} />
          <ToolButton title={t(floating ? "Volver al widget" : "Ventana flotante")} aria-label={t(floating ? "Volver al widget" : "Ventana flotante")}
            active={floating} icon={<PictureInPicture2 size={14} />}
            onClick={() => update(node.id, { androidMirrorFloating: !floating })} />
          {(streaming || connecting) && <ToolButton aria-label={t("Detener duplicación")} icon={<Square size={13} />} disabled={busy} onClick={stop} />}
          <ToolButton title={t("Buscar dispositivos")} aria-label={t("Buscar dispositivos")} icon={<RefreshCw size={13} />} disabled={discovering}
            onClick={() => { setError(""); void discover(); }} />
        </div>
      </Toolbar>
      {error && <p role="alert" className="border-b border-red-500/20 bg-red-500/10 px-3 py-2 text-[11px] text-red-300">{error}</p>}
      <div ref={video} className="relative min-h-0 flex-1 overflow-hidden">
        {streaming ? floating && <div className="grid h-full place-items-center p-4">
          <EmptyHint icon={<PictureInPicture2 size={20} />} title={t("Ventana flotante")}>
            {t("La pantalla del teléfono se muestra en una ventana aparte.")}
          </EmptyHint>
        </div> : (
          <div className="h-full overflow-y-auto">
            <div className="mx-auto flex min-h-full max-w-[330px] flex-col justify-center gap-3 px-5 py-4">
              <Smartphone size={22} className="text-neutral-400" />
              <h3 className="font-semibold">{t("Duplicar Android")}</h3>
              {devices && (!devices.scrcpy || !devices.adb) ? <>
                <p className="leading-relaxed text-neutral-400">{t(IS_WINDOWS ? "Instala el paquete de scrcpy para Windows. Después, vuelve a buscar dispositivos." : "Instala scrcpy desde el gestor de paquetes (pacman -S scrcpy adb). Después, vuelve a buscar dispositivos.")}</p>
                <Button size="sm" className="self-start" onClick={() => void openExternalUrl(INSTALL_URL).catch((err) => setError(String(err)))}>
                  {t("Instalar scrcpy")}<ExternalLink size={12} />
                </Button>
              </> : <>
                <p className="leading-relaxed text-neutral-400">{t("Conecta el teléfono por USB, activa Depuración USB y autoriza esta computadora en el teléfono. También puedes elegir un dispositivo que ya esté conectado a ADB por Wi-Fi.")}</p>
                {!!devices?.devices.some((item) => item.state === "unauthorized") &&
                  <p className="text-amber-300">{t("Desbloquea el teléfono y acepta el aviso de depuración USB.")}</p>}
                {!!devices?.devices.some((item) => item.state === "offline") &&
                  <p className="text-amber-300">{t("Hay un teléfono sin conexión. Reconéctalo y vuelve a buscar.")}</p>}
                {selected && <>
                  <MiniSelect aria-label={t("Dispositivo Android")} value={selected.serial} disabled={connecting || busy}
                    onChange={(event) => update(node.id, { androidMirrorSerial: event.target.value })}>
                    {ready.map((item) => <option key={item.serial} value={item.serial}>{item.model || item.serial}{item.model ? ` · ${item.serial}` : ""}</option>)}
                  </MiniSelect>
                  <ActionButton className="self-start" icon={<Play size={13} />} disabled={busy || connecting} onClick={start}>
                    {t(connecting ? "Conectando Android…" : "Iniciar duplicación")}
                  </ActionButton>
                </>}
              </>}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
