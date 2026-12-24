import React from "react";
import { DockPopupMenu, type DockMenuItem } from "../dock/Dock";
import { DOCK_STYLE } from "../layout/BottomDock";
import { AGENTS, Logo } from "../layout/AgentLauncher";
import { LAUNCHABLE } from "../../lib/agentLaunch";
import { CLI_LABELS } from "../../lib/terminalExtras/aiSettings";
import { providerIds, providerLabel } from "../../lib/aiProviders";
import { useSettingsStore } from "../../store/useSettingsStore";
import { MEMORY, type MemoryLevel } from "../../lib/orchestratorContext";
import { useOrchestratorStore } from "../../store/useOrchestratorStore";
import { CLI_AGENTS, EFFORT_LABEL } from "./directorOptions";
import { useCliEffortLevels } from "../../lib/useCliEffortLevels";
import { effortFor } from "../../lib/cliEfforts";

/** How many conversations the menu lists */
const RECENT = 10;

/**
 * Right click on the Director's button: the settings that live inside its chat, and the things you do with it all the
 * time, without opening it. It is the dock's own menu (the one of Terminal, Micrófono and the bot).
 */
export const DirectorMenu: React.FC<{ anchor: DOMRect; onClose: () => void }> = ({ anchor, onClose }) => {
  const s = useOrchestratorStore();
  const providers = useSettingsStore(state => state.providers);

  const recent = [...s.conversations].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, RECENT);
  const levels = useCliEffortLevels(s.backend === "cli" ? s.cliAgent : null, s.cliModels[s.cliAgent] || "default") ?? [];
  const effortLevels = levels.length > 1 ? levels : undefined;
  const effort = effortFor(levels, s.cliEffort[s.cliAgent] ?? "default");

  const rows: DockMenuItem[] = [
    { label: s.open ? "Cerrar el chat" : "Abrir el chat", onClick: () => s.setOpen(!s.open) },
    { label: "Nueva conversación", onClick: s.newConversation },
    { label: "Detener lo que está haciendo", disabled: !s.busy, onClick: s.stop },
    {
      label: "Conversaciones",
      items: recent.length
        ? recent.map((c) => ({ label: c.title, checked: c.id === s.activeId, onClick: () => s.openConversation(c.id) }))
        : [{ label: "Todavía no hay ninguna", disabled: true }],
    },
    { separator: true },
    {
      label: "Piensa con",
      items: [
        { label: "API (clave de un proveedor)", checked: s.backend === "api", onClick: () => s.setBackend("api") },
        { label: "CLI (tu suscripción)", checked: s.backend === "cli", onClick: () => s.setBackend("cli") },
      ],
    },
    s.backend === "cli"
      ? {
          label: "Agente",
          items: CLI_AGENTS.map((id) => {
            const agent = AGENTS.find((a) => a.id === id);
            return {
              label: LAUNCHABLE[id]?.label ?? CLI_LABELS[id as keyof typeof CLI_LABELS] ?? id,
              icon: agent ? <Logo agent={agent} className="w-[1em] h-[1em]" /> : undefined,
              checked: s.cliAgent === id,
              onClick: () => s.setCliAgent(id),
            };
          }),
        }
      : {
          label: "Proveedor",
          items: providerIds(providers).map((p) => ({ label: providerLabel(p, providers), checked: s.provider === p, onClick: () => s.setProvider(p) })),
        },
    ...(effortLevels ? [{ label: "Esfuerzo", items: effortLevels.map((lv) => ({ label: EFFORT_LABEL[lv] ?? lv, checked: effort === lv, onClick: () => s.setCliEffort(s.cliAgent, lv) })) }] : []),
    { label: "Modelo…", onClick: () => s.setOpen(true) },
    {
      label: "Memoria",
      items: (Object.keys(MEMORY) as MemoryLevel[]).map((level) => ({ label: MEMORY[level].label, checked: s.memory === level, onClick: () => s.setMemory(level) })),
    },
    { separator: true },
    { label: "Pedir permiso antes de actuar", checked: s.ask, onClick: () => s.setAsk(!s.ask) },
  ];

  return <DockPopupMenu rows={rows} label="Director" anchor={anchor} onClose={onClose} style={DOCK_STYLE} />;
};
