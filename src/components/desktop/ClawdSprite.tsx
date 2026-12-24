import './clawdSprite.css';

/** What Claude Code is doing, and so how Clawd moves on the island and terminal navigator. */
export type ClawdMood = 'idle' | 'work' | 'ask' | 'done';

/**
 * Clawd, drawn in pieces so it can move: it marches in place and looks around while Claude Code works, hops and waves
 * while it waits for a confirmation, and jumps with its arms up when it has finished. It blinks in every mood. The
 * eyes are cut in the surface's own fill, so they look like holes as in the still mark.
 */
export function ClawdSprite({ mood, size, className }: { mood: ClawdMood; size?: number; className?: string }) {
  return (
    <span className={`clawd-sprite is-${mood}${className ? ` ${className}` : ''}`} style={size === undefined ? undefined : { width: size, height: size }} aria-hidden>
    <svg viewBox="8 5.5 84 84">
      <g className="clawd-jump">
        <g className="clawd-legs-a">
          <rect x="24" y="60" width="5" height="14" />
          <rect x="61" y="60" width="5" height="14" />
        </g>
        <g className="clawd-legs-b">
          <rect x="34" y="60" width="5" height="14" />
          <rect x="71" y="60" width="5" height="14" />
        </g>
        <g className="clawd-bob">
          <rect className="clawd-arm-l" x="9" y="41" width="12" height="11" />
          <rect className="clawd-arm-r" x="79" y="41" width="12" height="11" />
          <rect x="19" y="21" width="62" height="42" />
          <g className="clawd-look">
            <rect className="clawd-eye" x="29.5" y="31" width="5" height="10" />
            <rect className="clawd-eye" x="65.5" y="31" width="5" height="10" />
          </g>
        </g>
      </g>
    </svg>
    </span>
  );
}
