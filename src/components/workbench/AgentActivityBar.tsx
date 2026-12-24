import { useEffect, useMemo, useState } from "react";
import { Eye, EyeOff } from "lucide-react";
import { t } from "../../lib/i18n";
import { useTerminalAgentStore } from "../../store/useTerminalAgentStore";
import { useWorkbenchStore } from "../../store/useWorkbenchStore";
import { CliAgentIcon } from "../ui/CliToolIcon";
import { useWorkbench } from "./WorkbenchContext";
import { basename, joinPath, relativeTime } from "./format";

/** What the agents of this tab are writing right now; a click opens the file, and "follow" opens each new one. */
export function AgentActivityBar() {
  const wb = useWorkbench();
  const follow = useWorkbenchStore((s) => s.benches[wb.id]?.follow ?? false);
  const sessions = useTerminalAgentStore((s) => s.sessions);
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 5000); return () => clearInterval(timer); }, []);

  const working = useMemo(() => wb.agentPanes().filter((pane) => pane.status === "working" || pane.status === "blocked"), [sessions, wb.agentPanes]);
  const recent = useMemo(() => [...wb.activity.values()].sort((a, b) => b.at - a.at).slice(0, 3), [wb.activity]);
  if (!working.length && !recent.length) return null;

  return <div className="wb-activity" aria-label={t("Actividad de los agentes")}>
    <div className="wb-activity-head">
      {working.length
        ? <span className="wb-activity-who">
          {working.slice(0, 3).map((pane) => <CliAgentIcon key={pane.paneId} id={pane.agentId} mood={pane.status === "blocked" ? "ask" : "work"} className="h-[14px] w-[14px]" />)}
          <span>{working.length === 1 ? t("{agent} está trabajando", { agent: working[0].name }) : t("{n} agentes trabajando", { n: working.length })}</span>
          <span className="wb-live-dot" />
        </span>
        : <span className="wb-activity-who">{t("Cambios recientes de agentes")}</span>}
      <button type="button" className={`wb-follow${follow ? " is-on" : ""}`} aria-pressed={follow}
        title={t("Abrir cada archivo que el agente cambia")}
        onClick={() => useWorkbenchStore.getState().set(wb.id, { follow: !follow })}>
        {follow ? <Eye size={13} /> : <EyeOff size={13} />}{t("Seguir")}
      </button>
    </div>
    {recent.map((item) => <button key={item.path} type="button" className="wb-activity-file" title={item.path}
      onClick={() => wb.open(joinPath(wb.root, item.path), { preview: true })}>
      <CliAgentIcon id={item.agents[0].agentId} className="h-[12px] w-[12px]" />
      <span className="wb-activity-name">{basename(item.path)}</span>
      <small>{item.path.includes("/") ? item.path.slice(0, item.path.lastIndexOf("/")) : ""}</small>
      <time>{now - item.at < 10_000 ? t("ahora") : relativeTime(item.at, now)}</time>
    </button>)}
  </div>;
}
