/**
 * The ring that turns while an agent works. The turning element is the box around the drawing, not the drawing: that is
 * what the GPU can turn by itself at any screen scale (see svgZoom.ts).
 */
export function SpinRing({ size, className, label }: { size: number; className: string; label: string }) {
  return (
    <span className={className} role="img" aria-label={label} style={{ display: "block", width: size, height: size }}>
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" aria-hidden>
        <circle cx="12" cy="12" r="9.4" strokeOpacity="0.24" />
        <path d="M12 2.6a9.4 9.4 0 0 1 9.4 9.4" />
      </svg>
    </span>
  );
}
