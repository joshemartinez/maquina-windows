import React, { useState } from "react";
import { Bot } from "lucide-react";
import { resolveObaSource, type MascotSource } from "../../store/useMascotStore";
import { getObaBot, obaStateFor } from "../../lib/mascot/obaBots";
import type { MascotState } from "../../lib/mascot/characters";
import { useCustomBotsStore } from "../../store/useCustomBotsStore";
import { useHoverStyle, usePreviewing } from "../../store/useBotAnimStore";
import type { AgentStatus } from "../../lib/team";
import { ObaAvatar } from "./ObaAvatar";
import { AvatarImage } from "./AvatarImage";
import { Halo } from "../ui/Halo";

interface Props {
  source: MascotSource | null | undefined;
  size: number;
  label: string;
  /** a still picture of the engine's resting face, for menus and pickers that list many bots */
  still?: boolean;
  /** the bot this face belongs to: its own animation choices apply */
  agentId?: string;
  /** what the bot is doing, through engineState: "working" (and "thinking") its ribbons, "waiting" its slits, "blocked" rests, "done" works on without turning */
  status?: AgentStatus | "thinking" | "blocked" | "done";
  /** reacts when the pointer comes over it (greets, follows it with the eyes, lifts a little) */
  interactive?: boolean;
  /** continuously follows the pointer with its eyes across the screen */
  follow?: boolean;
  /** volume/extrusion amount 0..14 */
  depth?: number;
  className?: string;
}

/** A team bot's face, drawn and animated by Open Bot Avatar; a plain icon when it has none. */
export const BotAvatar: React.FC<Props> = ({
  source,
  size,
  label,
  still = false,
  agentId,
  status,
  interactive = false,
  follow = false,
  depth,
  className = "",
}) => {
  // your own bots can change while they are in use: draw again when they do
  useCustomBotsStore((s) => s.bots);
  const [hover, setHover] = useState(false);
  const hoverStyle = useHoverStyle(agentId);
  const previewing = usePreviewing(agentId);

  const thinking = status === "working" || status === "thinking" || previewing;
  const asking = !thinking && status === "waiting";
  const blocked = !thinking && status === "blocked";
  const done = !thinking && status === "done";
  const reacting = interactive && hover && hoverStyle !== "none";
  const shouldFollow = follow || reacting;
  const state: MascotState = thinking
    ? status === "thinking"
      ? "thinking"
      : "working"
    : blocked
    ? "failed"
    : asking
    ? "asking"
    : done
    ? "done"
    : reacting && hoverStyle === "wave"
    ? "hello"
    : "idle";

  const box = (child: React.ReactNode) => (
    <span
      style={{ width: size, height: size }}
      data-thinking={thinking || undefined}
      onPointerEnter={interactive ? () => setHover(true) : undefined}
      onPointerLeave={interactive ? () => setHover(false) : undefined}
      className={`bot-avatar relative inline-flex shrink-0 items-center justify-center ${className}`}
    >
      {child}
    </span>
  );

  const resolved = resolveObaSource(source);
  const bot = resolved ? getObaBot(resolved.id) : undefined;

  if (!resolved || !bot) {
    return box(<>
      {/* a bot with no face breathes while it thinks */}
      {thinking && <Halo kind="breathe" size={size} grow={5} />}
      <span aria-label={label} className="bot-avatar-icon relative flex h-full w-full items-center justify-center rounded-full bg-neutral-800 text-neutral-400">
        <Bot style={{ width: size * 0.5, height: size * 0.5 }} />
      </span>
    </>);
  }

  // menus and pickers that list many bots show the engine's resting face as a picture
  if (still) return box(<AvatarImage source={resolved} size={size} label={label} />);

  const presentation = obaStateFor(state);
  return box(
    <ObaAvatar
      definition={bot.def}
      color={resolved.color}
      eyeColor={resolved.eyeColor}
      material={resolved.material}
      state={presentation.state}
      mood={presentation.mood}
      follow={shouldFollow}
      depth={depth}
      still={false}
      label={label}
      size={size}
    />
  );
};
