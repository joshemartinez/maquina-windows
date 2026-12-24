import React from "react";
import { AnchoredPopover } from "../ui/kit";
import { PACK } from "../widgets/pack/catalog";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";

interface Props {
  anchor: DOMRect;
  onClose: () => void;
}

/** The dock's "Widgets" button: pick one and it lands on the board. */
export const WidgetGallery: React.FC<Props> = ({ anchor, onClose }) => {
  const addNode = useWorkspaceStore((s) => s.addNode);
  return (
    <AnchoredPopover anchor={anchor} label="Añadir un widget" onClose={onClose} width={420} placement="above">
      <p className="mb-2 text-[11px] text-neutral-500">Elige uno y aparece en el pizarrón. Puedes tener varios.</p>
      <div className="grid grid-cols-2 gap-2">
        {PACK.map((w) => (
          <button
            key={w.type}
            type="button"
            onClick={() => {
              addNode(w.type);
              onClose();
            }}
            className="group flex flex-col items-start gap-1.5 rounded-lg border border-neutral-800 p-2.5 text-left hover:border-neutral-600 hover:bg-neutral-900 cursor-pointer"
          >
            <span className="flex items-center gap-2">
              <w.icon className="h-4 w-4 text-neutral-300" />
              <span className="text-xs font-medium text-white">{w.title}</span>
            </span>
            <span className="text-[11px] leading-snug text-neutral-500 group-hover:text-neutral-400">{w.description}</span>
          </button>
        ))}
      </div>
    </AnchoredPopover>
  );
};
