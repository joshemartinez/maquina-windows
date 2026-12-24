import React from "react";
import { Bot, FolderOpen, SquareTerminal } from "lucide-react";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { WidgetType } from "../../types/workspace";
import { useShortcutLabel, useShortcutLabels } from "../../lib/useShortcutLabel";

const STARTERS: { type: WidgetType; label: string; shortcut: string; icon: React.ElementType }[] = [
  { type: "terminal", label: "Terminal", shortcut: "Alt T", icon: SquareTerminal },
  { type: "ai-agent", label: "Agente IA", shortcut: "Alt A", icon: Bot },
  { type: "files", label: "Archivos", shortcut: "Alt E", icon: FolderOpen },
];

/** Shown over an empty workspace so the first step is obvious. */
export const EmptyState: React.FC = () => {
  const empty = useWorkspaceStore(
    (s) => (s.workspaces.find((w) => w.id === s.activeWorkspaceId)?.nodes.length ?? 1) === 0
  );
  const addNode = useWorkspaceStore((s) => s.addNode);
  const openPalette = useWorkspaceStore((s) => s.setCommandPaletteOpen);
  const labels = useShortcutLabels();
  const paletteKeys = useShortcutLabel("commandPalette");

  if (!empty) return null;

  return (
    <div className="absolute inset-0 z-20 flex items-center justify-center pointer-events-none">
      <div className="surface-enter pointer-events-auto text-center space-y-5 max-w-xs">
        <div className="space-y-1">
          <h2 className="text-sm font-medium text-white">Este workspace está vacío</h2>
          <p className="text-xs text-neutral-500">Añade una ventana para empezar.</p>
        </div>

        <div className="flex items-center justify-center gap-2">
          {STARTERS.map(({ type, label, shortcut, icon: Icon }) => (
            <button
              key={type}
              onClick={() => addNode(type)}
              className="h-8 pl-2.5 pr-2 rounded-md border border-neutral-800 bg-neutral-950 whitespace-nowrap text-xs text-neutral-200 hover:bg-neutral-900 hover:text-white flex items-center gap-2 cursor-pointer"
            >
              <Icon className="w-3.5 h-3.5 text-neutral-500" />
              {label}
              <span className="kbd">{labels.byWidget(type) || shortcut}</span>
            </button>
          ))}
        </div>

        <button
          onClick={() => openPalette(true)}
          className="text-xs text-neutral-500 hover:text-neutral-300 cursor-pointer"
        >
          o pulsa <span className="kbd">{paletteKeys}</span> para ver todo
        </button>
      </div>
    </div>
  );
};
