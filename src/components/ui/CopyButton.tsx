import React, { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { copyText } from "../../lib/clipboard";

/** A small "copy this text" button: shows a tick for a moment when it worked */
export const CopyButton: React.FC<{ text: string; label?: string; className?: string }> = ({ text, label = "Copiar", className = "" }) => {
  const [state, setState] = useState<"idle" | "done" | "failed">("idle");
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  return (
    <button
      type="button"
      title={state === "done" ? "Copiado" : state === "failed" ? "No se pudo copiar" : label}
      aria-label={label}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={async (e) => {
        e.stopPropagation();
        setState((await copyText(text)) ? "done" : "failed");
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setState("idle"), 1600);
      }}
      className={`flex h-5 w-5 shrink-0 items-center justify-center rounded text-neutral-600 hover:bg-neutral-800 hover:text-neutral-200 cursor-pointer ${state === "done" ? "!text-emerald-400" : ""} ${state === "failed" ? "!text-red-400" : ""} ${className}`}
    >
      {state === "done" ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
    </button>
  );
};
