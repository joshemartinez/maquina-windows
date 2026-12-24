import React, { useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Download, ExternalLink, Loader2, Plus, RefreshCw, Search, Trash2 } from "lucide-react";
import { useSettingsStore } from "../../store/useSettingsStore";
import { useCliToolsStore } from "../../store/useCliToolsStore";
import { allProviders, providerCredentials, providerPatch } from "../../lib/aiProviders";
import { API_PROTOCOLS, catalogProvider, validProviderEndpoint, type ApiProtocol, type ProviderDefinition } from "../../lib/providerCatalog";
import { CLI_CATALOG, CLI_MANAGERS, validCliPackage, type CliManager, type CliToolDefinition } from "../../lib/cliTools";
import { isTauriEnvironment, openExternalUrl } from "../../lib/tauriBridge";
import { ProviderIcon } from "../ui/ProviderIcon";
import { CliToolIcon } from "../ui/CliToolIcon";
import { ModelSelect } from "../ui/ModelSelect";
import { Button, Modal, Select } from "../ui/kit";
import { Block, Choice, Group, Row, Toggle, inputClass, inputStyle, smallButtonClass, settingId } from "./settingsUi";
import { t } from "../../lib/i18n";

const protocolName: Record<string, string> = { "chat-completions": "OpenAI compatible", messages: "Anthropic Messages", responses: "OpenAI Responses", "generate-content": "Google Gemini", cohere: "Cohere", bedrock: "Amazon Bedrock (API key)", vertex: "Vertex (OAuth token)", azure: "Azure OpenAI", opencode: "OpenCode", "compatible-endpoint": "Endpoint compatible" };
const keyHint = (provider: ProviderDefinition) => provider.protocol === "bedrock" ? "AWS_BEARER_TOKEN_BEDROCK" : provider.protocol === "vertex" ? "OAuth access token" : provider.protocol === "azure" ? "AZURE_API_KEY" : provider.keyEnv.find(name => /api.?key|token/i.test(name)) || t("Opcional");
const guide = (url: string) => { if (url) void openExternalUrl(url).catch(() => {}); };

async function svgFile(file?: File): Promise<string> {
  if (!file) return "";
  if (file.size > 128000) throw new Error(t("El SVG no puede superar 128 KB."));
  const text = await file.text();
  if (!text.includes("<svg") || /<script|<foreignObject|\son\w+\s*=|javascript:/i.test(text)) throw new Error(t("SVG no válido."));
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let start = 0; start < bytes.length; start += 8192) binary += String.fromCharCode(...bytes.subarray(start, start + 8192));
  return `data:image/svg+xml;base64,${btoa(binary)}`;
}

const searchText = (text: string) => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

