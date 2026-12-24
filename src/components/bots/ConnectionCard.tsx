import React, { useEffect, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import { Modal } from "../ui/kit";
import "./connections.css";

interface Props {
  name: string;
  icon: string;
  status: { enabled: boolean; connected: boolean; error: string | null } | null;
  identity?: string | null;
  error?: string | null;
  children: React.ReactNode;
  transportHint?: string;
  onOpenChange?: (open:boolean)=>void;
}

/** A quiet app overview; connection instructions and controls live in its dialog. */
export function ConnectionCard({ name, icon, status, identity, error, children, transportHint, onOpenChange }: Props) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const details = useRef<HTMLDivElement>(null);
  const failed = !!error || !!(status?.enabled && status.error);
  const connected = !!(status?.enabled && status.connected && !failed);
  const label = failed ? "Sin conexión" : !status ? "Cargando…" : connected ? "Conectado" : status.enabled ? "Conectando…" : "Sin conectar";

  useEffect(() => {
    if (!open) return;
    const dialog = details.current?.closest<HTMLElement>('[role="dialog"]');
    if (!dialog) return;
    const focusable = () => Array.from(dialog.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), [tabindex="0"]')).filter(el => el.getClientRects().length > 0);
    focusable()[0]?.focus();
    const trap = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      const items = focusable();
      const first = items[0], last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    dialog.addEventListener("keydown", trap);
    return () => { dialog.removeEventListener("keydown", trap); trigger.current?.focus(); };
  }, [open]);

  const state = <span className={`connection-state${failed ? " is-error" : connected ? " is-connected" : ""}`}><i aria-hidden="true" />{label}</span>;
  const close=()=>{setOpen(false);onOpenChange?.(false);};
  return <>
    <button ref={trigger} type="button" className="connection-card" aria-label={`Configurar ${name}`} aria-haspopup="dialog" onClick={() => {setOpen(true);onOpenChange?.(true);}}>
      <img src={icon} alt="" className={`connection-card-icon${name === "IRC" ? " is-irc" : ""}`} />
      <span className="connection-card-copy"><span className="connection-card-name">{name}</span>{state}</span>
      <ChevronRight aria-hidden="true" className="connection-card-chevron" />
    </button>
    {open && <Modal title={name} width="max-w-lg" onClose={close}>
      <div ref={details} className="connection-details space-y-4">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">{state}{connected && identity && <span className="break-all text-xs text-neutral-400">{identity}</span>}</div>
        <p className="text-[12px] leading-relaxed text-neutral-400">{transportHint ?? `Maquina debe estar abierta en este ordenador para recibir mensajes. No necesitas abrir puertos. Los mensajes pasan por los servidores de ${name}.`}</p>
        {!status && error && <p role="alert" className="break-words text-xs text-red-400">{error}</p>}
        {children}
      </div>
    </Modal>}
  </>;
}
