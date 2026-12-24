import React, { useEffect, useRef, useState } from "react";
import { AlertTriangle, Check, Info, Loader2, Mic, X } from "lucide-react";
import { voiceCancel } from "../../lib/voiceBridge";
import { useVoiceStore } from "../../store/useVoiceStore";

const BARS = 21;
const RESULT_VISIBLE_MS = 3200;
const NOTICE_VISIBLE_MS = 5000;

/**
 * Floating pill above the dock: live input meter while recording, progress while transcribing, and a short
 * confirmation (or error) afterwards.
 */
export const VoiceOverlay: React.FC = () => {
  const status = useVoiceStore((s) => s.status);
  const level = useVoiceStore((s) => s.level);
  const showOverlay = useVoiceStore((s) => s.settings.show_overlay);
  const lastResult = useVoiceStore((s) => s.lastResult);
  const lastNotice = useVoiceStore((s) => s.lastNotice);
  const clearNotice = useVoiceStore((s) => s.clearNotice);
  const openModal = useVoiceStore((s) => s.openModal);

  const [levels, setLevels] = useState<number[]>(() => Array(BARS).fill(0));
  const [, tick] = useState(0);
  const lastLevel = useRef(0);

  // scrolling meter: newest sample enters on the right
  useEffect(() => {
    if (status !== "recording") {
      setLevels(Array(BARS).fill(0));
      return;
    }
    lastLevel.current = level;
    setLevels((prev) => [...prev.slice(1), level]);
  }, [level, status]);

  // re-render when the transient result/notice should disappear
  useEffect(() => {
    const times: number[] = [];
    if (lastResult) times.push(lastResult.at + RESULT_VISIBLE_MS);
    if (lastNotice) times.push(lastNotice.at + NOTICE_VISIBLE_MS);
    const next = Math.min(...times.filter((t) => t > Date.now()));
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(() => tick((n) => n + 1), next - Date.now() + 30);
    return () => window.clearTimeout(timer);
  }, [lastResult, lastNotice]);

  const now = Date.now();
  const noticeVisible = lastNotice && now - lastNotice.at < NOTICE_VISIBLE_MS;
  const resultVisible = lastResult && now - lastResult.at < RESULT_VISIBLE_MS && status === "idle";

  // Errors must always be visible; the live pill respects the "show overlay" preference
  if (!noticeVisible && !showOverlay) return null;
  if (status === "idle" && !noticeVisible && !resultVisible) return null;

  const busy = status === "loading" || status === "transcribing";

  return (
    <div
      data-native-overlay="clip"
      className="fixed bottom-[84px] left-1/2 -translate-x-1/2 z-[60] pointer-events-none flex flex-col items-center gap-2"
    >
      {noticeVisible && lastNotice && (
        <div
          className={`surface-enter pointer-events-auto flex items-center gap-2 max-w-[460px] px-3 py-2 rounded-xl border shadow-2xl text-[11px] ${
            lastNotice.kind === "error"
              ? "bg-black border-red-500/40 text-red-200"
              : "bg-black border-neutral-800 text-neutral-200"
          }`}
          role="status"
        >
          {lastNotice.kind === "error" ? (
            <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-red-400" />
          ) : (
            <Info className="w-3.5 h-3.5 shrink-0" />
          )}
          <span className="leading-snug">{lastNotice.message}</span>
          {(lastNotice.code === "no_model" || lastNotice.code === "hex") && (
            <button
              type="button"
              onClick={() => {
                clearNotice();
                openModal("models");
              }}
              className="ml-1 px-2 py-0.5 rounded-md bg-neutral-900 border border-neutral-800 text-white shrink-0 cursor-pointer"
            >
              Modelos
            </button>
          )}
          <button
            type="button"
            onClick={clearNotice}
            className="p-0.5 rounded hover:bg-neutral-800 shrink-0 cursor-pointer"
            aria-label="Cerrar aviso"
          >
            <X className="w-3 h-3" />
          </button>
        </div>
      )}

      {status !== "idle" && showOverlay && (
        <div className="surface-enter pointer-events-auto flex items-center gap-3 pl-3 pr-2 py-2 rounded-full bg-black border border-neutral-800 shadow-2xl">
          {busy ? (
            <Loader2 className="w-4 h-4 text-white animate-spin" />
          ) : (
            <Mic className="w-4 h-4 text-red-500" />
          )}
          {busy ? (
            <span className="text-[11px] text-neutral-300 w-[150px]">
              {status === "loading" ? "Cargando modelo…" : "Transcribiendo…"}
            </span>
          ) : (
            <div className="flex items-center gap-[3px] h-6 w-[150px]" aria-hidden>
              {levels.map((l, i) => (
                <span
                  key={i}
                  className="w-[3px] rounded-full bg-white transition-[height] duration-75"
                  style={{ height: `${Math.max(12, Math.round(l * 100))}%`, opacity: 0.35 + l * 0.65 }}
                />
              ))}
            </div>
          )}
          <button
            type="button"
            onClick={() => voiceCancel().catch(() => {})}
            className="p-1.5 rounded-full hover:bg-neutral-800 text-neutral-400 hover:text-white transition cursor-pointer"
            title="Cancelar (Esc)"
            aria-label="Cancelar dictado"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {resultVisible && lastResult && (
        <div className="surface-enter flex items-center gap-2 max-w-[460px] px-3 py-2 rounded-xl bg-black border border-neutral-800 shadow-2xl text-[11px] text-neutral-200">
          <Check className="w-3.5 h-3.5 shrink-0 text-emerald-400" />
          <span className="truncate">{lastResult.text}</span>
        </div>
      )}
    </div>
  );
};
