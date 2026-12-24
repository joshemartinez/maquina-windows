import React, { useEffect, useState } from "react";
import { ArrowLeft, ArrowDownToLine, ArrowUpFromLine, KeyRound, Network } from "lucide-react";
import { t } from "../../lib/i18n";
import { IS_LINUX } from "../../lib/platform";
import { openShellTerminal } from "../../lib/launchAgents";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { sshShell, useSshStore, type SshConnection } from "../../store/useSshStore";
import { draftFromConfig, installKeyCommand, keygenCommand, parseSshConfig, scpCommand, tunnelShell, validPort, type ConfigHost } from "../../lib/agentPilot/sshExtras";
import { sshConfigRead, sshPublicKeys, type PublicKey } from "../../lib/agentPilot/api";

const FIELD =
  "h-8 w-full rounded-lg border border-neutral-800 bg-neutral-950 px-2.5 text-xs text-white placeholder:text-neutral-600 focus:border-neutral-500 focus:outline-none font-mono";
const SMALL = "h-8 rounded-lg border border-neutral-800 px-3 text-xs text-neutral-300 hover:bg-neutral-900 hover:text-white cursor-pointer disabled:opacity-40";
const PRIMARY = "h-8 rounded-lg bg-white px-3 text-xs font-medium text-black hover:bg-neutral-200 cursor-pointer disabled:opacity-40";

/** A visible PowerShell terminal running one command (passwords and host-key questions are answered there). */
function runInTerminal(title: string, command: string) {
  useWorkspaceStore.getState().addNode("terminal", { title, config: { shell: "powershell", initCommand: command } });
}

/** Hosts of ~/.ssh/config that are not saved yet. */
export function useConfigHosts(): ConfigHost[] {
  const connections = useSshStore((s) => s.connections);
  const [hosts, setHosts] = useState<ConfigHost[]>([]);
  useEffect(() => {
    let alive = true;
    void sshConfigRead().then((text) => { if (alive && text) setHosts(parseSshConfig(text)); }).catch(() => {});
    return () => { alive = false; };
  }, []);
  const saved = new Set(connections.map((c) => c.host.toLowerCase()));
  return hosts.filter((h) => !saved.has(h.alias.toLowerCase()));
}

/** One-click import of the ~/.ssh/config hosts into the saved connections. */
export const SshConfigImport: React.FC = () => {
  const hosts = useConfigHosts();
  const add = useSshStore((s) => s.add);
  if (!hosts.length) return null;
  return <div className="space-y-1.5">
    <p className="text-[11px] text-neutral-500">{t("En tu ~/.ssh/config")}</p>
    <div className="flex flex-wrap gap-1.5">
      {hosts.slice(0, 12).map((h) => <button key={h.alias} type="button" onClick={() => add(draftFromConfig(h))}
        title={`${h.user ? `${h.user}@` : ""}${h.hostName ?? h.alias}${h.port ? `:${h.port}` : ""}`}
        className="h-7 rounded-full border border-neutral-800 px-2.5 font-mono text-[11px] text-neutral-300 hover:border-neutral-500 hover:text-white cursor-pointer">+ {h.alias}</button>)}
    </div>
  </div>;
};

type Tab = "tunnel" | "copy" | "key";

