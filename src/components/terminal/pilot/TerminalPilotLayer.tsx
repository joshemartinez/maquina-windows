import { useEffect, useState } from "react";
import { Bot } from "lucide-react";
import { Modal } from "../../ui/kit";
import { t } from "../../../lib/i18n";
import { pushAppToast } from "../../../lib/toast";
import { writePtyData } from "../../../lib/tauriBridge";
import { extrasFor } from "../../../lib/terminalExtras/controller";
import { revealNextAgentNeedingAttention } from "../../../lib/terminalFocus";
import { useTerminalAgentStore } from "../../../store/useTerminalAgentStore";
import { useTerminalExtrasStore } from "../../../store/useTerminalExtrasStore";
import { useTerminalViewStore } from "../../../store/useTerminalViewStore";
import { useWorkspaceStore } from "../../../store/useWorkspaceStore";
import { openTurnReview } from "../TerminalTurns";
import { HandoffDialog } from "./HandoffDialog";
import { PortBusyDialog } from "./PortBusyDialog";
import { EnvDialog } from "./EnvDialog";
import { PilotControls } from "./PilotControls";
import { TerminalGuide } from "./TerminalGuide";
import { usePanePortsPolling } from "./PortChips";

/** Opens the pilot settings of a pane (the navigator's agent menu and the guide use it). */
export const openPanePilot = (paneId: string) => window.dispatchEvent(new CustomEvent("maquina-terminal-pilot", { detail: { paneId } }));
/** Opens the environment variables of a space. */
export const openSpaceEnv = (workspaceId: string) => window.dispatchEvent(new CustomEvent("maquina-terminal-env", { detail: { workspaceId } }));

interface Props {
  activePaneId: string | undefined;
  workspaceId: string | undefined;
  guideOpen: boolean;
  onGuideClose: () => void;
  openAgentCenter: () => void;
  openProjectTools: () => void;
  openSearch: () => void;
}

/** The dialogs of the terminal's agent tools, opened by events from anywhere in the app. Mounted by TerminalView. */
export function TerminalPilotLayer({ activePaneId, workspaceId, guideOpen, onGuideClose, openAgentCenter, openProjectTools, openSearch }: Props) {
  usePanePortsPolling();
  const [handoff, setHandoff] = useState<string | null>(null);
  const [pilot, setPilot] = useState<string | null>(null);
  const [env, setEnv] = useState<string | null>(null);
  const [busy, setBusy] = useState<{ paneId: string; port: number; command: string } | null>(null);
  const workspaces = useWorkspaceStore((s) => s.workspaces);

  useEffect(() => {
    const onHandoff = (e: Event) => setHandoff((e as CustomEvent<{ paneId: string }>).detail.paneId);
    const onPilot = (e: Event) => setPilot((e as CustomEvent<{ paneId: string }>).detail.paneId);
    const onEnv = (e: Event) => setEnv((e as CustomEvent<{ workspaceId: string }>).detail.workspaceId);
    // a taken port is announced, not forced on screen: a click on the notice opens the dialog. Not tied to the pane:
    // notices of the pane being looked at are dismissed at once, and this one always comes from the pane in use
    const onBusy = (e: Event) => {
      const detail = (e as CustomEvent<{ paneId: string; port: number; command: string }>).detail;
      pushAppToast({ title: t("El puerto {port} está ocupado", { port: detail.port }), body: t("Pulsa para ver qué lo usa y liberarlo."), tone: "blocked", dedupeKey: `port-busy:${detail.paneId}:${detail.port}`, onClick: () => setBusy(detail) });
    };
    window.addEventListener("maquina-agent-handoff", onHandoff);
    window.addEventListener("maquina-terminal-pilot", onPilot);
    window.addEventListener("maquina-terminal-env", onEnv);
    window.addEventListener("maquina-port-busy", onBusy);
    return () => {
      window.removeEventListener("maquina-agent-handoff", onHandoff);
      window.removeEventListener("maquina-terminal-pilot", onPilot);
      window.removeEventListener("maquina-terminal-env", onEnv);
      window.removeEventListener("maquina-port-busy", onBusy);
    };
  }, []);

  const runGuide = (action: string) => {
    const pane = activePaneId;
    const extras = pane ? extrasFor(pane) : undefined;
    const focus = () => extras?.term.focus();
    switch (action) {
      case "approve": if (pane) void writePtyData(pane, "\r"); break;
      case "next-attention": if (!revealNextAgentNeedingAttention(pane)) pushAppToast({ title: t("Ningún agente te necesita ahora"), tone: "info", ms: 2500 }); break;
      case "pilot": if (pane) setPilot(pane); break;
      case "handoff": if (pane) setHandoff(pane); break;
      case "queue": case "agent-center": openAgentCenter(); break;
      case "changes": if (pane) openTurnReview(pane); break;
      case "history": if (pane) { useTerminalExtrasStore.getState().setOverlay(pane, { kind: "history", query: extras?.promptInput()?.text ?? "" }); focus(); } break;
      case "complete": void extras?.openCompletions(); focus(); break;
      case "sentence": extras?.type("# "); focus(); break;
      case "prev-command": extras?.jump(-1); focus(); break;
      case "project-tools": openProjectTools(); break;
      case "env": if (workspaceId) setEnv(workspaceId); break;
      case "ports": pushAppToast({ title: t("Servidores de esta terminal"), body: t("Cuando algo que ejecutes aquí abra un puerto, aparece en la cabecera del panel: púlsalo para abrirlo o cerrarlo."), tone: "info" }); break;
      case "search": openSearch(); break;
      case "split": if (pane) useTerminalViewStore.getState().split(pane, "horizontal"); break;
    }
  };

  const pilotName = pilot ? useTerminalAgentStore.getState().sessions[pilot]?.name : undefined;
  return <>
    {guideOpen && <TerminalGuide paneId={activePaneId} onAction={runGuide} onClose={onGuideClose} />}
    {handoff && <HandoffDialog paneId={handoff} onClose={() => setHandoff(null)} />}
    {busy && <PortBusyDialog paneId={busy.paneId} port={busy.port} command={busy.command} onClose={() => setBusy(null)} />}
    {env && <EnvDialog workspaceId={env} workspaceName={workspaces.find((w) => w.id === env)?.name ?? ""} onClose={() => setEnv(null)} />}
    {pilot && <Modal title={<><Bot size={16} />{pilotName ? t("Al terminar cada turno · {agent}", { agent: pilotName }) : t("Al terminar cada turno")}</>} onClose={() => setPilot(null)} width="max-w-lg">
      <PilotControls paneId={pilot} />
    </Modal>}
  </>;
}