export const AiIntegrationsSection: React.FC<{ focusTarget?: string | null }> = ({ focusTarget }) => {
  const s = useSettingsStore(), cli = useCliToolsStore();
  const [query, setQuery] = useState("");
  const [catalogTab, setCatalogTab] = useState<"cli" | "api">("cli");
  const [installedOnly, setInstalledOnly] = useState(false), [configuredOnly, setConfiguredOnly] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [providerLimit, setProviderLimit] = useState(24);
  const [newEntry, setNewEntry] = useState<"cli" | "provider" | null>(null);
  const [removeTool, setRemoveTool] = useState<CliToolDefinition | null>(null);
  const [managers, setManagers] = useState<Record<string, CliManager>>({});
  const [error, setError] = useState("");
  const tools = useMemo(() => [...CLI_CATALOG, ...s.customCliTools], [s.customCliTools]);
  const providers = useMemo(() => {
    const preferred = ["anthropic", "openai", "gemini", "opencode", "deepseek", "openrouter", "mistral", "groq", "xai", "cerebras", "moonshotai", "zai", "ollama", "lmstudio"];
    return allProviders(s.providers).sort((a, b) => (preferred.includes(a.id) ? preferred.indexOf(a.id) : 1000) - (preferred.includes(b.id) ? preferred.indexOf(b.id) : 1000));
  }, [s.providers.customProviders]);
  useEffect(() => { void cli.detect(); }, [s.customCliTools]);
  useEffect(() => { setProviderLimit(24); }, [query, configuredOnly]);
  useEffect(() => {
    if (!focusTarget) return;
    if (focusTarget === "Proveedores de API" || focusTarget.endsWith(" · API")) {
      setCatalogTab("api");
      const provider = providers.find(item => `${item.name} · API` === focusTarget);
      if (provider) { setQuery(provider.name); setExpanded(provider.id); } else setQuery("");
    } else if (focusTarget === "Herramientas CLI" || focusTarget.endsWith(" · CLI")) {
      setCatalogTab("cli");
      const tool = tools.find(item => `${item.name} · CLI` === focusTarget);
      setQuery(tool?.name ?? "");
    }
  }, [focusTarget]);
  const q = searchText(query);
  const shownTools = tools.filter(tool => searchText(`${tool.name} ${tool.command} ${tool.description}`).includes(q) && (!installedOnly || cli.statuses[tool.id]?.installed));
  const configured = (id: string) => { const saved = providerCredentials(id, s.providers); return Boolean(saved.apiKey || saved.model || saved.endpoint); };
  const shownProviders = providers.filter(provider => searchText(`${provider.id} ${provider.name} ${provider.keyEnv.join(" ")}`).includes(q) && (!configuredOnly || configured(provider.id)));

  return <>
    <Choice value={catalogTab} onChange={setCatalogTab} options={[{ value: "cli", label: `${t("Herramientas CLI")} (${tools.length})` }, { value: "api", label: `${t("Proveedores de API")} (${providers.length})` }]} />
    <div className="relative">
      <Search className="absolute left-3 top-2.5 h-3.5 w-3.5 text-[var(--muted-foreground)]" />
      <input value={query} onChange={e => setQuery(e.target.value)} placeholder={t("Buscar herramientas o proveedores")} aria-label={t("Buscar herramientas o proveedores")} style={inputStyle} className={`${inputClass} h-9 w-full !pl-9`} />
    </div>
    {catalogTab === "cli" && <Group title="Herramientas CLI" description={t("{count} herramientas en el catálogo", { count: tools.length })} actions={<>
      <button type="button" className={smallButtonClass} disabled={cli.detecting || !!cli.busy} onClick={() => void cli.detect()} aria-label={t("Detectar herramientas instaladas")}><RefreshCw className={`h-3 w-3 ${cli.detecting ? "animate-spin" : ""}`} />{t("Detectar")}</button>
      <button type="button" className={smallButtonClass} onClick={() => setNewEntry("cli")}><Plus className="h-3 w-3" />{t("Añadir herramienta")}</button>
    </>}>
      <Row label="Solo instaladas"><Toggle label={t("Solo instaladas")} checked={installedOnly} onChange={setInstalledOnly} /></Row>
      {cli.error && <Block><p role="alert" className="text-[var(--destructive)]">{cli.error}</p></Block>}
      {cli.busy && <Block><p role="status" className="flex items-center gap-2"><Loader2 className="h-3.5 w-3.5 animate-spin" />{tools.find(tool => tool.id === cli.busy!.id)?.name} · {t(cli.busy.action === "install" ? "Instalando…" : cli.busy.action === "update" ? "Actualizando…" : "Desinstalando…")}</p></Block>}
      {shownTools.map(tool => {
        const status = cli.statuses[tool.id], selectedManager = managers[tool.id] ?? status?.availableManagers[0];
        const managed = Boolean(status?.manager && status.availableManagers.includes(status.manager));
        const result = cli.results[tool.id];
        const pending = cli.detecting || !!cli.busy || !isTauriEnvironment();
        return <div key={tool.id} id={settingId(`${tool.name} · CLI`)} className="px-4 py-3 space-y-2" style={{ borderColor: "var(--border)" }} data-cli-tool={tool.id}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 flex-1 items-start gap-3">
              <span className="mt-1 text-[var(--foreground)]"><CliToolIcon id={tool.id} icon={tool.icon} /></span>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2 text-xs"><span className="font-medium">{tool.name}</span>
                  <span className={`text-[10px] ${status?.installed ? "text-[var(--terminal-ansi-green)]" : "text-[var(--muted-foreground)]"}`}>{t(status?.installed ? "Instalado" : cli.detecting || !status ? "Detectando…" : "No instalado")}{status?.version && ` · ${status.version}`}</span>
                </div>
                <p className="mt-1 text-[11px] text-[var(--muted-foreground)]"><code>{tool.command}</code> · {tool.description}</p>
                {status?.path && <p className="mt-1 max-w-[440px] truncate font-mono text-[10px] text-[var(--muted-foreground)]" title={status.path}>{status.path}</p>}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {!status?.installed && (status?.availableManagers.length ?? 0) > 1 && <Select value={selectedManager} onChange={e => setManagers(state => ({ ...state, [tool.id]: e.target.value as CliManager }))} aria-label={`${t("Gestor")}: ${tool.name}`} className={inputClass} style={inputStyle}>{status!.availableManagers.map(manager => <option key={manager} value={manager}>{manager}</option>)}</Select>}
              <button type="button" className={smallButtonClass} disabled={pending || !status || status.installed || !selectedManager} onClick={() => void cli.manage(tool, "install", selectedManager)}><Download className="h-3 w-3" />{t("Instalar")}</button>
              <button type="button" className={smallButtonClass} disabled={pending || !status?.installed || !managed} onClick={() => void cli.manage(tool, "update")}><RefreshCw className="h-3 w-3" />{t("Actualizar")}</button>
              <button type="button" className={`${smallButtonClass} text-[var(--destructive)]`} disabled={pending || !status?.installed || !managed} onClick={() => setRemoveTool(tool)}><Trash2 className="h-3 w-3" />{t("Borrar")}</button>
              {tool.docsUrl && <button type="button" className={smallButtonClass} onClick={() => guide(tool.docsUrl)} aria-label={`${t("Guía oficial")}: ${tool.name}`}><ExternalLink className="h-3 w-3" /></button>}
            </div>
          </div>
          {(status?.note || tool.note) && <p className="text-[10px] leading-relaxed text-[var(--muted-foreground)]">{status?.note || tool.note}</p>}
          {status && !status.installed && !selectedManager && !status.note && tool.methods.length > 0 && <p className="text-[10px] text-[var(--muted-foreground)]">{t("Requiere un gestor disponible")}: {[...new Set(tool.methods.map(method => method.manager))].join(" / ")}</p>}
          {tool.id.startsWith("custom-cli-") && <button type="button" className="text-[10px] text-[var(--muted-foreground)] underline" disabled={!!cli.busy} onClick={() => s.updatePreferences({ customCliTools: s.customCliTools.filter(item => item.id !== tool.id) })}>{t("Quitar del catálogo")}</button>}
          {result && <details open={!result.success} className="rounded-lg bg-[var(--secondary)] p-2 text-[11px]"><summary className={`cursor-pointer ${result.success ? "text-[var(--terminal-ansi-green)]" : "text-[var(--destructive)]"}`}>{t(result.success ? "Operación completada" : "No se pudo completar la operación")}</summary><pre className="mt-2 max-h-44 overflow-auto whitespace-pre-wrap break-words font-mono text-[10px]">{result.output}</pre></details>}
        </div>;
      })}
      {!shownTools.length && <Block>{t("Sin resultados")}</Block>}
    </Group>}

    {catalogTab === "api" && <Group title="Proveedores de API" description={t("{count} proveedores en el catálogo", { count: providers.length })} actions={<button type="button" className={smallButtonClass} onClick={() => setNewEntry("provider")}><Plus className="h-3 w-3" />{t("Añadir proveedor")}</button>}>
      <Row label="Proveedor predeterminado"><Select value={s.providers.defaultProvider} onChange={e => s.updateProviders({ defaultProvider: e.target.value })} aria-label={t("Proveedor predeterminado")} className={inputClass} style={inputStyle}>{providers.map(provider => <option key={provider.id} value={provider.id}>{provider.name}</option>)}</Select></Row>
      <Row label="Solo configurados"><Toggle label={t("Solo configurados")} checked={configuredOnly} onChange={setConfiguredOnly} /></Row>
      {shownProviders.slice(0, providerLimit).map(provider => {
        const creds = providerCredentials(provider.id, s.providers), open = expanded === provider.id;
        const saved = s.providers.connections[provider.id];
        const endpointValue = saved?.endpoint || (provider.id === "ollama" ? s.providers.ollamaEndpoint : provider.id === "lmstudio" ? s.providers.lmstudioEndpoint : "") || provider.baseUrl;
        const update = (patch: Parameters<typeof providerPatch>[1]) => s.updateProviders(providerPatch(provider.id, patch, useSettingsStore.getState().providers));
        return <div key={provider.id} id={settingId(`${provider.name} · API`)} style={{ borderColor: "var(--border)" }} data-api-provider={provider.id}>
          <button type="button" className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-[var(--secondary)]" onClick={() => { setExpanded(open ? null : provider.id); setError(""); }} aria-expanded={open}>
            <ProviderIcon provider={provider.id} className="h-5 w-5" /><span className="min-w-0 flex-1"><span className="text-xs font-medium">{provider.name}</span><span className="mt-0.5 block truncate text-[10px] text-[var(--muted-foreground)]">{provider.baseUrl || t("Endpoint propio")}</span></span>
            {!provider.baseUrl && !creds.endpoint ? <span className="text-[10px] text-[var(--muted-foreground)]">{t("Falta endpoint")}</span> : configured(provider.id) && <span className="text-[10px] text-[var(--terminal-ansi-green)]">{t("Configurado")}</span>}
            {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          </button>
          {open && <div className="px-4 pb-4 space-y-3 text-xs">
            {provider.protocol === "compatible-endpoint" && <p className="text-[11px] text-[var(--muted-foreground)]">{t("Este servicio requiere un endpoint compatible con OpenAI de tu proveedor o gateway.")}</p>}
            {["bedrock", "vertex", "azure"].includes(provider.protocol) && <p className="text-[11px] text-[var(--muted-foreground)]">{t("Configura el endpoint de tu región, recurso o proyecto. Bedrock usa API key y Vertex un token OAuth.")}</p>}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="space-y-1"><span className="text-[11px] text-[var(--muted-foreground)]">{t("Clave de API")}</span><input key={`${provider.id}-key-${creds.apiKey}`} type="password" defaultValue={creds.apiKey} onBlur={e => { if (e.target.value !== creds.apiKey) update({ apiKey: e.target.value }); }} placeholder={keyHint(provider)} aria-label={`${provider.name}: ${t("clave de API")}`} autoComplete="off" style={inputStyle} className={`${inputClass} w-full font-mono`} /></label>
              <label className="space-y-1"><span className="text-[11px] text-[var(--muted-foreground)]">{t("Protocolo")}</span><Select value={saved?.protocol || ""} onChange={e => update({ protocol: e.target.value ? e.target.value as ApiProtocol : undefined })} aria-label={`${provider.name}: ${t("Protocolo")}`} style={inputStyle} className={`${inputClass} w-full`}><option value="">{protocolName[provider.protocol]}</option>{API_PROTOCOLS.filter(item => !["opencode", "compatible-endpoint"].includes(item)).map(item => <option key={item} value={item}>{protocolName[item]}</option>)}</Select></label>
            </div>
            <label className="block space-y-1"><span className="text-[11px] text-[var(--muted-foreground)]">{t("Endpoint")}</span><input key={`${provider.id}-endpoint-${endpointValue}`} type="url" defaultValue={endpointValue} aria-label={`${provider.name}: Endpoint`} placeholder="https://api.example.com/v1" onBlur={e => { const value = e.target.value.trim(); if (value && !validProviderEndpoint(value)) { setError(t("Usa una URL HTTP o HTTPS válida.")); return; } setError(""); if (value !== endpointValue) update({ endpoint: value }); }} style={inputStyle} className={`${inputClass} w-full font-mono`} /></label>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="min-w-0 space-y-1"><span className="text-[11px] text-[var(--muted-foreground)]">{t("Modelos del proveedor")}</span><ModelSelect provider={provider.id} value={creds.model} onChange={model => update({ model })} /></div>
              <label className="space-y-1"><span className="text-[11px] text-[var(--muted-foreground)]">{t("ID de modelo")}</span><input value={creds.model} onChange={e => update({ model: e.target.value })} aria-label={`${provider.name}: ${t("ID de modelo")}`} placeholder={provider.models[0]?.id || "model-id"} style={inputStyle} className={`${inputClass} w-full font-mono`} /></label>
            </div>
            {error && <p role="alert" className="text-[11px] text-[var(--destructive)]">{error}</p>}
            <div className="flex items-center justify-between gap-2">
              <button type="button" className={smallButtonClass} onClick={() => guide(provider.docsUrl)}><ExternalLink className="h-3 w-3" />{t("Documentación")}</button>
              {provider.id.startsWith("custom-provider-") && <button type="button" className={`${smallButtonClass} text-[var(--destructive)]`} onClick={() => { const connections = { ...s.providers.connections }; delete connections[provider.id]; s.updateProviders({ customProviders: s.providers.customProviders.filter(item => item.id !== provider.id), connections, ...(s.providers.defaultProvider === provider.id ? { defaultProvider: "ollama" } : {}) }); setExpanded(null); }}>{t("Quitar del catálogo")}</button>}
            </div>
          </div>}
        </div>;
      })}
      {!shownProviders.length && <Block>{t("Sin resultados")}</Block>}
      {shownProviders.length > providerLimit && <Block><button type="button" className={smallButtonClass} onClick={() => setProviderLimit(limit => limit + 48)}>{t("Mostrar más")} · {shownProviders.length - providerLimit}</button></Block>}
    </Group>}
    {removeTool && <Modal title={t("Desinstalar herramienta")} onClose={() => setRemoveTool(null)} footer={<><Button onClick={() => setRemoveTool(null)}>{t("Cancelar")}</Button><Button variant="danger" onClick={() => { void cli.manage(removeTool, "uninstall"); setRemoveTool(null); }}>{t("Desinstalar")}</Button></>}><p className="text-xs">{removeTool.name} · {cli.statuses[removeTool.id]?.manager} · <code>{cli.statuses[removeTool.id]?.package}</code></p><p className="mt-2 text-[11px] text-[var(--muted-foreground)]">{t("Se desinstalará el paquete indicado con su gestor.")}</p></Modal>}
    {newEntry && <CustomIntegrationForm kind={newEntry} onClose={() => setNewEntry(null)} />}
  </>;
};

const CustomIntegrationForm: React.FC<{ kind: "cli" | "provider"; onClose: () => void }> = ({ kind, onClose }) => {
  const [name, setName] = useState(""), [endpoint, setEndpoint] = useState(""), [model, setModel] = useState(""), [apiKey, setApiKey] = useState("");
  const [command, setCommand] = useState(""), [pkg, setPackage] = useState("");
  const [manager, setManager] = useState<CliManager>("npm"), [protocol, setProtocol] = useState<ApiProtocol>("chat-completions");
  const [icon, setIcon] = useState(""), [error, setError] = useState("");
  const save = () => {
    const settings = useSettingsStore.getState();
    if (!name.trim()) { setError(t("Escribe un nombre.")); return; }
    if (kind === "provider") {
      if (!validProviderEndpoint(endpoint)) { setError(t("Usa una URL HTTP o HTTPS válida.")); return; }
      const id = `custom-provider-${crypto.randomUUID()}`;
      const definition: ProviderDefinition = { id, name: name.trim(), protocol, baseUrl: endpoint.trim(), docsUrl: "", keyEnv: ["API_KEY"], icon, models: [] };
      settings.updateProviders({ customProviders: [...settings.providers.customProviders, definition], connections: { ...settings.providers.connections, [id]: { endpoint: endpoint.trim(), apiKey, model, protocol } } });
    } else {
      if (!command.trim() || (!/^[a-zA-Z0-9_.+-]+$/.test(command) && !/^(?:[a-zA-Z]:[\\/]|\/)/.test(command)) || !validCliPackage(manager, pkg)) { setError(t("Escribe un ejecutable y un nombre de paquete válidos, sin comandos de shell.")); return; }
      settings.updatePreferences({ customCliTools: [...settings.customCliTools, { id: `custom-cli-${crypto.randomUUID()}`, name: name.trim(), command: command.trim(), description: "", docsUrl: "", icon, methods: [{ manager, package: pkg, platforms: ["windows", "macos", "linux"], ...(manager === "uv" ? { python: "3.12" } : {}) }] }] });
    }
    onClose();
  };
  const field = (label: string, value: string, change: (value: string) => void, type = "text") => <label className="block space-y-1 text-xs"><span>{t(label)}</span><input type={type} value={value} onChange={e => change(e.target.value)} aria-label={t(label)} style={inputStyle} className={`${inputClass} w-full`} autoComplete="off" /></label>;
  return <Modal title={t(kind === "cli" ? "Añadir herramienta" : "Añadir proveedor")} onClose={onClose} onSubmit={event => { event.preventDefault(); save(); }} footer={<><Button onClick={onClose}>{t("Cancelar")}</Button><Button variant="primary" type="submit">{t("Añadir")}</Button></>}>
    <div className="space-y-3">
      {field("Nombre", name, setName)}
      {kind === "provider" ? <>
        <label className="block space-y-1 text-xs"><span>{t("Protocolo")}</span><Select value={protocol} onChange={e => setProtocol(e.target.value as ApiProtocol)} aria-label={t("Protocolo")} style={inputStyle} className={`${inputClass} w-full`}>{API_PROTOCOLS.filter(item => !["opencode", "compatible-endpoint"].includes(item)).map(item => <option key={item} value={item}>{protocolName[item]}</option>)}</Select></label>
        {field("Endpoint", endpoint, setEndpoint, "url")}{field("Clave de API", apiKey, setApiKey, "password")}{field("ID de modelo", model, setModel)}
      </> : <>
        {field("Ejecutable", command, setCommand)}
        <label className="block space-y-1 text-xs"><span>{t("Gestor")}</span><Select value={manager} onChange={e => setManager(e.target.value as CliManager)} aria-label={t("Gestor")} style={inputStyle} className={`${inputClass} w-full`}>{CLI_MANAGERS.map(item => <option key={item} value={item}>{item}</option>)}</Select></label>
        {field("Paquete", pkg, setPackage)}
      </>}
      <label className="block space-y-1 text-xs"><span>{t("Icono SVG")}</span><input type="file" accept="image/svg+xml,.svg" aria-label={t("Icono SVG")} className="block w-full text-[11px] file:mr-2 file:rounded-lg file:border-0 file:bg-[var(--secondary)] file:px-3 file:py-1.5 file:text-[var(--foreground)]" onChange={e => { void svgFile(e.target.files?.[0]).then(setIcon).catch(error => setError(String(error))); }} /></label>
      {icon && <div className="flex items-center gap-2 text-xs"><CliToolIcon id="custom-preview" icon={icon} />{name}</div>}
      {error && <p role="alert" className="text-xs text-[var(--destructive)]">{error}</p>}
    </div>
  </Modal>;
};
