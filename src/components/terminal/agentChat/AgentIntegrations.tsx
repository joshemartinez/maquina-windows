import { useEffect, useRef, useState, type FormEvent } from "react";
import { Layers, Plug, X } from "lucide-react";
import { agentChatIntegrations, type IdeMcpStatus, type IdeRemoteMcp, type IdeSkill } from "../../../lib/agentChatBridge";
import { t } from "../../../lib/i18n";
import type { AgentChatSessionState } from "../../../store/useAgentChatStore";

export type IntegrationTab = "skills" | "mcp";

interface Props {
  tab: IntegrationTab;
  session: AgentChatSessionState;
  onTab: (tab: IntegrationTab) => void;
  onClose: () => void;
  onInsert: (text: string) => void;
  onServers: (servers: IdeRemoteMcp[]) => Promise<void>;
}

const statusLabels: Record<string, string> = {
  configured: "Configurado",
  connected: "Conectado",
  disabled: "Desactivado",
  failed: "Error",
  pending: "Pendiente",
  "needs-auth": "Requiere autenticación",
};

export function AgentIntegrations({ tab, session, onTab, onClose, onInsert, onServers }: Props) {
  const [data, setData] = useState<{ skills: IdeSkill[]; servers: IdeMcpStatus[] }>();
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [formError, setFormError] = useState("");
  const [saving, setSaving] = useState(false);
  const filterRef = useRef<HTMLInputElement>(null);
  const servers = session.mcpServers ?? [];
  const http = session.mcpHttpSupported ?? ["codex", "claude"].includes(session.agentId);
  const canChange = !saving && ["ready", "error", "closed"].includes(session.status);

  useEffect(() => {
    let mounted = true;
    setData(undefined);
    setError("");
    agentChatIntegrations(session.agentId, session.cwd).then(
      (result) => { if (mounted) setData(result); },
      () => { if (mounted) setError(t("No se pudieron cargar las integraciones.")); },
    );
    return () => { mounted = false; };
  }, [session.agentId, session.cwd]);

  useEffect(() => { filterRef.current?.focus(); }, []);

  const mcpByName = new Map((data?.servers ?? []).map(server => [server.name, server]));
  for (const server of servers) mcpByName.set(server.name, { name: server.name, status: "configured", tools: [] });
  for (const server of session.mcpStatus ?? []) mcpByName.set(server.name, server);
  const needle = query.trim().toLowerCase();
  const matches = (...terms: string[]) => terms.some(term => term.toLowerCase().includes(needle));
  const skillsByName = new Map((data?.skills ?? []).map(skill => [skill.name.toLowerCase(), skill]));
  for (const skill of session.nativeSkills ?? []) skillsByName.set(skill.name.toLowerCase(), skill);
  const skills = [...skillsByName.values()].filter(skill => matches(skill.name, skill.description, skill.path));
  const mcp = [...mcpByName.values()].filter(server => matches(server.name, ...server.tools));
  const insert = (text: string) => { onClose(); onInsert(text); };

  const save = async (next: IdeRemoteMcp[]) => {
    setSaving(true);
    setFormError("");
    try {
      await onServers(next);
      return true;
    } catch (err) {
      setFormError(String(err));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const add = async (event: FormEvent) => {
    event.preventDefault();
    if (!http || !canChange) return;
    const id = name.trim();
    if (!/^[a-zA-Z0-9_-]{1,48}$/.test(id) || mcpByName.has(id) || servers.length >= 20) {
      setFormError(t("Usa un nombre único con hasta 48 letras, números, guiones o guiones bajos."));
      return;
    }
    let endpoint: URL;
    try {
      endpoint = new URL(url.trim());
      const local = ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
      if ((endpoint.protocol !== "https:" && !(local && endpoint.protocol === "http:"))
        || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw Error();
    } catch {
      setFormError(t("Usa HTTPS o HTTP local, sin credenciales, consultas ni fragmentos."));
      return;
    }
    if (await save([...servers, { name: id, url: endpoint.href }])) {
      setName("");
      setUrl("");
    }
  };

  const filterLabel = tab === "skills" ? t("Buscar skills") : t("Buscar servidores o herramientas");
  return (
    <section className="ac-integrations" aria-label={t("Skills y MCP")} onKeyDown={event => {
      if (event.key === "Escape" && !event.nativeEvent.isComposing) {
        event.stopPropagation();
        onClose();
      }
    }}>
      <div className="ac-integrations-head">
        <button type="button" aria-pressed={tab === "skills"} onClick={() => { onTab("skills"); setQuery(""); }}>
          <Layers size={14} /> Skills
        </button>
        <button type="button" aria-pressed={tab === "mcp"} onClick={() => { onTab("mcp"); setQuery(""); }}>
          <Plug size={14} /> MCP
        </button>
        <button className="ac-integrations-close" type="button" onClick={onClose} aria-label={t("Cerrar")}>
          <X size={14} />
        </button>
      </div>
      <input ref={filterRef} type="search" aria-label={filterLabel} placeholder={filterLabel}
        value={query} onChange={event => setQuery(event.target.value)} />
      {error && <div role="alert">{error}</div>}
      {!data && !error && <div role="status">{t("Cargando…")}</div>}
      <div className="ac-integrations-list">
        {tab === "skills" && skills.map(skill => (
          <button type="button" className="ac-integration-skill" key={skill.path} title={skill.path}
            onClick={() => insert(skill.native ? "$" + skill.name : t("Usa la skill {name}. Lee sus instrucciones en {path} antes de continuar.", {
              name: skill.name, path: JSON.stringify(skill.path.replaceAll("\\", "/")),
            }))}>
            <strong>{skill.name}</strong>
            {skill.description && <span>{skill.description}</span>}
          </button>
        ))}
        {tab === "mcp" && mcp.map(server => (
          <div className="ac-integration-server" key={server.name}>
            <button type="button" disabled={server.status === "disabled"}
              onClick={() => insert(t("Usa el servidor MCP {name} para esta tarea.", { name: server.name }))}>
              <strong>{server.name}</strong>
              <span>{t(statusLabels[server.status] ?? "Configurado")}</span>
            </button>
            {servers.some(item => item.name === server.name) && (
              <button type="button" disabled={!canChange} title={t("Quitar servidor de este chat")}
                aria-label={t("Quitar servidor de este chat") + " · " + server.name}
                onClick={() => void save(servers.filter(item => item.name !== server.name))}><X size={13} /></button>
            )}
            {server.tools.length > 0 && (
              <div className="ac-integration-tools">
                {server.tools.map(tool => <button key={tool} type="button"
                  onClick={() => insert(t("Usa la herramienta {tool} del servidor MCP {name}.", { tool, name: server.name }))}>{tool}</button>)}
              </div>
            )}
          </div>
        ))}
        {(data && (tab === "skills" ? !skills.length : !mcp.length)) && <p>{t("Sin resultados")}</p>}
      </div>
      {tab === "mcp" && (
        <div className="ac-integrations-config">
          <p>{http
            ? t("Añade un servidor HTTP a este chat. Aplicar los cambios vuelve a conectar el agente.")
            : t("Este agente usa sus servidores MCP configurados. La conexión HTTP desde Maquina requiere soporte del agente.")}</p>
          {http && (
            <form onSubmit={event => void add(event)}>
              <input aria-label={t("Nombre del servidor")} placeholder={t("Nombre del servidor")}
                value={name} onChange={event => setName(event.target.value)} required />
              <input aria-label={t("URL del servidor MCP")} placeholder="https://…" type="url"
                value={url} onChange={event => setUrl(event.target.value)} required />
              <button disabled={!canChange} type="submit">{t("Conectar")}</button>
            </form>
          )}
          {formError && <div role="alert">{formError}</div>}
        </div>
      )}
    </section>
  );
}
