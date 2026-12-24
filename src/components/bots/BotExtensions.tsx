import React, { useCallback, useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { ChevronRight, Plus, Server, Sparkles, Trash2 } from "lucide-react";
import { Field, Segmented, TextInput } from "../ui/kit";
import { team, type McpServer, type BotSkill } from "../../lib/team";
import { useTeamStore } from "../../store/useTeamStore";
import { toast } from "../../lib/toast";
import { t } from "../../lib/i18n";
import { useMarketplaceStore } from "../../store/useMarketplaceStore";

const errText = (e: unknown) => String(e).replace(/^Error:\s*/, "");
const smallBtn = "flex h-7 items-center gap-1.5 rounded-md border border-dashed border-neutral-700 px-2.5 text-[11px] text-neutral-400 hover:text-white cursor-pointer";
const areaCls = "min-h-24 w-full resize-y rounded-md border border-neutral-800 bg-neutral-950 px-2 py-1.5 text-[12px] text-white focus:border-neutral-500 focus:outline-none";
/** Enter in these little forms must not save the whole bot */
const noSubmit = (e: React.KeyboardEvent) => {
  if (e.key === "Enter" && !(e.target instanceof HTMLTextAreaElement)) e.preventDefault();
};

const ServerForm: React.FC<{ agentId: string; onDone: () => void }> = ({ agentId, onDone }) => {
  const [kind, setKind] = useState<"stdio" | "http">("stdio");
  const [name, setName] = useState("");
  const [command, setCommand] = useState("");
  const [args, setArgs] = useState("");
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [env, setEnv] = useState<{ key: string; value: string }[]>([]);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    setBusy(true);
    try {
      const secrets: Record<string, string> = {};
      if (kind === "stdio") for (const e of env) if (e.key.trim()) secrets[e.key.trim()] = e.value;
      if (kind === "http" && token.trim()) secrets.TOKEN = token.trim();
      await team.mcpSave(
        agentId,
        {
          name,
          command: kind === "stdio" ? command : "",
          // quoted pieces stay whole: npx -y "@scope/pkg" "C:\Mis datos"
          args: kind === "stdio" ? (args.match(/"[^"]*"|\S+/g) ?? []).map((a) => a.replace(/^"(.*)"$/, "$1")) : [],
          url: kind === "http" ? url : "",
          secrets: Object.keys(secrets),
          enabled: true,
        },
        secrets,
      );
      onDone();
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2 rounded-lg border border-neutral-800 p-2.5" onKeyDown={noSubmit}>
      <div className="flex items-center gap-2">
        <TextInput value={name} onChange={(e) => setName(e.target.value)} placeholder="nombre (p. ej. github)" aria-label="Nombre del servidor" className="flex-1" />
        <Segmented<"stdio" | "http">
          value={kind}
          onChange={setKind}
          options={[
            { value: "stdio", label: "Programa" },
            { value: "http", label: "HTTP" },
          ]}
        />
      </div>
      {kind === "stdio" ? (
        <>
          <div className="grid grid-cols-[1fr_2fr] gap-2">
            <TextInput value={command} onChange={(e) => setCommand(e.target.value)} placeholder="npx" aria-label="Comando" className="font-mono" />
            <TextInput value={args} onChange={(e) => setArgs(e.target.value)} placeholder="-y @modelcontextprotocol/server-github" aria-label="Argumentos" className="font-mono" />
          </div>
          {env.map((e, i) => (
            <div key={i} className="grid grid-cols-[1fr_1fr_auto] items-center gap-2">
              <TextInput value={e.key} onChange={(ev) => setEnv(env.map((x, j) => (j === i ? { ...x, key: ev.target.value } : x)))} placeholder="VARIABLE" aria-label="Variable" className="font-mono" />
              <TextInput type="password" value={e.value} onChange={(ev) => setEnv(env.map((x, j) => (j === i ? { ...x, value: ev.target.value } : x)))} placeholder="valor" aria-label="Valor" autoComplete="off" />
              <button type="button" onClick={() => setEnv(env.filter((_, j) => j !== i))} aria-label="Quitar variable" className="text-neutral-500 hover:text-white cursor-pointer">
                <Trash2 className="h-3 w-3" />
              </button>
            </div>
          ))}
          <button type="button" onClick={() => setEnv([...env, { key: "", value: "" }])} className={smallBtn}>
            <Plus className="h-3 w-3" /> Variable de entorno secreta
          </button>
        </>
      ) : (
        <div className="grid grid-cols-[2fr_1fr] gap-2">
          <TextInput value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…/mcp" aria-label="Dirección" className="font-mono" />
          <TextInput type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder="token (opcional)" aria-label="Token" autoComplete="off" />
        </div>
      )}
      <div className="flex items-center gap-2">
        <button type="button" disabled={busy || !name.trim() || (kind === "stdio" ? !command.trim() : !url.trim())} onClick={() => void save()} className="h-7 rounded-md bg-white px-2.5 text-[11px] font-medium text-black hover:bg-neutral-200 disabled:opacity-40 cursor-pointer">
          Añadir servidor
        </button>
        <button type="button" onClick={onDone} className="h-7 rounded-md px-2.5 text-[11px] text-neutral-400 hover:text-white cursor-pointer">
          Cancelar
        </button>
      </div>
    </div>
  );
};

const SkillForm: React.FC<{ agentId: string; skill?: BotSkill; onDone: () => void }> = ({ agentId, skill, onDone }) => {
  const [name, setName] = useState(skill?.name ?? "");
  const [description, setDescription] = useState(skill?.description ?? "");
  const [instructions, setInstructions] = useState(skill?.instructions ?? "");
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      await team.skillSave(agentId, name, description, instructions);
      onDone();
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-2 rounded-lg border border-neutral-800 p-2.5" onKeyDown={noSubmit}>
      <TextInput value={name} onChange={(e) => setName(e.target.value)} disabled={!!skill} placeholder="nombre (p. ej. informes)" aria-label="Nombre de la skill" className="font-mono" />
      <TextInput value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Cuándo usarla, en una frase" aria-label="Descripción" />
      <textarea value={instructions} onChange={(e) => setInstructions(e.target.value)} placeholder="Los pasos o reglas que debe seguir (Markdown)" aria-label="Instrucciones" className={areaCls} />
      <div className="flex items-center gap-2">
        <button type="button" disabled={busy || !name.trim() || !description.trim() || !instructions.trim()} onClick={() => void save()} className="h-7 rounded-md bg-white px-2.5 text-[11px] font-medium text-black hover:bg-neutral-200 disabled:opacity-40 cursor-pointer">
          Guardar skill
        </button>
        <button type="button" onClick={onDone} className="h-7 rounded-md px-2.5 text-[11px] text-neutral-400 hover:text-white cursor-pointer">
          Cancelar
        </button>
      </div>
    </div>
  );
};

/** A bot's own MCP servers and skills, in its settings. Bots propose changes with their tools; the user approves. */
export const BotExtensions: React.FC<{ agentId: string; cli: string }> = ({ agentId, cli }) => {
  const agents = useTeamStore((s) => s.agents);
  const [data, setData] = useState<{ servers: McpServer[]; skills: BotSkill[] }>({ servers: [], skills: [] });
  const [adding, setAdding] = useState<"server" | "skill" | null>(null);
  const [editing, setEditing] = useState<string | null>(null);

  const load = useCallback(() => void team.extensions(agentId).then(setData).catch(() => {}), [agentId]);
  useEffect(() => {
    load();
    let off: (() => void) | undefined;
    let alive = true;
    void listen<{ agentId: string }>("team-extensions-changed", (e) => e.payload.agentId === agentId && load())
      .then((f) => (alive ? (off = f) : f()))
      .catch(() => {});
    return () => {
      alive = false;
      off?.();
    };
  }, [agentId, load]);

  const run = (p: Promise<unknown>) => void p.then(load).catch((e) => toast(errText(e), "error"));
  const by = (s: McpServer) => (s.addedBy && s.addedBy !== "user" ? t("propuesto por {name}", { name: agents.find((a) => a.id === s.addedBy)?.name ?? s.addedBy }) : "");

  return (
    <>
      <button type="button" className="flex w-full items-center justify-between gap-3 rounded-lg border border-neutral-800 px-3 py-2.5 text-left text-xs hover:bg-neutral-900 cursor-pointer" onClick={() => useMarketplaceStore.getState().show("skill", agentId)}>
        <span className="flex items-center gap-2"><Sparkles className="h-4 w-4" />Explorar skills e integraciones</span><ChevronRight className="h-4 w-4" />
      </button>
      <Field
        label={`Servidores MCP (${data.servers.length})`}
        hint={cli === "antigravity" ? "Antigravity no los usa todavía" : "Herramientas extra que su CLI arranca en cada turno. Los secretos se guardan en el almacén de credenciales de Windows"}
      >
        <div className="space-y-1">
          {data.servers.map((s) => (
            <div key={s.name} className="flex items-center gap-2 rounded-md border border-neutral-800 px-2 py-1 text-[11px]">
              <input type="checkbox" checked={s.enabled} onChange={(e) => run(team.mcpToggle(agentId, s.name, e.target.checked))} aria-label={t("Activar {name}", { name: s.name })} />
              <Server className="h-3 w-3 shrink-0 text-neutral-500" />
              <span className="shrink-0 font-medium text-neutral-200">{s.name}</span>
              <span className="min-w-0 flex-1 truncate font-mono text-neutral-500" title={s.url || `${s.command} ${s.args.join(" ")}`}>
                {s.url || `${s.command} ${s.args.join(" ")}`}
              </span>
              {s.secrets.length > 0 && <span className="shrink-0 text-neutral-600">{s.secrets.join(", ")}</span>}
              {by(s) && <span className="shrink-0 text-neutral-600">{by(s)}</span>}
              <button type="button" onClick={() => run(team.mcpRemove(agentId, s.name))} aria-label={t("Quitar {name}", { name: s.name })} title="Quitar" className="text-neutral-500 hover:text-red-300 cursor-pointer">
                <Trash2 className="h-3 w-3" />
              </button>
            </div>
          ))}
          {adding === "server" ? (
            <ServerForm agentId={agentId} onDone={() => { setAdding(null); load(); }} />
          ) : (
            <button type="button" onClick={() => setAdding("server")} className={smallBtn}>
              <Plus className="h-3 w-3" /> Añadir servidor MCP
            </button>
          )}
        </div>
      </Field>

      <Field label={`Skills (${data.skills.length})`} hint="Instrucciones que lee cuando una tarea encaja con su descripción">
        <div className="space-y-1">
          {data.skills.map((k) =>
            editing === k.name ? (
              <SkillForm key={k.name} agentId={agentId} skill={k} onDone={() => { setEditing(null); load(); }} />
            ) : (
              <div key={k.name} className="flex items-center gap-2 rounded-md border border-neutral-800 px-2 py-1 text-[11px]">
                <Sparkles className="h-3 w-3 shrink-0 text-neutral-500" />
                <button type="button" onClick={() => setEditing(k.name)} className="flex min-w-0 flex-1 items-center gap-2 text-left cursor-pointer" title="Editar">
                  <span className="shrink-0 font-medium text-neutral-200">{k.name}</span>
                  <span className="min-w-0 flex-1 truncate text-neutral-500">{k.description}</span>
                  <ChevronRight className="h-3 w-3 shrink-0 text-neutral-600" />
                </button>
                <button type="button" onClick={() => run(team.skillRemove(agentId, k.name))} aria-label={t("Borrar {name}", { name: k.name })} title="Borrar" className="text-neutral-500 hover:text-red-300 cursor-pointer">
                  <Trash2 className="h-3 w-3" />
                </button>
              </div>
            ),
          )}
          {adding === "skill" ? (
            <SkillForm agentId={agentId} onDone={() => { setAdding(null); load(); }} />
          ) : (
            <button type="button" onClick={() => setAdding("skill")} className={smallBtn}>
              <Plus className="h-3 w-3" /> Nueva skill
            </button>
          )}
        </div>
      </Field>
    </>
  );
};
