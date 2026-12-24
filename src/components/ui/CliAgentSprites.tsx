import { useId } from "react";
import type { ClawdMood } from "../desktop/ClawdSprite";
import type { TerminalAgentStatus } from "../../store/useTerminalAgentStore";
import "./cliAgentMotion.css";

/** Animation mood shared across all CLI agents (matches ClawdSprite's four states). */
export type AgentMood = ClawdMood;

export const AGENT_MOODS: Record<TerminalAgentStatus, AgentMood> = {
  idle: "idle",
  working: "work",
  blocked: "ask",
  done: "done",
};

export type AgentMotionKind =
  | "sparkle"
  | "float"
  | "step"
  | "stripes"
  | "claw"
  | "ghost"
  | "antenna"
  | "dot"
  | "ripple"
  | "bars"
  | "hands"
  | "orbit"
  | "swim"
  | "tap"
  | "slash"
  | "mascot";

const AGENT_MOTION_MAP: Record<string, AgentMotionKind> = {
  gemini: "sparkle",
  antigravity: "float",
  goose: "float",
  pi: "step",
  kilo: "step",
  mistral: "stripes",
  openclaw: "claw",
  kiro: "ghost",
  cline: "antenna",
  kimi: "dot",
  amp: "ripple",
  lmstudio: "bars",
  openhands: "hands",
  qwen: "orbit",
  continue: "orbit",
  interpreter: "orbit",
  "deepseek-harness": "swim",
  cursor: "tap",
  grok: "slash",
  copilot: "mascot",
  ollama: "mascot",
  nanobot: "mascot",
  hermes: "mascot",
  gh: "mascot",
  aider: "mascot",
  crush: "mascot",
};

/** Picks the brand-tailored CSS motion archetype for any CLI agent (or `mascot` for custom CLIs). */
export function agentMotionFor(toolId: string): AgentMotionKind {
  return AGENT_MOTION_MAP[toolId] ?? "mascot";
}

// Exact paths split from src/assets/cli-brands/codex.svg so the blossom can spin while ">" stays upright and "_" blinks.
const CODEX_BLOSSOM_PATH =
  "m84.3 5.1q3.7-1.5 7.7-2.6 3.9-1 7.9-1.6 4-0.5 8.1-0.6 4 0 8 0.5 20.7 2.4 37.1 17.7 0.1 0.1 0.4 0.3 0.1 0 0.2 0 0 0 0.2 0 0 0 0.1 0 0 0 0.1 0 5.2-1.4 10.7-1.9 5.4-0.4 10.7 0.1 5.5 0.4 10.7 1.9 5.2 1.3 10.1 3.6l0.6 0.4 1.6 0.8q5.2 2.5 9.7 6.1 4.7 3.4 8.6 7.7 3.8 4.3 6.9 9.2 3 4.8 5.2 10.2 4.3 10.5 4.3 22.1 0.2 2.1 0 4.2-0.1 2.2-0.2 4.3-0.3 2.1-0.7 4.3-0.4 2.1-0.9 4.1 0 0.2 0 0.4 0 0.2 0 0.5 0 0.1 0.1 0.4 0.1 0.1 0.3 0.3 12.3 12.6 16.3 30 6 29.7-12.2 53.5l-1.9 2.2q-3 3.5-6.5 6.4-3.4 3.1-7.3 5.5-3.8 2.4-8.1 4.2-4.1 1.9-8.5 3.2-0.3 0-0.4 0.2-0.3 0-0.4 0.1-0.1 0.1-0.3 0.4 0 0.1-0.1 0.3c-2.7 7.7-5.3 14.2-10.2 20.7-12.5 16.5-30.8 25.5-51.5 25.5q-24.6-0.1-43.6-18.1-0.2-0.1-0.4-0.2-0.2-0.1-0.4-0.1-0.2 0-0.3 0-0.3 0-0.4 0c-5.4 1.7-10.9 1.9-16.7 1.9q-3.5 0-7-0.5-3.4-0.4-6.9-1.2-3.3-0.8-6.6-2-3.3-1.2-6.4-2.8-3.3-1.6-6.4-3.6-3-2-5.8-4.3-3-2.3-5.5-5-2.5-2.6-4.6-5.6c-2.2-2.7-4.3-5.4-5.8-8.5q-0.8-1.6-1.6-3.2-0.6-1.7-1.3-3.3-0.7-1.7-1.2-3.4-0.5-1.6-1-3.4-1.1-4-1.6-7.9-0.6-4-0.6-8 0-4 0.6-8 0.4-4 1.4-8 0 0 0-0.1 0-0.1 0-0.1 0.2-0.2 0.2-0.3 0-0.1-0.2-0.1 0-0.2 0-0.3 0-0.1-0.1-0.1 0-0.2 0-0.2-0.1-0.1-0.1-0.1-2.4-2.5-4.6-5.2-2.1-2.7-4-5.4-1.7-3-3.2-6-1.5-3.1-2.6-6.3-0.8-2-1.3-4.1-0.7-2-1.1-4-0.4-2.1-0.7-4.2-0.2-2.2-0.4-4.3-0.2-2.8-0.1-5.6 0-2.8 0.3-5.4 0.1-2.8 0.6-5.6 0.4-2.8 1.1-5.5 7-23.1 26.9-36.3 4.3-2.9 8.2-4.5 4.5-1.9 9-3.2 0.2 0 0.3-0.1 0.1-0.2 0.3-0.3 0.1 0 0.1-0.3 0.1-0.1 0.1-0.2 1-3.1 2.2-6 1-2.9 2.5-5.7 1.5-3 3.2-5.6 1.7-2.7 3.7-5.1 2.5-3.2 5.3-5.9 3-2.8 6.1-5.4 3.2-2.4 6.8-4.4 3.5-2 7.2-3.5z";
