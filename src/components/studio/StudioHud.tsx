import React, { useEffect, useState } from "react";
import { emit } from "@tauri-apps/api/event";
import { Pause, Play, Square } from "lucide-react";
import { studio, type RecordingStatus } from "../../lib/studio/bridge";
import { formatTime } from "./ui";

/** The floating bar of a recording in progress. It lives in its own window, which Windows leaves out of the capture. */
export const StudioHud: React.FC = () => {
  const [status, setStatus] = useState<RecordingStatus | null>(null);

  useEffect(() => {
    document.documentElement.style.background = "transparent";
    document.body.style.background = "transparent";
    let alive = true;
    const tick = async () => {
      try {
        const st = await studio.status();
        if (alive) setStatus(st);
      } catch {
        // the main window is closing the recording
      }
    };
    void tick();
    const id = setInterval(tick, 250);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);

  const paused = status?.paused ?? false;
  const act = (a: "stop" | "pause" | "resume") => void emit("studio-hud-action", a);

  return (
    <div
      data-tauri-drag-region
      className="h-screen w-screen flex items-center gap-1.5 px-2.5 rounded-full bg-neutral-950/95 border border-neutral-700 text-white select-none shadow-2xl"
    >
      <span className={`h-2.5 w-2.5 rounded-full shrink-0 ${paused ? "bg-amber-400" : "bg-red-500 animate-pulse"}`} />
      <span className="text-sm tabular-nums font-medium w-14" data-tauri-drag-region>
        {formatTime((status?.elapsedMs ?? 0) / 1000)}
      </span>
      <span className="text-[11px] text-neutral-500 flex-1 truncate" data-tauri-drag-region>
        {paused ? "En pausa" : "Grabando"}
      </span>
      <button type="button" onClick={() => act(paused ? "resume" : "pause")} title={paused ? "Reanudar" : "Pausar"} aria-label={paused ? "Reanudar" : "Pausar"} className="h-8 w-8 rounded-full flex items-center justify-center bg-neutral-800 hover:bg-neutral-700 cursor-pointer">
        {paused ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
      </button>
      <button type="button" onClick={() => act("stop")} title="Detener y abrir el editor" aria-label="Detener" className="h-8 pl-2.5 pr-3 rounded-full flex items-center gap-1.5 text-xs font-medium bg-red-500 hover:bg-red-400 cursor-pointer">
        <Square className="w-3 h-3 fill-current" /> Detener
      </button>
    </div>
  );
};
