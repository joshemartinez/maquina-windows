import React from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Bot, Hash, SquareTerminal } from 'lucide-react';
import { CliAgentIcon, CliMonoIcon, hasCliAgentMark, hasCliMonoMark, isClaudeCode } from '../ui/CliToolIcon';
import { ClawdSprite, type ClawdMood } from './ClawdSprite';
import { useIslandActions } from '../../lib/island';
import { TitleStack } from './island/island-text';
import { islandInk } from './island/theme';
import { BotAvatar } from '../mascot/BotAvatar';
import type { AgentStatus } from '../../lib/team';
import { desktopAction, type DesktopAction, type DesktopItem } from '../../lib/desktopOverlayBridge';

/** Building blocks shared by the dynamic island's activities (DesktopIsland.tsx, IslandExtras.tsx, IslandComposer.tsx). */

/** Status colours, brighter on a dark island and deeper on a light one (desktopIsland.css) */
export const green = 'var(--island-green)', red = 'var(--island-red)', amber = 'var(--island-amber)';
/** The main action of a view (Abrir, Responder…) in the theme's accent colour. */
export const ACCENT = { kind: 'accent', color: 'var(--island-accent)', text: 'var(--island-accent-ink)' } as const;

export const run = async (action: DesktopAction) => {
  try { await desktopAction(action); return true; } catch (e) { console.error('[island]', e); return false; }
};
export const openInMaquina = async (id: string) => { if (await run({ type: 'open', id })) await invoke('desktop_overlay_reveal').catch(() => {}); };

/**
 * A bot's face, live with Open Bot Avatar like in the app and the dock: at rest it breathes and blinks, "working" plays
 * the engine's working state and "waiting" its waiting face.
 */
export function Face({ item, size, status }: { item: Pick<DesktopItem, 'id' | 'name' | 'avatar'> | null; size: number; status?: AgentStatus }) {
  const style: React.CSSProperties = { width: size, height: size };
  // while it works it is not clipped to a circle: the engine's ribbons and marks reach past the face
  if (item?.avatar) return <span className={status && status !== 'idle' ? 'island-face is-live' : 'island-face'} style={style}><BotAvatar source={item.avatar} size={size} label={item.name} agentId={item.id} status={status} /></span>;
  return <span className="island-face is-icon" style={style}>{item?.id.startsWith('channel:') ? <Hash size={size * 0.55} /> : <Bot size={size * 0.6} />}</span>;
}
/** A leading glyph on the black pill, in one of the island's accent colours. */
export const Glyph = ({ icon: Icon, color = islandInk.primary, size = 18 }: { icon: typeof Bot; color?: string; size?: number }) =>
  <span className="island-glyph" style={{ color }}><Icon size={size} strokeWidth={2.4} /></span>;
/** A terminal agent's own logo in its colours, as in the terminal (Clawd in orange for Claude Code, Codex, Gemini…); a
 * mark with only one ink, or the generic terminal glyph when it has none, takes `color` like the other glyphs. With a
 * `mood`, Claude Code's Clawd moves: it marches while working, hops while it waits and cheers when it is done. */
export const AgentGlyph = ({ tool, color = islandInk.primary, size = 18, mood }: { tool?: string; color?: string; size?: number; mood?: ClawdMood }) =>
  tool && mood && isClaudeCode(tool)
    ? <span className="island-glyph" style={{ width: size, height: size }}><ClawdSprite mood={mood} size={size} /></span>
    : tool && hasCliAgentMark(tool)
    ? <span className="island-glyph" style={{ color, width: size, height: size }}><CliAgentIcon id={tool} mood={mood} className="h-full w-full" /></span>
    : tool && hasCliMonoMark(tool)
      ? <span className="island-glyph" style={{ color, width: size, height: size }}><CliMonoIcon id={tool} mascot className="h-full w-full" /></span>
      : <Glyph icon={SquareTerminal} color={color} size={size} />;
/** The logos of every different agent at work (Claude Code and Codex side by side…), overlapping a little; one
 * glyph when they are all the same program. At most three, so it fits the compact island's side. */
export function AgentGlyphs({ tools, color = islandInk.primary, size = 18, mood }: { tools: (string | undefined)[]; color?: string; size?: number; mood?: ClawdMood }) {
  const distinct = [...new Set(tools.map((tool) => tool ?? ''))].slice(0, 3);
  if (distinct.length < 2) return <AgentGlyph tool={distinct[0] || undefined} color={color} size={size} mood={mood} />;
  return <span className="inline-flex items-center" style={{ gap: Math.round(size * 0.18) }}>
    {distinct.map((tool) => <AgentGlyph key={tool} tool={tool || undefined} color={color} mood={mood} size={Math.round(size * (distinct.length > 2 ? 0.78 : 0.86))} />)}
  </span>;
}
export const Side =({ children }: { children: React.ReactNode }) => <div className="island-side">{children}</div>;
export const Center = ({ title, subtitle, lines = 1 }: { title: React.ReactNode; subtitle?: React.ReactNode; lines?: number }) =>
  <div className="island-center"><TitleStack title={title} subtitle={subtitle} subtitleLines={lines} /></div>;
export const Buttons = ({ children }: { children: React.ReactNode }) => <div className="island-buttons">{children}</div>;
export const Row = ({ children }: { children: React.ReactNode }) => <div className="island-row">{children}</div>;

/** A tap opens the activity; a tap on the open island folds it back. */
export function useToggle(id: string) {
  const island = useIslandActions();
  return () => island.presentation === 'expanded' ? island.collapse() : island.expand(id);
}

