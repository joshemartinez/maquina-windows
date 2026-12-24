import React, { useEffect, useRef, useState } from "react";
import { ArrowUp, History, Play, Terminal } from "lucide-react";
import { IconButton } from "../ui/kit";
import { t } from "../../lib/i18n";
import type { ShellInputPhase } from "../../lib/terminalShellIntegration";

interface Props {
  phase: ShellInputPhase;
  onSubmit: (command: string) => void;
  disabled?: boolean;
  draftCommand?: { command: string; nonce: number };
}

/** This editor is available only after an integrated shell confirms its prompt. */
export function CommandComposer({ phase, onSubmit, disabled = false, draftCommand }: Props) {
  const [value, setValue] = useState("");
  const [history, setHistory] = useState<string[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const draft = useRef("");
  const input = useRef<HTMLTextAreaElement>(null);
  const available = phase === "prompt" && !disabled;
  useEffect(() => {
    if (!draftCommand) return;
    setValue(draftCommand.command);
    setHistoryIndex(-1);
    input.current?.focus();
  }, [draftCommand]);

  useEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(160, Math.max(36, el.scrollHeight))}px`;
  }, [value, available]);

  const submit = () => {
    if (!available || !value.trim()) return;
    onSubmit(value);
    setHistory((items) => [value, ...items.filter((entry) => entry !== value)].slice(0, 50));
    setValue("");
    setHistoryIndex(-1);
    setHistoryOpen(false);
    draft.current = "";
  };

  if (!available) return null;

  return <div className="shrink-0 border-t px-3 py-2" style={{ background: "var(--card)", borderColor: "var(--border)", color: "var(--foreground)" }}>
    {historyOpen && <div className="max-h-36 overflow-auto mb-2 rounded border" style={{ borderColor: "var(--border)" }}>
      {history.length === 0 ? <div className="px-3 py-2 text-xs" style={{ color: "var(--muted-foreground)" }}>{t("Aún no hay comandos")}</div> : history.map((command, index) =>
        <button key={index} type="button" className="block w-full text-left px-3 py-2 text-xs font-mono truncate hover:opacity-70" onClick={() => { setValue(command); setHistoryOpen(false); setHistoryIndex(-1); input.current?.focus(); }}>{command}</button>)}
    </div>}
    <div className="flex items-start gap-2">
      <Terminal size={15} className="mt-2.5 shrink-0" style={{ color: "var(--primary)" }} />
      <textarea ref={input} value={value} rows={1} spellCheck={false} aria-label={t("Escribir comando")}
        placeholder={t("Escribe un comando · Enter para ejecutar · Mayús+Enter para otra línea")}
        onChange={(event) => { setValue(event.target.value); setHistoryIndex(-1); }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); event.stopPropagation(); submit(); }
          else if (event.key === "Escape") { setHistoryOpen(false); event.stopPropagation(); }
          else if (event.key === "ArrowUp" && !value.includes("\n") && input.current?.selectionStart === 0 && history.length) {
            event.preventDefault();
            if (historyIndex === -1) draft.current = value;
            const next = Math.min(history.length - 1, historyIndex + 1);
            setHistoryIndex(next); setValue(history[next]);
          } else if (event.key === "ArrowDown" && historyIndex >= 0) {
            event.preventDefault(); const next = historyIndex - 1; setHistoryIndex(next); setValue(next < 0 ? draft.current : history[next]);
          }
        }}
        className="min-w-0 flex-1 resize-none bg-transparent py-2 text-xs font-mono outline-none" style={{ color: "var(--foreground)" }} />
      <IconButton active={historyOpen} onClick={() => setHistoryOpen((open) => !open)} title={t("Historial de comandos")} aria-label={t("Historial de comandos")}><History size={14} /></IconButton>
      <IconButton onClick={submit} disabled={!value.trim()} title={t("Ejecutar comando")} aria-label={t("Ejecutar comando")}><Play size={14} /></IconButton>
    </div>
    <div className="flex items-center gap-1 ml-6 text-[10px]" style={{ color: "var(--muted-foreground)" }}><ArrowUp size={10} />{t("Historial · Mayús+Enter para otra línea")}</div>
  </div>;
}
