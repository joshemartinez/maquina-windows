import { useId } from "react";
import { CLI_CATALOG } from "../../lib/cliTools";
import clawdMark from "../../assets/clawd-mark.svg?raw";
import { ClawdSprite } from "../desktop/ClawdSprite";
import {
  AGENT_MOODS,
  CodexSprite,
  OpenCodeSprite,
  agentMotionFor,
  type AgentMood,
} from "./CliAgentSprites";

export { AGENT_MOODS, type AgentMood };

const marks = import.meta.glob<string>("../../assets/cli-brands/*.svg", {
  eager: true, query: "?raw", import: "default",
});

/** Single-colour marks (they follow the text colour) for the usage rings; colour marks live in cli-brands/. */
const monoMarks = import.meta.glob<string>("../../assets/agents/*.svg", {
  eager: true, query: "?raw", import: "default",
});
const MONO_ALIASES: Record<string, string> = { agy: "antigravity", vibe: "mistral" };

/** The single-colour mark and its key: the file name in assets/agents/, or brand-<name> for a cli-brands/ mark.
 *  scripts/buildTuiIcons.mjs draws a pixel version of each key for the TUI style (data-cli-mark). */
function monoMarkEntry(id: string): { key: string; svg: string } | undefined {
  const toolId = CLI_CATALOG.find(tool => tool.id === id || tool.command === id)?.id ?? id;
  for (const name of [MONO_ALIASES[id], MONO_ALIASES[toolId], toolId, id]) {
    const own = name && monoMarks[`../../assets/agents/${name}.svg`];
    if (own) return { key: name, svg: own };
  }
  // a brand mark drawn only in the text colour is single-colour too
  const brand = marks[`../../assets/cli-brands/${toolId}.svg`];
  return brand && /currentColor/.test(brand) && !/fill="(?!currentColor|none)[^"]+"|gradient/i.test(brand)
    ? { key: `brand-${toolId}`, svg: brand }
    : undefined;
}

function monoMark(id: string): string | undefined {
  return monoMarkEntry(id)?.svg;
}

/** Claude Code, by catalog id or command */
export const isClaudeCode = (id: string) => (CLI_CATALOG.find(tool => tool.id === id || tool.command === id)?.id ?? id) === "claude";

/**
 * A CLI's single-colour mark as a standalone SVG painted in `color`, with a size, for drawing it on a canvas
 * (the shareable usage image); undefined when it has none.
 */
export function cliMonoMarkSvg(id: string, color: string, size: number): string | undefined {
  const mark = monoMark(id);
  if (!mark) return undefined;
  return inlineMark(mark, "share")
    .replace(/currentColor/g, color)
    .replace(/<svg/i, `<svg width="${size}" height="${size}" fill="${color}"`);
}

/** Whether a compact mark exists for this CLI (by catalog id or command). */
export function hasCliMonoMark(id: string): boolean {
  return monoMark(id) !== undefined;
}

/**
 * A CLI's mark in one colour (`currentColor`); renders nothing when it has none. `mascot`: Claude Code shows Clawd, its
 * pixel mascot (the dynamic island, the terminal), instead of Anthropic's mark (the usage rings keep that one).
 */
export function CliMonoIcon({ id, className = "h-5 w-5", mascot = false, color }: { id: string; className?: string; mascot?: boolean; color?: string }) {
  const instance = useId().replace(/:/g, "_");
  const entry = mascot && isClaudeCode(id) ? { key: "clawd", svg: clawdMark } : monoMarkEntry(id);
  if (!entry) return null;
  const svg = inlineMark(entry.svg, instance);
  return <span aria-hidden data-cli-brand={id} data-cli-mark={entry.key}
    className={`inline-flex shrink-0 items-center justify-center [&>svg]:h-full [&>svg]:w-full ${className}`}
    style={color ? { color } : undefined}
    dangerouslySetInnerHTML={{ __html: svg }} />;
}