const CODEX_CURSOR_PATH =
  "M132.6 151.5c-2.3 0.1-4.4 1-6 2.8-1.5 1.6-2.4 3.7-2.4 5.9 0 2.3 0.9 4.4 2.4 6.2 1.6 1.6 3.7 2.5 6 2.6h50.4c2.4 0.1 4.8-0.6 6.5-2.4 1.7-1.6 2.8-4 2.8-6.4 0-2.4-1.1-4.7-2.8-6.3-1.7-1.8-4.1-2.6-6.5-2.4z";
const CODEX_CHEVRON_PATH =
  "M75.9 86.6c-1.2-1.9-3-3.4-5.3-3.9-2.2-0.5-4.5-0.3-6.5 0.9-2 1.1-3.5 3-4.1 5.2-0.7 2.2-0.4 4.6 0.6 6.5l17.7 30.9-17.5 29.5c-1.2 2-1.6 4.5-1.1 6.8 0.7 2.3 2.1 4.1 4.1 5.3 2 1.2 4.4 1.6 6.7 0.9 2.2-0.5 4.2-1.9 5.4-3.9l20.1-34.1q0.7-0.9 0.9-2.1 0.3-1.1 0.3-2.3 0-1.2-0.3-2.2-0.2-1.2-0.8-2.2z";

/**
 * Codex, split into its blossom and its white `>_` prompt: the blossom spins while working,
 * the `>` chevron nudges forward, and the `_` terminal cursor blinks cleanly over the blossom.
 */
export function CodexSprite({ mood, className }: { mood: AgentMood; className?: string }) {
  const uid = useId().replace(/:/g, "_");
  const gradId = `${uid}-codex-g1`;
  return (
    <span
      aria-hidden
      data-cli-brand="codex"
      data-agent-motion="codex"
      className={`cli-agent-sprite codex-sprite is-${mood} shrink-0${className ? ` ${className}` : ""}`}
    >
    <svg viewBox="0 0 250 250" preserveAspectRatio="xMidYMid meet">
      <defs>
        <linearGradient
          id={gradId}
          gradientUnits="userSpaceOnUse"
          x2="1"
          gradientTransform="matrix(0,249.335,-249.128,0,125,.332)"
        >
          <stop stopColor="#b1a7ff" />
          <stop offset=".5" stopColor="#7a9dff" />
          <stop offset="1" stopColor="#3941ff" />
        </linearGradient>
      </defs>
      <g className="codex-jump">
        <g className="codex-blossom">
          <path fill={`url(#${gradId})`} d={CODEX_BLOSSOM_PATH} />
        </g>
        <path className="codex-chevron" d={CODEX_CHEVRON_PATH} fill="#ffffff" />
        <path className="codex-cursor" d={CODEX_CURSOR_PATH} fill="#ffffff" />
      </g>
    </svg>
    </span>
  );
}

/**
 * OpenCode, keeping its exact frame while revealing a live inner code-cursor block during active states.
 */
export function OpenCodeSprite({
  mood,
  color = "#fab283",
  className,
}: {
  mood: AgentMood;
  color?: string;
  className?: string;
}) {
  return (
    <span
      aria-hidden
      data-cli-brand="opencode"
      data-agent-motion="opencode"
      className={`cli-agent-sprite opencode-sprite is-${mood} shrink-0${className ? ` ${className}` : ""}`}
      style={{ color }}
    >
    <svg viewBox="0 0 24 24" fill="currentColor" fillRule="evenodd" preserveAspectRatio="xMidYMid meet">
      <g className="opencode-group">
        <path className="opencode-frame" d="M16 6H8v12h8V6zm4 16H4V2h16v20z" />
        <rect className="opencode-cursor" x="10" y="9" width="4" height="6" />
      </g>
    </svg>
    </span>
  );
}
