import { useState } from "react";
import { Loader2, Mic, Square } from "lucide-react";
import { IconButton } from "../ui/kit";
import { DockPopupMenu } from "../dock/Dock";
import { t } from "../../lib/i18n";
import { useVoiceDockItem } from "./useVoiceDockItem";

/**
 * The dock's microphone for the terminal view, where the dock is hidden: a click starts/stops dictating into the
 * focused pane, the right-click menu is the dock's own voice menu.
 */
export function TerminalVoiceButton() {
  const item = useVoiceDockItem();
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const recording = item.className === "dock-item--recording";
  const busy = !!item.active && !recording;
  return <>
    <IconButton
      active={item.active}
      title={t(item.label ?? "")}
      aria-label={t("Dictar por voz")}
      aria-pressed={recording}
      // keep the terminal focused: the transcript goes to the pane that had focus
      onMouseDown={(event) => event.preventDefault()}
      onClick={item.onClick}
      onContextMenu={(event) => { event.preventDefault(); setAnchor(event.currentTarget.getBoundingClientRect()); }}
    >
      {recording ? <Square size={12} className="fill-current text-red-400" /> : busy ? <Loader2 size={14} className="animate-spin" /> : <Mic size={14} />}
    </IconButton>
    {anchor && item.menu && <DockPopupMenu rows={item.menu} label={t("Micrófono")} anchor={anchor} onClose={() => setAnchor(null)} />}
  </>;
}
