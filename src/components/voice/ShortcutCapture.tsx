import React, { useEffect, useRef, useState } from "react";
import { Keyboard } from "lucide-react";
import { useVoiceStore } from "../../store/useVoiceStore";
import { Kbd } from "./ui";

const NAMED_KEYS: Record<string, string> = {
  Space: "Space",
  Enter: "Enter",
  Tab: "Tab",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
};

function keyFromCode(code: string): string | null {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code;
  return NAMED_KEYS[code] ?? null;
}

/** Builds the accelerator string understood by the native shortcut registry, e.g. "Ctrl+Shift+Space". */
export function comboFromEvent(e: KeyboardEvent): string | null {
  const key = keyFromCode(e.code);
  if (!key) return null;
  const mods: string[] = [];
  if (e.ctrlKey) mods.push("Ctrl");
  if (e.altKey) mods.push("Alt");
  if (e.shiftKey) mods.push("Shift");
  if (e.metaKey) mods.push("Super");
  // a bare letter would hijack typing everywhere: require a modifier unless it is an F-key
  if (mods.length === 0 && !/^F\d+$/.test(key)) return null;
  return [...mods, key].join("+");
}

export const ShortcutCapture: React.FC<{
  value: string;
  /** `resume`: the global shortcut was active before capturing and must be left enabled afterwards. */
  onChange: (combo: string, resume: boolean) => Promise<string | null>;
}> = ({ value, onChange }) => {
  const [capturing, setCapturing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const resumeShortcut = useRef(false);
  // latest callback without re-running the capture effect (which would toggle the global shortcut again)
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  // While capturing, the current global shortcut is released so pressing it again is read as input
  // instead of starting a recording.
  useEffect(() => {
    if (!capturing) return;
    const store = useVoiceStore.getState();
    resumeShortcut.current = store.settings.shortcut_enabled;
    if (resumeShortcut.current) void store.updateSettings({ shortcut_enabled: false });

    const onKeyDown = async (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") {
        setCapturing(false);
        return;
      }
      if (["Control", "Shift", "Alt", "Meta"].includes(e.key)) return;
      const combo = comboFromEvent(e);
      if (!combo) {
        setHint("Usa una letra, número o tecla F con Ctrl / Alt / Shift");
        return;
      }
      setHint(null);
      // the new combination is saved together with re-enabling, so the cleanup below must not do it too
      const resume = resumeShortcut.current;
      resumeShortcut.current = false;
      setCapturing(false);
      const failure = await onChangeRef.current(combo, resume);
      if (failure && resume) {
        await useVoiceStore.getState().updateSettings({ shortcut_enabled: true });
      }
      setError(failure);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      if (resumeShortcut.current) {
        void useVoiceStore.getState().updateSettings({ shortcut_enabled: true });
      }
    };
  }, [capturing]);

  return (
    <div className="flex flex-col items-end gap-1">
      <button
        type="button"
        onClick={() => {
          setError(null);
          setHint(null);
          setCapturing((c) => !c);
        }}
        className={`flex items-center gap-2 px-2.5 py-1.5 rounded-lg border text-[11px] transition cursor-pointer ${
          capturing
            ? "border-white bg-neutral-900 text-white font-semibold animate-pulse"
            : "border-neutral-800 hover:border-neutral-500 bg-black text-white"
        }`}
        title="Clic y pulsa la nueva combinación (Esc para cancelar)"
      >
        <Keyboard className="w-3.5 h-3.5" />
        {capturing ? "Pulsa la combinación…" : <Kbd combo={value} />}
      </button>
      {hint && <span className="text-[10px] text-neutral-400">{hint}</span>}
      {error && <span className="text-[10px] text-red-400 max-w-[260px] text-right">{error}</span>}
    </div>
  );
};
