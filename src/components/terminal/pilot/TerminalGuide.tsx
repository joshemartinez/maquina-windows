import { useEffect, useMemo, useRef } from "react";
import { Compass } from "lucide-react";
import { Modal } from "../../ui/kit";
import { t } from "../../../lib/i18n";
import { formatCombo, getCombo } from "../../../lib/shortcuts";
import { guideContext, guideFor, type GuideItem } from "../../../lib/agentPilot/guide";
import { useSettingsStore } from "../../../store/useSettingsStore";
import { useTerminalAgentStore } from "../../../store/useTerminalAgentStore";
import "./pilot.css";

const CONTEXT_TITLE: Record<string, string> = {
  shell: "En esta terminal",
  "agent-working": "Mientras el agente trabaja",
  "agent-blocked": "El agente te está esperando",
  "agent-idle": "Con el agente en espera",
};

/** «¿Qué puedo hacer aquí?»: the tools that fit what the focused pane is doing, with their shortcuts. */
export function TerminalGuide({ paneId, onAction, onClose }: { paneId: string | undefined; onAction: (action: string, item: GuideItem) => void; onClose: () => void }) {
  const status = useTerminalAgentStore((s) => (paneId ? s.sessions[paneId]?.status : undefined));
  const agentName = useTerminalAgentStore((s) => (paneId ? s.sessions[paneId]?.name : undefined));
  const overrides = useSettingsStore((s) => s.shortcutOverrides);
  const context = guideContext(status);
  const items = useMemo(() => guideFor(context), [context]);
  const first = useRef<HTMLButtonElement>(null);
  useEffect(() => { first.current?.focus(); }, []);
  const specific = items.filter((i) => i.contexts !== "all");
  const general = items.filter((i) => i.contexts === "all");
  const row = (item: GuideItem, index: number) => <button key={item.action} ref={index === 0 ? first : undefined} type="button" onClick={() => { onAction(item.action, item); onClose(); }}>
    <b>{t(item.title)}</b>
    {item.shortcut ? <kbd>{formatCombo(getCombo(item.shortcut, overrides))}</kbd> : item.hint ? <kbd>{item.hint}</kbd> : null}
    <small>{t(item.detail)}</small>
  </button>;
  return <Modal title={<><Compass size={16} />{t("¿Qué puedo hacer aquí?")}</>} onClose={onClose} width="max-w-lg">
    <div className="pilot pilot-guide" onKeyDown={(e) => {
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      e.preventDefault();
      const buttons = [...e.currentTarget.querySelectorAll("button")];
      const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
      buttons[(at + (e.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]?.focus();
    }}>
      <h5>{agentName ? `${t(CONTEXT_TITLE[context])} · ${agentName}` : t(CONTEXT_TITLE[context])}</h5>
      {specific.map((item, i) => row(item, i))}
      <h5>{t("En cualquier momento")}</h5>
      {general.map((item, i) => row(item, specific.length + i))}
    </div>
  </Modal>;
}
