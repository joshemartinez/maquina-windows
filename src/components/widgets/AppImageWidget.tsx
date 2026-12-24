import { Play } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { AppImageConnection, pendingAppImage, startAppImage, type LinuxAppNameDetail, type LinuxAppStatusDetail } from "../../lib/appImageCanvas";
import { t } from "../../lib/i18n";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import type { WorkspaceNode } from "../../types/workspace";
import { Button, EmptyHint } from "../ui/kit";
import { AppImageIcon } from "./AppImageIcon";

export function AppImageWidget({ node }: { node: WorkspaceNode }) {
  const surface = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<"idle" | "opening" | "connected">("opening");
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [progress, setProgress] = useState("");
  const { appImagePath, appImageDistro } = node.config;

  useEffect(() => {
    const onStart = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== node.id || status === "connected") return;
      setError("");
      setProgress("");
      setStatus("opening");
      setAttempt((previous) => previous + 1);
    };
    const onProgress = (event: Event) => {
      const { owner, text } = (event as CustomEvent<LinuxAppStatusDetail>).detail;
      if (owner === node.id) setProgress(text);
    };
    window.addEventListener("maquina:appimage-start", onStart);
    window.addEventListener("maquina:appimage-status", onProgress);
    return () => {
      window.removeEventListener("maquina:appimage-start", onStart);
      window.removeEventListener("maquina:appimage-status", onProgress);
    };
  }, [node.id, status]);

  useEffect(() => {
    // The window takes the name the app gives itself (a package filename is rarely readable).
    const onName = (event: Event) => {
      const { owner, name } = (event as CustomEvent<LinuxAppNameDetail>).detail;
      const store = useWorkspaceStore.getState();
      if (owner === node.id && node.title !== name) store.updateNode(node.id, { title: name });
    };
    window.addEventListener("maquina:appimage-name", onName);
    return () => window.removeEventListener("maquina:appimage-name", onName);
  }, [node.id, node.title]);

  useEffect(() => {
    let disposed = false;
    let viewer: import("@novnc/novnc").default | undefined;
    const connection = new AppImageConnection(node.id);
    const setup = async () => {
      try {
        const [{ default: RFB }] = await Promise.all([import("@novnc/novnc"), pendingAppImage(node.id)]);
        if (disposed || !surface.current) return;
        viewer = new RFB(surface.current, connection);
        viewer.background = "#121216";
        viewer.scaleViewport = true;
        viewer.resizeSession = true;
        viewer.addEventListener("connect", () => { if (!disposed) setStatus("connected"); });
        viewer.addEventListener("disconnect", (event) => {
          if (disposed) return;
          setStatus("idle");
          if (!(event as CustomEvent<{ clean: boolean }>).detail.clean) setError(t("Se interrumpió la conexión con la aplicación de Linux."));
        });
        if (!await connection.open() && !disposed) {
          viewer.disconnect();
          setStatus("idle");
        }
      } catch (error) {
        if (disposed) return;
        setError(t(String(error).replace(/^Error: /, "")));
        setStatus("idle");
      }
    };
    void setup();
    return () => {
      disposed = true;
      viewer?.disconnect();
      connection.close();
    };
  }, [node.id, attempt]);

  function reopen() {
    if (!appImagePath || !appImageDistro) return;
    void startAppImage(node.id, appImagePath, appImageDistro).catch(() => {});
  }

  return <div className="relative h-full min-h-0 overflow-hidden bg-[#121216] text-white" data-appimage-widget={node.id}>
    <div ref={surface} className="h-full w-full" />
    {status !== "connected" && <div className="absolute inset-0 grid place-items-center bg-[#121216] p-4">
      <div className="flex max-w-full flex-col items-center gap-3">
        <EmptyHint icon={<AppImageIcon path={appImagePath} className="h-7 w-7" />} title={t(status === "opening" ? "Abriendo aplicación de Linux…" : "Aplicación de Linux")}>
          {error ? <span role="alert" className="whitespace-pre-line break-words text-red-300">{error}</span>
            : status === "opening" && progress ? <span role="status" data-appimage-progress="">{t(progress)}</span> : node.title}
        </EmptyHint>
        {status === "idle" && appImagePath && appImageDistro && <Button type="button" size="sm" variant="primary" onClick={reopen}>
          <Play size={14} /> {t("Abrir en el lienzo")}
        </Button>}
      </div>
    </div>}
  </div>;
}
