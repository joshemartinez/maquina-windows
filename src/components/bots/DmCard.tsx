import React, { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Loader2, Trash2, UserPlus } from "lucide-react";
import { Field, Select, TextInput } from "../ui/kit";
import { useTeamStore } from "../../store/useTeamStore";
import { toast } from "../../lib/toast";
import { ConnectionCard } from "./ConnectionCard";
import { CONNECTION_SETUPS, type Platform } from "./connectionSetups";
import { WechatLogin } from "./WechatLogin";

const errText = (e: unknown) => String(e).replace(/^Error:\s*/, "");
const selectCls = "h-8 w-full rounded-md border border-neutral-800 bg-neutral-950 px-2.5 text-xs text-white hover:border-neutral-600";

interface DmStatus {
  enabled: boolean;
  agent: string;
  people: { id: string; name: string }[];
  hasToken: boolean;
  connected: boolean;
  botName: string | null;
  error: string | null;
  connection?: { endpoint: string; account: string; options?:Record<string,string> };
  localWebhookUrl?: string | null;
}


/** Discord or Slack: the bots answer paired people in direct messages, which Maquina reads every few seconds. */
export const DmCard: React.FC<{ platform: Platform }> = ({ platform }) => {
  const agents = useTeamStore((s) => s.agents);
  const [status, setStatus] = useState<DmStatus | null>(null);
  const [token, setToken] = useState("");
  const [agent, setAgent] = useState("");
  const [user, setUser] = useState("");
  const [endpoint, setEndpoint] = useState<string | null>(null);
  const [account, setAccount] = useState<string | null>(null);
  const [options,setOptions]=useState<Record<string,string>>({});
  const [secrets,setSecrets]=useState<Record<string,string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const setup = CONNECTION_SETUPS[platform];
  const connection = { endpoint: endpoint ?? (status?.connection?.endpoint || setup.defaultEndpoint || ""), account: account ?? status?.connection?.account ?? "", options:{...status?.connection?.options,...options} };
  const secretChanged=Object.values(secrets).some(Boolean);
  const credential=setup.secretFields ? (secretChanged?JSON.stringify(secrets):"") : token;
  const credentialsComplete=setup.secretFields ? setup.secretFields.every(field=>!!secrets[field.key]?.trim()) : !!token.trim();

  useEffect(() => {
    let alive = true;
    const load = () =>
      void invoke<DmStatus>("team_dm_status", { platform })
        .then((s) => {
          if (!alive) return;
          setStatus(s);
          setAgent((a) => a || s.agent);
        })
        .catch((e) => setError(errText(e)));
    load();
    const off = listen("team-messaging-changed", load);
    const offErrors=listen<{platform:string;error:string}>("team-messaging-error",event=>{if(alive && event.payload.platform===platform){setError(event.payload.error);toast(event.payload.error,"error");}});
    return () => {
      alive = false;
      void off.then((f) => f());
      void offErrors.then(f=>f());
    };
  }, [platform]);

  const run = async (f: () => Promise<DmStatus | void>) => {
    setBusy(true);
    setError(null);
    try {
      const s = await f();
      if (s) setStatus(s);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const save = (enabled: boolean) =>
    run(async () => {
      const s = await invoke<DmStatus>("team_dm_save", { platform, token: enabled ? credential || null : null, agent: agent || status?.agent || "director", enabled, connection: enabled && setup.endpoint ? { endpoint: connection.endpoint.trim(), account: connection.account.trim(), options:connection.options } : null });
      setToken("");
      setSecrets({});
      return s;
    });

  return (
    <ConnectionCard name={setup.title} icon={setup.icon} status={status} identity={status?.botName} error={error} transportHint={setup.transportHint}>
      {status && <>
      {!status.hasToken && (
        <ol className="list-decimal space-y-0.5 pl-5 text-[11.5px] leading-relaxed text-neutral-400">
          {setup.steps.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ol>
      )}
      {setup.note && <p className="text-[11.5px] leading-relaxed text-neutral-400">{setup.note}</p>}
      {platform==="wechat" && <WechatLogin onCredentials={credentials=>{setToken(credentials.token);setAccount(credentials.account);setEndpoint(credentials.endpoint);if(credentials.user)setUser(credentials.user);}}/>}
      {setup.endpoint && <Field label="Servidor"><TextInput type="url" value={connection.endpoint} onChange={e => setEndpoint(e.target.value)} placeholder={setup.endpoint} aria-label="Servidor" autoComplete="off" /></Field>}
      {setup.account && <Field label={setup.accountLabel ?? "Cuenta del bot"} hint={setup.accountHint}><TextInput value={connection.account} onChange={e => setAccount(e.target.value)} aria-label={setup.accountLabel ?? "Cuenta del bot"} autoComplete="off" /></Field>}
      {setup.optionFields?.map(field=><Field key={field.key} label={field.label}><TextInput value={connection.options[field.key]??""} onChange={e=>setOptions(values=>({...values,[field.key]:e.target.value}))} placeholder={field.placeholder} aria-label={field.label} autoComplete="off"/></Field>)}
      {setup.secretFields ? <div className="space-y-3">
        {setup.secretFields.map(field=><Field key={field.key} label={field.label}>{field.multiline?<textarea value={secrets[field.key]??""} onChange={e=>setSecrets(values=>({...values,[field.key]:e.target.value}))} placeholder={status.hasToken?"Guardado":"-----BEGIN PRIVATE KEY-----"} aria-label={field.label} autoComplete="off" spellCheck={false} rows={3} className="w-full rounded-lg border border-neutral-800 bg-neutral-900 px-2.5 py-2 font-mono text-xs"/>:<TextInput type="password" value={secrets[field.key]??""} onChange={e=>setSecrets(values=>({...values,[field.key]:e.target.value}))} placeholder={status.hasToken?"Guardado":""} aria-label={field.label} autoComplete="off"/>}</Field>)}
        <p className="text-[11px] text-neutral-500">Las credenciales se guardan en el almacén del sistema. Para cambiarlas, completa todos los campos.</p>
      </div> : <Field label={setup.token} hint={status.hasToken ? "Guardado en el almacén de credenciales de Windows. Escribe uno nuevo solo para cambiarlo." : "Se guarda en el almacén de credenciales de Windows, no en un archivo"}>
        <TextInput type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder={status.hasToken ? "••••••••" : ""} autoComplete="off" />
      </Field>}
      {status.localWebhookUrl && <Field label="Receptor local del webhook" hint="Configura tu dominio HTTPS o túnel para dirigir esta ruta al receptor local. No expongas otros puertos de Maquina."><TextInput value={status.localWebhookUrl} readOnly aria-label="Receptor local del webhook" className="font-mono" onFocus={e=>e.target.select()}/></Field>}
      <Field label="Bot que contesta">
        <Select className={selectCls} value={agent || status.agent} onChange={(e) => setAgent(e.target.value)} aria-label="Bot que contesta" options={agents.map((a) => ({ value: a.id, label: a.name, text: a.name }))} />
      </Field>
      {error && <p className="text-xs leading-relaxed text-red-400 break-words">{error}</p>}
      {status.enabled && status.error && !error && <p className="text-[11.5px] text-red-300 break-words">{status.error}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" disabled={busy || (!setup.credentialOptional && !status.hasToken && !credentialsComplete) || (secretChanged && !credentialsComplete) || (!!setup.endpoint && !connection.endpoint.trim()) || (!!setup.account && !connection.account.trim()) || !!setup.optionFields?.some(field=>field.required && !connection.options[field.key]?.trim())} onClick={() => void save(true)} className="flex h-8 items-center gap-2 rounded-md bg-white px-3 text-xs font-medium text-black hover:bg-neutral-200 disabled:opacity-50 cursor-pointer">
          {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          {status.enabled ? "Guardar" : "Guardar y conectar"}
        </button>
        {status.enabled && (
          <button type="button" disabled={busy} onClick={() => void save(false)} className="h-8 rounded-md border border-neutral-800 px-3 text-xs text-neutral-300 hover:bg-neutral-900 cursor-pointer">
            Apagar
          </button>
        )}
        {status.hasToken && (
          <button type="button" onClick={() => void run(() => invoke("team_dm_disconnect", { platform }))} className="h-8 rounded-md border border-neutral-800 px-3 text-xs text-red-300 hover:bg-red-500/10 cursor-pointer">
            Olvidar el token
          </button>
        )}
      </div>
      <div className="space-y-2 border-t border-neutral-800 pt-3">
        <Field label="Quién puede escribirle" hint={setup.idHint}>
          <div className="flex gap-2">
            <TextInput value={user} onChange={(e) => setUser(e.target.value)} placeholder={setup.idPlaceholder} className="font-mono" aria-label="ID de usuario" />
            <button
              type="button"
              disabled={busy || !status.enabled || !user.trim()}
              onClick={() =>
                void run(async () => {
                  const s = await invoke<DmStatus>("team_dm_add", { platform, user: user.trim() });
                  setUser("");
                  toast("Vinculado: te ha escrito por mensaje directo");
                  return s;
                })
              }
              className="flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-neutral-800 px-2.5 text-[11.5px] text-neutral-300 hover:bg-neutral-900 disabled:opacity-40 cursor-pointer"
            >
              <UserPlus className="h-3.5 w-3.5" /> Añadir
            </button>
          </div>
        </Field>
        {status.people.length === 0 ? (
          <p className="text-[11.5px] text-neutral-500">Nadie todavía. Solo lee los mensajes directos de las personas que añadas.</p>
        ) : (
          <ul className="space-y-1">
            {status.people.map((p) => (
              <li key={p.id} className="flex items-center gap-2 rounded-md border border-neutral-800 px-2.5 py-1.5 text-[12px] text-neutral-200">
                <span className="flex-1">{p.name}</span>
                <span className="font-mono text-[10.5px] text-neutral-500">{p.id}</span>
                <button type="button" onClick={() => void run(() => invoke("team_dm_remove", { platform, user: p.id }))} aria-label={`Quitar a ${p.name}`} className="text-neutral-500 hover:text-red-300 cursor-pointer">
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </li>
            ))}
          </ul>
        )}
        <p className="text-[10.5px] text-neutral-500">Escríbele por mensaje directo. /nuevo empieza una conversación nueva, /detener para lo que esté haciendo. Lee los mensajes cada pocos segundos.</p>
      </div>
      </>}
    </ConnectionCard>
  );
};