/** Tunnels, file copies and key installation for one saved connection. */
export const SshTools: React.FC<{ connection: SshConnection; onBack: () => void; onDone: () => void }> = ({ connection, onBack, onDone }) => {
  const [tab, setTab] = useState<Tab>("tunnel");
  const [local, setLocal] = useState("8080");
  const [remoteHost, setRemoteHost] = useState("localhost");
  const [remotePort, setRemotePort] = useState("80");
  const [direction, setDirection] = useState<"up" | "down">("up");
  const [localPath, setLocalPath] = useState("");
  const [remotePath, setRemotePath] = useState("~/");
  const [keys, setKeys] = useState<PublicKey[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => { if (tab === "key" && keys === null) void sshPublicKeys().then(setKeys).catch(() => setKeys([])); }, [tab]);

  const run = (fn: () => void) => { try { setError(""); fn(); onDone(); } catch (e) { setError(t(String(e).replace(/^Error:\s*/, ""))); } };
  const openTunnel = () => run(() => {
    const lp = Number(local), rp = Number(remotePort);
    if (!validPort(lp) || !validPort(rp)) throw new Error("Puerto no válido");
    openShellTerminal(`${t("Túnel")} :${lp} → ${connection.name}`, tunnelShell(connection, lp, remoteHost, rp));
  });
  const copy = () => run(() => runInTerminal(`scp · ${connection.name}`, scpCommand(connection, direction, localPath, remotePath)));
  const installKey = (key: PublicKey) => run(() => runInTerminal(`${t("Clave")} → ${connection.name}`, installKeyCommand(connection, key.path)));
  const makeKey = () => run(() => runInTerminal(t("Nueva clave SSH"), keygenCommand("maquina")));

  const tabButton = (id: Tab, icon: React.ReactNode, label: string) =>
    <button type="button" onClick={() => { setTab(id); setError(""); }} aria-pressed={tab === id}
      className={`flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-[11px] cursor-pointer ${tab === id ? "bg-neutral-800 text-white" : "text-neutral-400 hover:text-white"}`}>{icon}{label}</button>;

  return <div className="space-y-3">
    <div className="flex items-center gap-2">
      <button type="button" onClick={onBack} aria-label={t("Volver a la lista")} className="flex h-6 w-6 items-center justify-center rounded-md text-neutral-500 hover:bg-neutral-900 hover:text-white cursor-pointer"><ArrowLeft className="h-3.5 w-3.5" /></button>
      <p className="truncate text-sm font-medium text-white">{connection.name}</p>
      <span className="truncate font-mono text-[11px] text-neutral-600">{sshShell(connection).slice(4)}</span>
    </div>
    <div className="flex gap-1">{tabButton("tunnel", <Network className="h-3.5 w-3.5" />, t("Túnel"))}{tabButton("copy", <ArrowUpFromLine className="h-3.5 w-3.5" />, t("Copiar archivos"))}{tabButton("key", <KeyRound className="h-3.5 w-3.5" />, t("Mi clave"))}</div>

    {tab === "tunnel" && <div className="space-y-2">
      <p className="text-[11px] leading-relaxed text-neutral-500">{t("Lleva un puerto del servidor a tu equipo: abre localhost:{port} y llegas a lo que el servidor ve en ese destino. El túnel vive en su propia terminal; ciérrala para cortarlo.", { port: local || "8080" })}</p>
      <div className="flex items-center gap-1.5 text-[11px] text-neutral-500">
        <input className={`${FIELD} !w-[70px]`} value={local} onChange={(e) => setLocal(e.target.value.replace(/\D/g, "").slice(0, 5))} aria-label={t("Puerto local")} />
        <span>→</span>
        <input className={FIELD} value={remoteHost} onChange={(e) => setRemoteHost(e.target.value.trim())} aria-label={t("Destino visto desde el servidor")} />
        <span>:</span>
        <input className={`${FIELD} !w-[70px]`} value={remotePort} onChange={(e) => setRemotePort(e.target.value.replace(/\D/g, "").slice(0, 5))} aria-label={t("Puerto de destino")} />
      </div>
      <div className="flex justify-end"><button type="button" className={PRIMARY} onClick={openTunnel}>{t("Abrir túnel")}</button></div>
    </div>}

    {tab === "copy" && <div className="space-y-2">
      <div className="flex gap-1">
        <button type="button" className={`${SMALL} ${direction === "up" ? "!border-neutral-500 text-white" : ""} flex items-center gap-1.5`} onClick={() => setDirection("up")}><ArrowUpFromLine className="h-3.5 w-3.5" />{t("Subir")}</button>
        <button type="button" className={`${SMALL} ${direction === "down" ? "!border-neutral-500 text-white" : ""} flex items-center gap-1.5`} onClick={() => setDirection("down")}><ArrowDownToLine className="h-3.5 w-3.5" />{t("Bajar")}</button>
      </div>
      <label className="block space-y-1"><span className="text-[11px] text-neutral-500">{t("En este equipo")}</span>
        <input className={FIELD} value={localPath} onChange={(e) => setLocalPath(e.target.value)} placeholder={direction === "up" ? (IS_LINUX ? "/home/tú/proyecto/dist" : "C:\\proyecto\\dist") : IS_LINUX ? "/home/tú/Descargas" : "C:\\Users\\tú\\Descargas"} /></label>
      <label className="block space-y-1"><span className="text-[11px] text-neutral-500">{t("En el servidor")}</span>
        <input className={FIELD} value={remotePath} onChange={(e) => setRemotePath(e.target.value)} placeholder="~/app/" /></label>
      <div className="flex justify-end"><button type="button" className={PRIMARY} disabled={!localPath.trim() || !remotePath.trim()} onClick={copy}>{direction === "up" ? t("Subir al servidor") : t("Traer del servidor")}</button></div>
    </div>}

    {tab === "key" && <div className="space-y-2">
      <p className="text-[11px] leading-relaxed text-neutral-500">{t("Instala tu clave pública en el servidor para entrar sin contraseña. Te pedirá la contraseña una última vez.")}</p>
      {keys === null ? <p className="text-[11px] text-neutral-500">{t("Buscando tus claves…")}</p>
        : keys.length ? keys.map((key) => <div key={key.path} className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-neutral-400" title={key.text}>{key.path.split(/[\\/]/).pop()} · {key.text.split(" ")[0]}</span>
          <button type="button" className={SMALL} onClick={() => installKey(key)}>{t("Instalar")}</button>
        </div>)
        : <div className="flex items-center justify-between gap-2"><span className="text-[11px] text-neutral-500">{t("No tienes ninguna clave en ~/.ssh.")}</span><button type="button" className={SMALL} onClick={makeKey}>{t("Crear una clave")}</button></div>}
    </div>}
    {error && <p className="text-[11px] text-red-400">{error}</p>}
  </div>;
};
