import React, { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Link2, Loader2, ShieldCheck, Trash2, Search } from "lucide-react";
import telegramIcon from "../../assets/connections/telegram.svg";
import { Field, Select, TextInput } from "../ui/kit";
import { useTeamStore } from "../../store/useTeamStore";
import { DmCard } from "./DmCard";
import { ConnectionCard } from "./ConnectionCard";
import { CONNECTION_SETUPS, type Platform } from "./connectionSetups";
import { toast } from "../../lib/toast";

const errText = (e: unknown) => String(e).replace(/^Error:\s*/, "");
const selectCls = "h-8 w-full rounded-md border border-neutral-800 bg-neutral-950 px-2.5 text-xs text-white hover:border-neutral-600";

interface Status {
  enabled: boolean;
  agent: string;
  allowed: { id: number; name: string }[];
  hasToken: boolean;
  connected: boolean;
  botUsername: string | null;
  error: string | null;
  pairingCode: string | null;
  pairingExpires: number | null;
}

const api = {
  status: () => invoke<Status>("team_messaging_status"),
  save: (token: string | null, agent: string, enabled: boolean) => invoke<Status>("team_messaging_save", { token, agent, enabled }),
  pair: () => invoke<string>("team_messaging_pair"),
  forget: (person: number) => invoke<void>("team_messaging_forget", { person }),
  disconnect: () => invoke<void>("team_messaging_disconnect"),
};

