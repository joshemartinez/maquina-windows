import React from "react";
import { DockPopupMenu, type DockMenuItem } from "../dock/Dock";
import { DOCK_STYLE } from "../layout/BottomDock";
import { useMascotStore } from "../../store/useMascotStore";
import { MOTIONS, MOTION_LABEL } from "../../lib/mascot/motion";
import { useShortcutLabel } from "../../lib/useShortcutLabel";
import { useTeamStore } from "../../store/useTeamStore";
import { useActiveBotStore } from "../../store/useActiveBotStore";
import { BotAvatar } from "./BotAvatar";
import { addableAgents, addBotToBoard } from "../../lib/mascot/boardBots";
import { useViewStore } from "../../store/useViewStore";
import { Plus } from "lucide-react";

/**
 * Right click on the bot's button: its settings and the few things you do with it every day. It is the dock's own menu
 * (the one of the Terminal and Micrófono buttons), so it looks and behaves the same.
 */
export const MascotMenu: React.FC<{ anchor: DOMRect; onClose: () => void }> = ({ anchor, onClose }) => {
  const enabled = useMascotStore((s) => s.enabled);
  const toggle = useMascotStore((s) => s.toggle);
  const setStudio = useMascotStore((s) => s.setStudio);
  const patchPrefs = useMascotStore((s) => s.patchPrefs);
  const chatter = useMascotStore((s) => s.chatter);
  const speakNow = useMascotStore((s) => s.speakNow);
  const followCursor = useMascotStore((s) => s.followCursor);
  const motion = useMascotStore((s) => s.motion);
  const keys = useShortcutLabel("toggleMascot");
  const agents = useTeamStore((s) => s.agents);
  const activeId = useActiveBotStore((s) => s.id);
  const activate = useActiveBotStore((s) => s.activate);
  // the bots of your team that are not on this board yet
  useMascotStore((s) => s.extras);
  const addable = addableAgents(agents);

  const rows: DockMenuItem[] = [
    {
      label: "Cambiar bot",
      items: [
        ...agents.map((agent) => ({
          label: agent.name,
          checked: agent.id === activeId,
          icon: <BotAvatar source={agent.avatar} size={18} label={agent.name} still />,
          onClick: () => activate(agent),
        })),
        ...(agents.length ? [{ separator: true }] : []),
        { label: "Crear bot…", icon: <Plus className="h-3.5 w-3.5" />, onClick: () => useViewStore.getState().openNewBot() },
      ],
    },
    {
      label: "Agregar otro bot",
      items: [
        ...addable.map((agent) => ({
          label: agent.name,
          icon: <BotAvatar source={agent.avatar} size={18} label={agent.name} still />,
          onClick: () => addBotToBoard(agent),
        })),
        ...(addable.length ? [{ separator: true }] : []),
        { label: "Crear bot…", icon: <Plus className="h-3.5 w-3.5" />, onClick: () => useViewStore.getState().openNewBot() },
      ],
    },
    { separator: true },
    { label: "Personalizar…", immediate: true, onClick: () => setStudio(true) },
    { separator: true },
    { label: "Mostrar el bot", checked: enabled, shortcut: keys, onClick: toggle },
    { label: "Que hable solo", checked: chatter, onClick: () => patchPrefs({ chatter: !chatter }) },
    { label: "Seguir el cursor", checked: followCursor, onClick: () => patchPrefs({ followCursor: !followCursor }) },
    { label: "Movimiento", items: MOTIONS.map((m) => ({ label: MOTION_LABEL[m], checked: motion === m, onClick: () => patchPrefs({ motion: m }) })) },
    { separator: true },
    { label: "Cuéntame algo", onClick: speakNow },
    { label: "Enderezarlo", onClick: () => patchPrefs({ turn: { x: 0, y: 0 } }) },
  ];

  return <DockPopupMenu rows={rows} label="Bot del Director" anchor={anchor} onClose={onClose} style={DOCK_STYLE} />;
};
