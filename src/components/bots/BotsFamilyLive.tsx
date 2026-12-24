import React from "react";
import type { AvatarMood, AvatarState } from "open-bot-avatar";
import { getObaBot } from "../../lib/mascot/obaBots";
import { ObaAvatar } from "../mascot/ObaAvatar";

/**
 * The bots on the empty Bots page, all animated live by Open Bot Avatar (canvas renderer).
 */
export const BOTS_FAMILY = [
  { id: "star", color: "#f2ce72", x: 10, y: 6, size: 52, mood: "idle" },
  { id: "sprout", color: "#99cbb4", x: 30, y: 0, size: 62, mood: "happy" },
  { id: "rocket", color: "#a5b9ed", x: 50, y: 0, size: 66, mood: "idle" },
  { id: "heart", color: "#e8a6b3", x: 70, y: 3, size: 58, mood: "happy" },
  { id: "cloud", color: "#b5c9dd", x: 90, y: 8, size: 50, mood: "idle" },
  { id: "mug", color: "#c7b0dc", x: 14, y: 31, size: 70, mood: "waiting" },
  { id: "cat", color: "#eeb777", x: 38, y: 27, size: 82, mood: "happy" },
  { id: "brain", color: "#e8a6bf", x: 62, y: 31, size: 72, mood: "thinking" },
  { id: "duck", color: "#e5cc86", x: 86, y: 35, size: 62, mood: "idle" },
  { id: "deepseek", x: 10, y: 65, size: 68, mood: "idle" },
  { id: "clawd", x: 30, y: 64, size: 68, mood: "happy" },
  { id: "minimax", x: 50, y: 64, size: 68, mood: "idle" },
  { id: "mistral", x: 70, y: 65, size: 64, mood: "happy" },
  { id: "pi-coding-agent", x: 90, y: 65, size: 64, mood: "idle" },
] as const;

type Member = (typeof BOTS_FAMILY)[number];

function memberBox(member: Member): React.CSSProperties {
  return { left: `${member.x}%`, top: `${member.y}%`, width: `${member.size / 4.6}%`, zIndex: member.y };
}

/** Each bot shows one of the engine's own states and moods; the engine does all the moving. */
const stateOf = (member: Member): AvatarState => (member.mood === "thinking" ? "thinking" : member.mood === "waiting" ? "waiting" : "idle");

export function BotsFamilyLive({ reduced }: { reduced: boolean }) {
  return (
    <>
      {BOTS_FAMILY.map((member) => {
        const bot = getObaBot(member.id);
        if (!bot) return null;
        const bodyColor = "color" in member ? member.color : bot.color;
        const eyeColor = "color" in member ? "#24252b" : (bot.eyeLook?.color ?? "#24252b");
        const obaMood: AvatarMood = member.mood === "happy" ? "happy" : "neutral";
        return (
          <div key={member.id} className="bots-family-member" style={memberBox(member)}>
            <ObaAvatar
              definition={bot.def}
              color={bodyColor}
              eyeColor={eyeColor}
              state={stateOf(member)}
              mood={obaMood}
              follow={!reduced}
              reducedMotion={reduced}
              label={bot.name}
              size="100%"
            />
          </div>
        );
      })}
    </>
  );
}
