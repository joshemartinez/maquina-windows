import React, { useMemo } from "react";
import { t } from "../../lib/i18n";
import { useBotsLayout } from "../../store/useBotsLayout";
import { useSettingsStore } from "../../store/useSettingsStore";
import { useTeamStore } from "../../store/useTeamStore";
import { useViewStore } from "../../store/useViewStore";
import { BotAvatar } from "../mascot/BotAvatar";

/** Compact access to the team's conversations while using Terminal or Espacios. */
export const BotQuickAccess: React.FC = () => {
  const enabled = useSettingsStore((s) => s.showBotQuickAccess);
  const view = useViewStore((s) => s.view);
  const setView = useViewStore((s) => s.setView);
  const agents = useTeamStore((s) => s.agents);
  const select = useTeamStore((s) => s.select);
  const hidden = useBotsLayout((s) => s.hidden);
  const pinned = useBotsLayout((s) => s.pinned);
  const bots = useMemo(() => {
    const visible = agents.filter((agent) => !hidden.includes(agent.id));
    const rank = new Map(pinned.map((id, index) => [id, index]));
    return visible.sort((a, b) => (rank.get(a.id) ?? pinned.length) - (rank.get(b.id) ?? pinned.length));
  }, [agents, hidden, pinned]);

  if (!enabled || view === "bots" || bots.length === 0) return null;

  return (
    <nav
      aria-label={t("Acceso rápido a bots")}
      data-no-drag="true"
      className="no-scrollbar flex min-w-0 max-w-[min(20vw,280px)] items-center gap-1 overflow-x-auto rounded-lg border p-0.5"
      style={{ borderColor: "var(--border)", background: "var(--card)" }}
    >
      {bots.map((agent) => {
        const status = agent.status === "waiting" ? t("Te espera") : agent.status === "working" ? t("Trabajando…") : "";
        const label = status ? `${agent.name} · ${status}` : agent.name;
        return (
          <button
            key={agent.id}
            type="button"
            title={label}
            aria-label={label}
            onClick={() => { select(agent.id); setView("bots"); }}
            className="relative flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md hover:bg-[color-mix(in_srgb,var(--foreground)_8%,transparent)] hover:shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--tint)_42%,transparent)] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--tint)]"
          >
            <BotAvatar source={agent.avatar} size={26} label={agent.name} agentId={agent.id} status={agent.status} interactive />
            {agent.status !== "idle" && (
              <span aria-hidden="true" className={`pointer-events-none absolute bottom-0.5 right-0.5 h-2 w-2 rounded-full border border-[var(--card)] ${agent.status === "waiting" ? "bg-amber-400" : "bg-emerald-400"}`} />
            )}
          </button>
        );
      })}
    </nav>
  );
};