/** Scope paint/clip IDs and strip fixed dimensions so inline SVGs adapt cleanly to any container size. */
function inlineMark(mark: string, instance: string): string {
  return mark.replace(/<\?xml[^>]*\?>/g, "").replace(/<title>[\s\S]*?<\/title>/g, "")
    .replace(/<svg\b([^>]*)>/i, (_, attrs: string) => {
      const cleaned = attrs.replace(/\s+(?:width|height|style)\s*=\s*(?:"[^"]*"|'[^']*')/gi, "");
      const hasAspect = /\bpreserveAspectRatio\s*=/i.test(cleaned);
      return `<svg${cleaned}${hasAspect ? "" : ' preserveAspectRatio="xMidYMid meet"'}>`;
    })
    .replace(/\bid="([^"]+)"/g, `id="${instance}-$1"`)
    .replace(/url\(#([^)]+)\)/g, `url(#${instance}-$1)`)
    .replace(/\bhref="#([^"]+)"/g, `href="#${instance}-$1"`);
}

/** Keep brand fills and gradients; monochrome marks follow the application theme. */
export function CliToolIcon({ id, icon, className = "h-5 w-5", color, mood, motion }: {
  id: string; icon?: string; className?: string; color?: string; mood?: AgentMood; motion?: string;
}) {
  const instance = useId().replace(/:/g, "_");
  const toolId = CLI_CATALOG.find(tool => tool.id === id || tool.command === id)?.id ?? id;
  const motionClass = mood ? `cli-agent-motion is-${mood}` : "";
  const motionAttr = mood ? motion ?? agentMotionFor(toolId) : undefined;
  if (toolId === "clawd") return mood ? <ClawdSprite mood={mood} className={className} /> : <CliMonoIcon id="claude" mascot color={color ?? CLAWD_COLOR} className={className} />;
  const mark = marks[`../../assets/cli-brands/${toolId}.svg`];
  if (!mark) {
    if (!icon) return null;
    if (mood) {
      return <span aria-hidden data-cli-brand={id} data-agent-motion={motionAttr}
        className={`inline-flex shrink-0 items-center justify-center ${motionClass} ${className}`}>
        <img src={icon} alt="" aria-hidden className="h-full w-full shrink-0 object-contain" />
      </span>;
    }
    return <img src={icon} alt="" aria-hidden className={`shrink-0 object-contain ${className}`} />;
  }

  const svg = inlineMark(mark, instance);
  // a live mark moves inside its own box: the box carries the moves of the whole mark, the SVG those of its pieces
  if (mood) {
    return <span aria-hidden data-cli-brand={id} data-agent-motion={motionAttr}
      className={`inline-flex shrink-0 items-center justify-center ${motionClass} ${className}`}
      style={color ? { color } : undefined}>
      <span className="cli-agent-body" dangerouslySetInnerHTML={{ __html: svg }} />
    </span>;
  }
  return <span aria-hidden data-cli-brand={id}
    className={`inline-flex shrink-0 items-center justify-center [&>svg]:h-full [&>svg]:w-full ${className}`}
    style={color ? { color } : undefined}
    dangerouslySetInnerHTML={{ __html: svg }} />;
}

/** Whether `CliAgentIcon` can draw this CLI in colour: Clawd for Claude Code, or the brand's own mark. */
export function hasCliAgentMark(id: string): boolean {
  if (id === "clawd" || isClaudeCode(id)) return true;
  const toolId = CLI_CATALOG.find(tool => tool.id === id || tool.command === id)?.id ?? id;
  return !!marks[`../../assets/cli-brands/${toolId}.svg`];
}

/** Clawd's own orange */
const CLAWD_COLOR = "#da7756";

/**
 * An agent opened in the terminal (its tabs and panes, the left panel, the launcher, the island):
 * the brand's own colours, Clawd in orange for Claude Code, and brand-tailored live motion whenever `mood` is passed.
 */
export function CliAgentIcon({ id, icon, className = "h-5 w-5", mood }: { id: string; icon?: string; className?: string; mood?: AgentMood }) {
  if (isClaudeCode(id)) {
    return mood ? <ClawdSprite mood={mood} className={className} /> : <CliMonoIcon id={id} mascot color={CLAWD_COLOR} className={className} />;
  }
  const toolId = CLI_CATALOG.find(tool => tool.id === id || tool.command === id)?.id ?? id;
  if (mood && toolId === "codex") return <CodexSprite mood={mood} className={className} />;
  if (mood && toolId === "opencode") return <OpenCodeSprite mood={mood} color={MONO_AGENT_COLORS.opencode} className={className} />;
  // a mark drawn only in the text colour gets its project's colour, so every agent shows in colour
  const brand = marks[`../../assets/cli-brands/${toolId}.svg`];
  const mono = !!brand && /currentColor/.test(brand) && !/fill="(?!currentColor|none)[^"]+"|gradient/i.test(brand);
  return <CliToolIcon id={id} icon={icon} className={className} color={mono ? MONO_AGENT_COLORS[toolId] ?? "var(--tint)" : undefined} mood={mood} motion={mood ? agentMotionFor(toolId) : undefined} />;
}

/** Colours for the agents whose mark has only one ink (their own accent where they have one). */
const MONO_AGENT_COLORS: Record<string, string> = {
  opencode: "#fab283", pi: "#a78bfa", copilot: "#8957e5", gh: "#4493f8", cline: "#5c9dff", crush: "#ff5fd2",
  cursor: "#7aa2f7", goose: "#f2c94c", interpreter: "#34d399", grok: "#ff7a59", ollama: "#7dd3fc", lmstudio: "#818cf8",
};
