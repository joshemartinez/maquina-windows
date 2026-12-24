import piCodingAgent from "../../assets/avatars/pi-coding-agent.svg";
import React, { useEffect, useRef, useState } from "react";
import { Bot } from "lucide-react";
import { renderAvatarSvg } from "open-bot-avatar";
import { getObaBot, OBA_DEFAULT_EYES } from "../../lib/mascot/obaBots";
import { resolveObaSource, type MascotSource } from "../../store/useMascotStore";
import { ObaAvatar } from "./ObaAvatar";

/**
 * A bot's face as a static picture, for menus, pickers and lists with many bots.
 * Built-in library bots in their default colours use prebuilt SVGs (scripts/export-avatar-thumbs.mjs ->
 * src/assets/avatar-thumbs); recoloured and custom bots are rendered lazily with `open-bot-avatar`'s
 * `renderAvatarSvg` and cached for the session. Fur and glass bots are one still pose painted by the engine
 * (an SVG is always flat).
 */

const prebuilt = import.meta.glob<string>("../../assets/avatar-thumbs/*.svg", { eager: true, query: "?url", import: "default" });

const cache = new Map<string, string>();

const toUrl = (svg: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

const keyOf = (source: MascotSource) => `oba|${source.id}|${source.color}|${source.eyeColor}`;

/** Library bots in their own colours: the picture made in advance, at once */
function obaPrebuilt(source: MascotSource): string | null {
  if (source.id === "pi-coding-agent") return piCodingAgent;
  const bot = getObaBot(source.id);
  if (!bot) return null;
  const ownColours =
    (!source.color || source.color.toLowerCase() === bot.color.toLowerCase()) &&
    (!source.eyeColor || source.eyeColor.toLowerCase() === (bot.eyeLook?.color ?? OBA_DEFAULT_EYES).toLowerCase());
  return ownColours ? prebuilt[`../../assets/avatar-thumbs/${bot.id}.svg`] ?? null : null;
}

/** Library bots in custom colours (or made by the user): drawn once via open-bot-avatar */
function obaDrawn(source: MascotSource): string | null {
  const bot = getObaBot(source.id);
  if (!bot) return null;
  try {
    return toUrl(renderAvatarSvg(bot.def, { color: source.color || bot.color, eyeColor: source.eyeColor || OBA_DEFAULT_EYES, reducedMotion: true }));
  } catch {
    return null;
  }
}

let queue: Promise<void> = Promise.resolve();

interface Props {
  source: MascotSource | null | undefined;
  size: number;
  label: string;
  className?: string;
}

export const AvatarImage: React.FC<Props> = (props) => {
  const resolved = resolveObaSource(props.source);
  const bot = resolved?.material && resolved.id !== "pi-coding-agent" ? getObaBot(resolved.id) : undefined;
  if (resolved?.material && bot) {
    return (
      <span title={props.label} style={{ width: props.size, height: props.size }} className={`inline-block shrink-0 select-none ${props.className ?? ""}`}>
        <ObaAvatar definition={bot.def} color={resolved.color} eyeColor={resolved.eyeColor} material={resolved.material} still reducedMotion label={props.label} size={props.size} />
      </span>
    );
  }
  return <FlatAvatarImage {...props} />;
};

const FlatAvatarImage: React.FC<Props> = ({ source, size, label, className = "" }) => {
  const resolved = resolveObaSource(source);
  const key = resolved ? keyOf(resolved) : "";
  const direct = resolved ? obaPrebuilt(resolved) : null;
  const [url, setUrl] = useState<string | null>(() => direct ?? (key ? cache.get(key) ?? null : null));
  const [failed, setFailed] = useState(false);
  const box = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    setFailed(false);
    setUrl(direct ?? (key ? cache.get(key) ?? null : null));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  useEffect(() => {
    if (!resolved || url || failed || !box.current) return;
    let cancelled = false;
    const io = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      io.disconnect();
      queue = queue.then(
        () =>
          new Promise<void>((resolve) => {
            if (cancelled) return resolve();
            const drawn = obaDrawn(resolved);
            if (drawn) {
              cache.set(key, drawn);
              setUrl(drawn);
            } else {
              setFailed(true);
            }
            setTimeout(resolve, 0);
          })
      );
    });
    io.observe(box.current);
    return () => {
      cancelled = true;
      io.disconnect();
    };
  }, [resolved, key, url, failed]);

  const style = { width: size, height: size };
  if (url) {
    return (
      <img
        src={url}
        alt={label}
        title={label}
        width={size}
        height={size}
        loading="lazy"
        decoding="async"
        draggable={false}
        className={`shrink-0 select-none ${className}`}
        style={style}
      />
    );
  }
  if (!resolved || failed) {
    return (
      <span aria-label={label} style={style} className={`flex shrink-0 items-center justify-center rounded-full bg-neutral-800 text-neutral-400 ${className}`}>
        <Bot style={{ width: size * 0.5, height: size * 0.5 }} />
      </span>
    );
  }
  return (
    <span ref={box} aria-label={label} role="img" style={style} className={`relative inline-block shrink-0 ${className}`}>
      <span className="absolute inset-[18%] rounded-full bg-neutral-900 animate-pulse" />
    </span>
  );
};
