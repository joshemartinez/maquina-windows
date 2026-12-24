import React, { useState } from "react";
import { ArrowLeft, Pencil, Plus, Server, Trash2, Wrench } from "lucide-react";
import { SshConfigImport, SshTools } from "./SshTools";
import { AnchoredPopover } from "../ui/kit";
import { sshShell, useSshStore, validateSsh, type SshConnection } from "../../store/useSshStore";
import { openShellTerminal } from "../../lib/launchAgents";

interface Props {
  anchor: DOMRect | null;
  onClose: () => void;
  /** Start on the new-connection form instead of the list */
  adding?: boolean;
  placement?: "above" | "below";
  /** What choosing a connection does; by default it opens a new terminal on it */
  onPick?: (connection: SshConnection) => void;
}

interface Form {
  /** null = a new connection */
  id: string | null;
  name: string;
  user: string;
  host: string;
  port: string;
  identity: string;
  /** Typed password; empty keeps the saved one */
  password: string;
  hadPassword: boolean;
  removePassword: boolean;
}

const EMPTY: Form = { id: null, name: "", user: "", host: "", port: "", identity: "", password: "", hadPassword: false, removePassword: false };

export function connectSsh(c: SshConnection) {
  openShellTerminal(c.name, sshShell(c));
}

const FIELD =
  "h-8 w-full rounded-lg border border-neutral-800 bg-neutral-950 px-2.5 text-xs text-white placeholder:text-neutral-600 focus:border-neutral-500 focus:outline-none";