/** Talk to the bots from other apps: Telegram for now. */
export const ConnectionsPage: React.FC = () => {
  const agents = useTeamStore((s) => s.agents);
  const [status, setStatus] = useState<Status | null>(null);
  const [token, setToken] = useState("");
  const [agent, setAgent] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query,setQuery]=useState("");
  const matches=(name:string)=>name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());

  useEffect(() => {
    let alive = true;
    const load = () =>
      void api
        .status()
        .then((s) => {
          if (!alive) return;
          setStatus(s);
          setAgent((a) => a || s.agent);
        })
        .catch((e) => setError(errText(e)));
    load();
    const off = listen("team-messaging-changed", load);
    return () => {
      alive = false;
      void off.then((f) => f());
    };
  }, []);

  const save = async (enabled: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const s = await api.save(token.trim() || null, agent || status?.agent || "director", enabled);
      setStatus(s);
      setToken("");
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-3xl space-y-6 p-4 sm:p-6">
        <p className="text-[12px] leading-relaxed text-neutral-400">
          Habla con tus bots desde tus apps. Elige una para configurar su conexión.
        </p>
        <label className="flex items-center gap-2 rounded-lg border border-neutral-800 px-3 py-2"><Search className="h-3.5 w-3.5 text-neutral-500"/><input value={query} onChange={e=>setQuery(e.target.value)} aria-label="Buscar aplicaciones" placeholder="Buscar aplicaciones…" className="w-full bg-transparent text-xs outline-none"/></label>
        <div className="connections-grid">
        {matches("Telegram") && <>
        <ConnectionCard name="Telegram" icon={telegramIcon} status={status} identity={status?.botUsername ? `@${status.botUsername}` : null} error={error}>
          {status && <>
          {!status.hasToken && (
            <ol className="list-decimal space-y-0.5 pl-5 text-[11.5px] leading-relaxed text-neutral-400">
              <li>En Telegram, abre @BotFather y envía /newbot. Elige un nombre.</li>
              <li>Copia el token que te da (123456789:ABC…) y pégalo aquí.</li>
              <li>Guarda, pulsa «Vincular» y envía el código a tu bot.</li>
            </ol>
          )}
          <Field label="Token del bot" hint={status.hasToken ? "Guardado en el almacén de credenciales de Windows. Escribe uno nuevo solo para cambiarlo." : "Se guarda en el almacén de credenciales de Windows, no en un archivo"}>
            <TextInput type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder={status.hasToken ? "••••••••" : "123456789:ABC…"} autoComplete="off" />
          </Field>
          <Field label="Bot que contesta" hint="Recibe cada conversación de Telegram en un hilo propio; puede pasar trabajo a otros bots o canales">
            <Select className={selectCls} value={agent || status.agent} onChange={(e) => setAgent(e.target.value)} aria-label="Bot que contesta" options={agents.map((a) => ({ value: a.id, label: a.name, text: a.name }))} />
          </Field>
          {error && <p className="text-xs leading-relaxed text-red-400 break-words">{error}</p>}
          {status.enabled && status.error && !error && <p className="text-[11.5px] text-red-300 break-words">{status.error}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" disabled={busy || (!status.hasToken && !token.trim())} onClick={() => void save(true)} className="flex h-8 items-center gap-2 rounded-md bg-white px-3 text-xs font-medium text-black hover:bg-neutral-200 disabled:opacity-50 cursor-pointer">
              {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {status.enabled ? "Guardar" : "Guardar y conectar"}
            </button>
            {status.enabled && (
              <button type="button" disabled={busy} onClick={() => void save(false)} className="h-8 rounded-md border border-neutral-800 px-3 text-xs text-neutral-300 hover:bg-neutral-900 cursor-pointer">
                Apagar
              </button>
            )}
            {status.hasToken && (
              <button type="button" onClick={() => void api.disconnect().catch((e) => toast(errText(e), "error"))} className="h-8 rounded-md border border-neutral-800 px-3 text-xs text-red-300 hover:bg-red-500/10 cursor-pointer">
                Olvidar el token
              </button>
            )}
          </div>

          <div className="space-y-2 border-t border-neutral-800 pt-3">
            <div className="flex items-center gap-2">
              <ShieldCheck className="h-3.5 w-3.5 text-neutral-500" />
              <span className="flex-1 text-[12px] text-neutral-300">Quién puede escribirle</span>
              <button type="button" disabled={!status.enabled} onClick={() => void api.pair().catch((e) => toast(errText(e), "error"))} className="flex h-7 items-center gap-1.5 rounded-md border border-neutral-800 px-2.5 text-[11.5px] text-neutral-300 hover:bg-neutral-900 disabled:opacity-40 cursor-pointer">
                <Link2 className="h-3.5 w-3.5" /> Vincular
              </button>
            </div>
            {status.pairingCode && (
              <p className="rounded-lg bg-neutral-900 px-3 py-2 text-[12px] text-neutral-300">
                Envía este código a tu bot en Telegram (vale 10 minutos y una sola vez): <span className="font-mono text-[15px] tracking-widest text-white">{status.pairingCode}</span>
              </p>
            )}
            {status.allowed.length === 0 ? (
              <p className="text-[11.5px] text-neutral-500">Nadie todavía. El bot no contesta a quien no esté vinculado.</p>
            ) : (
              <ul className="space-y-1">
                {status.allowed.map((p) => (
                  <li key={p.id} className="flex items-center gap-2 rounded-md border border-neutral-800 px-2.5 py-1.5 text-[12px] text-neutral-200">
                    <span className="flex-1">{p.name}</span>
                    <span className="font-mono text-[10.5px] text-neutral-500">{p.id}</span>
                    <button type="button" onClick={() => void api.forget(p.id).catch((e) => toast(errText(e), "error"))} aria-label={`Quitar a ${p.name}`} className="text-neutral-500 hover:text-red-300 cursor-pointer">
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <p className="text-[10.5px] text-neutral-500">En Telegram: /nuevo empieza una conversación nueva, /detener para lo que esté haciendo. Las preguntas y permisos del bot también llegan allí: tu siguiente mensaje los responde.</p>
          </div>
          </>}
        </ConnectionCard>
        </>}

        {(Object.keys(CONNECTION_SETUPS) as Platform[]).map(platform=><div key={platform} style={{display:matches(CONNECTION_SETUPS[platform].title)?"contents":"none"}}><DmCard platform={platform}/></div>)}
        {!matches("Telegram") && !Object.values(CONNECTION_SETUPS).some(setup=>matches(setup.title)) && <p className="text-xs text-neutral-500">No se encontraron aplicaciones.</p>}
        </div>
      </div>
    </div>
  );
};