/** Saved SSH connections: click one to open a terminal on it, or add, edit and delete them. */
export const SshManager: React.FC<Props> = ({ anchor, onClose, adding = false, placement = "above", onPick }) => {
  const connections = useSshStore((s) => s.connections);
  const add = useSshStore((s) => s.add);
  const update = useSshStore((s) => s.update);
  const remove = useSshStore((s) => s.remove);
  const [form, setForm] = useState<Form | null>(adding ? EMPTY : null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tools, setTools] = useState<SshConnection | null>(null);

  const open = (c: SshConnection) => {
    (onPick ?? connectSsh)(c);
    onClose();
  };

  const edit = (c: SshConnection) => {
    setError(null);
    setForm({
      id: c.id,
      name: c.name,
      user: c.user ?? "",
      host: c.host,
      port: c.port ? String(c.port) : "",
      identity: c.identity ?? "",
      password: "",
      hadPassword: !!c.hasPassword,
      removePassword: false,
    });
  };

  const draftOf = (f: Form) => ({
    name: f.name,
    user: f.user,
    host: f.host,
    port: f.port.trim() ? Number(f.port) : undefined,
    identity: f.identity,
  });

  const save = (connect: boolean) => {
    if (!form) return;
    const draft = draftOf(form);
    const problem = validateSsh(draft);
    if (problem) {
      setError(problem);
      return;
    }
    const password = form.removePassword ? null : form.password || undefined;
    if (form.id) update(form.id, draft, password);
    else {
      const created = add(draft, password);
      if (connect) return open(created);
    }
    setError(null);
    setForm(null);
  };

  const set = (patch: Partial<Form>) => {
    setError(null);
    setForm((f) => (f ? { ...f, ...patch } : f));
  };

  if (tools) {
    return (
      <AnchoredPopover anchor={anchor} label={"Herramientas SSH"} onClose={onClose} placement={placement} width={340}>
        <SshTools connection={tools} onBack={() => setTools(null)} onDone={onClose} />
      </AnchoredPopover>
    );
  }

  if (form) {
    return (
      <AnchoredPopover
        anchor={anchor}
        label={form.id ? "Editar conexión SSH" : "Nueva conexión SSH"}
        onClose={onClose}
        placement={placement}
        width={320}
        onSubmit={(e) => {
          e.preventDefault();
          save(false);
        }}
      >
        <div className="flex items-center gap-2">
          {connections.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setError(null);
                setForm(null);
              }}
              aria-label="Volver a la lista"
              className="flex h-6 w-6 items-center justify-center rounded-md text-neutral-500 hover:bg-neutral-900 hover:text-white cursor-pointer"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
            </button>
          )}
          <p className="text-sm font-medium text-white">{form.id ? "Editar conexión" : "Nueva conexión SSH"}</p>
        </div>

        <label className="block space-y-1">
          <span className="text-[11px] text-neutral-500">Nombre</span>
          <input autoFocus value={form.name} onChange={(e) => set({ name: e.target.value })} placeholder="Servidor de pruebas" className={FIELD} />
        </label>
        <div className="flex gap-2">
          <label className="block w-[110px] space-y-1">
            <span className="text-[11px] text-neutral-500">Usuario</span>
            <input
              value={form.user}
              onChange={(e) => set({ user: e.target.value })}
              placeholder="root"
              spellCheck={false}
              autoComplete="off"
              className={`${FIELD} font-mono`}
            />
          </label>
          <label className="block min-w-0 flex-1 space-y-1">
            <span className="text-[11px] text-neutral-500">Dirección</span>
            <input
              value={form.host}
              onChange={(e) => set({ host: e.target.value })}
              placeholder="192.168.1.20 o mi-servidor.com"
              spellCheck={false}
              autoComplete="off"
              className={`${FIELD} font-mono`}
            />
          </label>
        </div>
        <div className="flex gap-2">
          <label className="block w-[110px] space-y-1">
            <span className="text-[11px] text-neutral-500">Puerto</span>
            <input
              value={form.port}
              onChange={(e) => set({ port: e.target.value.replace(/\D/g, "").slice(0, 5) })}
              placeholder="22"
              inputMode="numeric"
              className={`${FIELD} font-mono`}
            />
          </label>
          <label className="block min-w-0 flex-1 space-y-1">
            <span className="flex items-baseline justify-between text-[11px] text-neutral-500">
              Contraseña
              {form.hadPassword && !form.removePassword && !form.password && (
                <button type="button" onClick={() => set({ removePassword: true })} className="text-neutral-600 hover:text-red-400 cursor-pointer">
                  Quitar
                </button>
              )}
            </span>
            <input
              type="password"
              value={form.password}
              onChange={(e) => set({ password: e.target.value, removePassword: false })}
              placeholder={form.removePassword ? "se quitará al guardar" : form.hadPassword ? "guardada · vacío = conservar" : "opcional"}
              autoComplete="new-password"
              className={FIELD}
            />
          </label>
        </div>
        <label className="block space-y-1">
          <span className="text-[11px] text-neutral-500">Clave privada (opcional)</span>
          <input
            value={form.identity}
            onChange={(e) => set({ identity: e.target.value })}
            placeholder="C:/Users/tú/.ssh/id_ed25519"
            spellCheck={false}
            className={`${FIELD} font-mono`}
          />
        </label>
        <p className="text-[11px] leading-relaxed text-neutral-600">
          Usa el ssh.exe de Windows con tus claves y tu archivo ~/.ssh/config. La contraseña se guarda en el Administrador de credenciales de Windows y se escribe sola cuando el servidor la pide. La dirección también puede ser un alias de ese archivo.
        </p>

        {error && <p className="text-[11px] leading-relaxed text-red-400">{error}</p>}

        <div className="flex justify-end gap-2">
          <button
            type="submit"
            className="h-8 rounded-lg border border-neutral-800 px-3 text-xs text-neutral-300 hover:bg-neutral-900 hover:text-white cursor-pointer"
          >
            Guardar
          </button>
          {!form.id && (
            <button
              type="button"
              onClick={() => save(true)}
              className="h-8 rounded-lg bg-white px-3 text-xs font-medium text-black hover:bg-neutral-200 cursor-pointer"
            >
              Guardar y conectar
            </button>
          )}
        </div>
      </AnchoredPopover>
    );
  }

  return (
    <AnchoredPopover anchor={anchor} label="Conexiones SSH" onClose={onClose} placement={placement} width={320}>
      <div className="flex items-baseline justify-between">
        <p className="text-sm font-medium text-white">Conexiones SSH</p>
        <p className="text-[11px] text-neutral-500">clic para conectar</p>
      </div>

      <div className="-mx-1 flex flex-col">
        {connections.map((c) => (
          <div key={c.id} className="group flex h-10 items-center gap-1 rounded-lg px-1 hover:bg-neutral-900">
            {confirming === c.id ? (
              <>
                <span className="flex-1 truncate px-1.5 text-xs text-neutral-300">{`¿Eliminar «${c.name}»?`}</span>
                <button
                  type="button"
                  onClick={() => {
                    remove(c.id);
                    setConfirming(null);
                  }}
                  className="h-7 rounded-md px-2 text-[11px] text-red-400 hover:bg-neutral-800 cursor-pointer"
                >
                  Eliminar
                </button>
                <button
                  type="button"
                  onClick={() => setConfirming(null)}
                  className="h-7 rounded-md px-2 text-[11px] text-neutral-400 hover:bg-neutral-800 hover:text-white cursor-pointer"
                >
                  Cancelar
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => open(c)}
                  title={`Abrir una terminal en ${c.host}`}
                  className="flex h-full min-w-0 flex-1 items-center gap-3 rounded-md px-1.5 text-left cursor-pointer"
                >
                  <Server className="h-4 w-4 shrink-0 text-neutral-500" strokeWidth={1.7} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-xs text-neutral-200">{c.name}</span>
                    <span className="block truncate font-mono text-[11px] text-neutral-600">
                      {c.user ? `${c.user}@` : ""}
                      {c.host}
                      {c.port ? `:${c.port}` : ""}
                    </span>
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => setTools(c)}
                  aria-label={`Túnel, archivos y clave de ${c.name}`}
                  title="Túnel, copiar archivos, instalar clave"
                  className="flex h-7 w-7 items-center justify-center rounded-md text-neutral-600 hover:bg-neutral-800 hover:text-white cursor-pointer"
                >
                  <Wrench className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => edit(c)}
                  aria-label={`Editar ${c.name}`}
                  title="Editar"
                  className="flex h-7 w-7 items-center justify-center rounded-md text-neutral-600 hover:bg-neutral-800 hover:text-white cursor-pointer"
                >
                  <Pencil className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setConfirming(c.id)}
                  aria-label={`Eliminar ${c.name}`}
                  title="Eliminar"
                  className="flex h-7 w-7 items-center justify-center rounded-md text-neutral-600 hover:bg-neutral-800 hover:text-red-400 cursor-pointer"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </>
            )}
          </div>
        ))}
      </div>

      <SshConfigImport />

      <button
        type="button"
        onClick={() => {
          setError(null);
          setForm(EMPTY);
        }}
        className="flex h-9 w-full items-center justify-center gap-2 rounded-lg border border-neutral-800 text-xs text-neutral-300 hover:bg-neutral-900 hover:text-white cursor-pointer"
      >
        <Plus className="h-3.5 w-3.5" />
        Añadir conexión
      </button>
    </AnchoredPopover>
  );
};
