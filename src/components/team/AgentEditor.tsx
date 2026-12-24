import React, { useEffect, useRef, useState } from "react";
import {
  AlarmClock,
  Bookmark,
  Bot,
  ChevronLeft,
  ChevronRight,
  Cpu,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  Layers,
  Loader2,
  MousePointerClick,
  Pencil,
  Plus,
  Puzzle,
  RefreshCcw,
  RotateCcw,
  Shield,
  Trash2,
  X,
} from "lucide-react";
import { Segmented, Select, TextInput } from "../ui/kit";
import { CliModelSelect, ModelSelect } from "../ui/ModelSelect";
import { providerName } from "../ui/ProviderIcon";
import { PROVIDER_LABEL } from "../../lib/aiProviders";
import { AvatarPicker } from "./AvatarPicker";
import { BotAvatar } from "../mascot/BotAvatar";
import { BODY_COLORS, ColorRow, EYE_COLORS, MaterialChips } from "../mascot/controls";
import { getObaBot, OBA_DEFAULT_EYES } from "../../lib/mascot/obaBots";
import { DirectoryPickerModal } from "../layout/DirectoryPickerModal";
import { EFFORT_LABEL, EFFORT_LEVELS } from "../director/directorOptions";
import { useCliEffortLevels } from "../../lib/useCliEffortLevels";
import { effortFor } from "../../lib/cliEfforts";
import { aiCliAgents, aiListModels, openInExplorer, type CliAgentInfo2 } from "../../lib/tauriBridge";
import { ACP_CLIS, CLI_LABEL, TEAM_CLIS, TEAM_PROVIDERS, emptyProfile, team, type TeamAgent, type TeamMemory, type TeamProfile } from "../../lib/team";
import { useTeamStore } from "../../store/useTeamStore";
import { BotExtensions } from "../bots/BotExtensions";
import { toast } from "../../lib/toast";

const errText = (e: unknown) => String(e).replace(/^Error:\s*/, "");

const PERMISSIONS: { id: TeamProfile["permission"]; label: string; hint: string }[] = [
  { id: "ask", label: "Pedir permiso", hint: "Cada comando o cambio con riesgo espera tu OK en el chat" },
  { id: "edits", label: "Editar sin preguntar", hint: "Edita archivos solo; lo demás (comandos, red) pide permiso" },
  { id: "full", label: "Acceso completo", hint: "Actúa sin pedir permiso. Solo para agentes de total confianza" },
];

/** The kit's Select has no look of its own: match the filled text inputs */
const selectCls = "h-9 w-full rounded-lg border border-transparent bg-neutral-900 px-3 text-[13px] text-white hover:bg-[var(--accent)]";
const area =
  "w-full resize-y rounded-lg border border-transparent bg-neutral-900 px-3 py-2 text-[13px] text-white placeholder:text-neutral-500 focus:outline-none";

/* ---------- the pieces of the settings list ---------- */

const Label: React.FC<{ children: React.ReactNode }> = ({ children }) => <span className="mb-1.5 block text-[12.5px] font-medium text-neutral-400">{children}</span>;

const Group: React.FC<{ title: string; children: React.ReactNode }> = ({ title, children }) => (
  <section className="space-y-1.5">
    <h3 className="px-1 text-[12px] font-medium text-neutral-500">{title}</h3>
    <div className="settings-card divide-y overflow-hidden rounded-xl" style={{ borderColor: "var(--border)" }}>
      {children}
    </div>
  </section>
);

/** One setting: icon, name, a short summary of its value, and a chevron that opens it */
const NavRow: React.FC<{ icon: React.ReactNode; label: string; value?: React.ReactNode; onClick?: () => void; disabled?: boolean; title?: string }> = ({ icon, label, value, onClick, disabled, title }) => (
  <button
    type="button"
    onClick={onClick}
    disabled={disabled}
    title={title}
    className="flex h-11 w-full items-center gap-2.5 px-3 text-left hover:bg-neutral-900 disabled:opacity-40 cursor-pointer"
    style={{ borderColor: "var(--border)" }}
  >
    <span className="flex h-4 w-4 shrink-0 items-center justify-center text-neutral-400">{icon}</span>
    <span className="shrink-0 text-[13px] font-medium text-white">{label}</span>
    <span className="min-w-0 flex-1 truncate text-right text-[12px] text-neutral-500">{value}</span>
    <ChevronRight className="h-3.5 w-3.5 shrink-0 text-neutral-600" />
  </button>
);

const SwitchRow: React.FC<{ icon: React.ReactNode; label: string; checked: boolean; onChange: (v: boolean) => void; title?: string }> = ({ icon, label, checked, onChange, title }) => (
  <div className="flex h-11 items-center gap-2.5 px-3" style={{ borderColor: "var(--border)" }} title={title}>
    <span className="flex h-4 w-4 shrink-0 items-center justify-center text-neutral-400">{icon}</span>
    <span className="flex-1 text-[13px] font-medium text-white">{label}</span>
    <button type="button" role="switch" aria-checked={checked} aria-label={label} data-no-press="" onClick={() => onChange(!checked)} className="ios-switch shrink-0">
      <span className="ios-switch-knob" />
    </button>
  </div>
);

type Page = "home" | "avatar" | "model" | "backups" | "instructions" | "memories" | "skills" | "threads" | "access" | "folders";

const PAGE_TITLE: Record<Exclude<Page, "home">, string> = {
  avatar: "Avatar",
  model: "Modelo",
  backups: "Modelos de respaldo",
  instructions: "Instrucciones",
  memories: "Recuerdos",
  skills: "Habilidades y MCP",
  threads: "Hilos en paralelo",
  access: "Acceso",
  folders: "Carpetas",
};

interface Props {
  /** null = new agent */
  agent: TeamAgent | null;
  onDone: (savedId?: string) => void;
  /** opens this bot's routines (the bots view owns that page) */
  onRoutines?: () => void;
}

/**
 * Settings of a team agent, as a list of grouped rows (its brain, what it knows, what it does, its rules); each row
 * opens its own page inside the panel. Profile changes wait for «Guardar»; memories are saved immediately.
 */
export const AgentEditor: React.FC<Props> = ({ agent, onDone, onRoutines }) => {
  const [form, setForm] = useState<TeamProfile>(() => (agent ? { ...agent } : emptyProfile()));
  const [page, setPage] = useState<Page>("home");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [clis, setClis] = useState<CliAgentInfo2[]>([]);
  const [endpointKey, setEndpointKey] = useState("");
  /** whether Ollama and LM Studio answer on this computer */
  const [localFound, setLocalFound] = useState<Record<string, boolean>>({});
  /** cli id -> found on the PATH (null while looking) */
  const [found, setFound] = useState<Record<string, boolean> | null>(null);
  const [memories, setMemories] = useState<TeamMemory[]>([]);
  const [memoriesLoading, setMemoriesLoading] = useState(false);
  const [addingMemory, setAddingMemory] = useState(false);
  const [memoryDraft, setMemoryDraft] = useState("");
  const [memoryBusy, setMemoryBusy] = useState(false);
  const [memoryError, setMemoryError] = useState<string | null>(null);
  const newMemoryRef = useRef<HTMLButtonElement>(null);
  const [picker, setPicker] = useState<DOMRect | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const addDirRef = useRef<HTMLButtonElement>(null);
  const refresh = useTeamStore((s) => s.refresh);
  const routinesCount = useTeamStore((s) => (agent ? s.routines.filter((r) => r.owner === agent.id).length : 0));
  // status updates replace the agent object; only a different agent should reload its memories
  const agentId = agent?.id;

  useEffect(() => {
    let alive = true;
    void aiCliAgents().then((list) => alive && setClis(list));
    for (const id of ["ollama", "lmstudio"]) {
      void aiListModels({ provider: id, endpoint: "", apiKey: "" })
        .then(() => alive && setLocalFound((f) => ({ ...f, [id]: true })))
        .catch(() => alive && setLocalFound((f) => ({ ...f, [id]: false })));
    }
    void team
      .detectClis()
      .then((f) => alive && setFound(f))
      .catch(() => {});
    if (agentId) {
      setMemoriesLoading(true);
      setMemoryError(null);
      void team.memories(agentId)
        .then((m) => alive && setMemories(m))
        .catch((e) => alive && setMemoryError(errText(e)))
        .finally(() => alive && setMemoriesLoading(false));
    }
    return () => {
      alive = false;
    };
  }, [agentId]);

  const set = <K extends keyof TeamProfile>(key: K, value: TeamProfile[K]) => setForm((f) => ({ ...f, [key]: value }));
  const installed = (id: string) => {
    if (id === "acp") return true;
    if (found && id in found) return found[id];
    return clis.length === 0 || !!clis.find((c) => c.id === id)?.installed;
  };
  const acp = ACP_CLIS.has(form.cli);
  // the levels this CLI and model accept, read from the CLI itself; ACP agents set theirs on their own
  const effortLevels = useCliEffortLevels(form.connection === "cli" && !acp ? form.cli : null, form.model || "default", EFFORT_LEVELS[form.cli] ?? []);
  const effortOptions = effortLevels?.length ? effortLevels : ["default"];
  // a level kept from another model/CLI that this one lacks becomes the nearest one it has
  useEffect(() => {
    if (!effortLevels?.length || effortLevels.includes(form.effort)) return;
    setForm((f) => ({ ...f, effort: effortFor(effortLevels, f.effort) }));
  }, [effortLevels, form.effort]);
  const cli = form.connection === "cli";

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const saved = await team.save(form);
      if (form.connection === "api" && form.provider === "custom" && endpointKey.trim()) await team.setEndpointKey(saved.id, endpointKey);
      await refresh();
      onDone(saved.id);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!agent) return;
    setBusy(true);
    try {
      await team.remove(agent.id);
      await refresh();
      onDone();
    } catch (e) {
      setError(errText(e));
      setBusy(false);
    }
  };

  const forget = async (m: TeamMemory) => {
    if (!agent || memoryBusy) return;
    setMemoryBusy(true);
    try {
      await team.forget(agent.id, m.id);
      setMemories((list) => list.filter((x) => x.id !== m.id));
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setMemoryBusy(false);
    }
  };

  const stopAddingMemory = () => {
    setAddingMemory(false);
    setMemoryDraft("");
    setMemoryError(null);
    requestAnimationFrame(() => newMemoryRef.current?.focus());
  };

  const remember = async () => {
    if (!agent || memoryBusy || !memoryDraft.trim()) return;
    setMemoryBusy(true);
    setMemoryError(null);
    try {
      const memory = await team.remember(agent.id, memoryDraft.trim());
      setMemories((list) => list.some((m) => m.id === memory.id) ? list : [...list, memory]);
      stopAddingMemory();
    } catch (e) {
      setMemoryError(errText(e));
    } finally {
      setMemoryBusy(false);
    }
  };

  /* ---------- summaries shown on the rows ---------- */

  const modelName = form.model === "default" || !form.model ? "Predeterminado" : form.model;
  const modelSummary = cli
    ? [CLI_LABEL[form.cli] ?? form.cli, modelName, acp || form.effort === "default" ? null : EFFORT_LABEL[form.effort] ?? null].filter(Boolean).join(" · ")
    : [form.provider === "custom" ? "Endpoint propio" : providerName(form.provider, PROVIDER_LABEL[form.provider as keyof typeof PROVIDER_LABEL]), modelName].join(" · ");
  const backupsCount = (form.backups ?? []).length;
  const permission = PERMISSIONS.find((p) => p.id === form.permission);
  const instructionsSummary = form.instructions.trim() ? `${form.instructions.trim().split("\n").length} líneas` : "Ninguna";

  /* ---------- each page ---------- */

  const home = (
    <div className="space-y-5">
      <div className="flex justify-center pt-2">
        <button
          type="button"
          onClick={() => setPage("avatar")}
          title="Cambiar el avatar"
          aria-label="Cambiar el avatar"
          className="relative flex h-16 w-16 items-center justify-center rounded-2xl bg-neutral-900 cursor-pointer"
        >
          {form.avatar ? <BotAvatar source={form.avatar} size={52} label={form.name || "Avatar"} /> : <Bot className="h-7 w-7 text-neutral-400" />}
          <span className="absolute -bottom-1 -right-1 flex h-5 w-5 items-center justify-center rounded-full border border-neutral-800 bg-[var(--card)] text-neutral-300 shadow">
            <Pencil className="h-2.5 w-2.5" />
          </span>
        </button>
      </div>

      <div className="space-y-3.5">
        <label className="block">
          <Label>Nombre</Label>
          <TextInput value={form.name} onChange={(e) => set("name", e.target.value)} placeholder="Ej.: Frontend" maxLength={60} autoFocus={!agent} className="h-9 text-[13px]" />
        </label>
        <label className="block">
          <Label>Título</Label>
          <TextInput value={form.title} onChange={(e) => set("title", e.target.value)} placeholder="Describe lo que hace tu bot" maxLength={120} className="h-9 text-[13px]" />
        </label>
        <label className="block">
          <Label>Descripción</Label>
          <textarea value={form.description} onChange={(e) => set("description", e.target.value)} rows={3} className={area} placeholder="Qué hace y en qué es bueno; los demás bots la leen para decidir qué encargarle" />
        </label>
      </div>

      <Group title="Cerebro">
        <NavRow icon={<Cpu className="h-4 w-4" />} label="Modelo" value={modelSummary} onClick={() => setPage("model")} />
        {cli && <NavRow icon={<RefreshCcw className="h-4 w-4" />} label="Modelos de respaldo" value={backupsCount ? `${backupsCount} ${backupsCount === 1 ? "configurado" : "configurados"}` : "Ninguno"} onClick={() => setPage("backups")} />}
      </Group>

      <Group title="Sabe">
        <NavRow icon={<FileText className="h-4 w-4" />} label="Instrucciones" value={instructionsSummary} onClick={() => setPage("instructions")} />
        {agent && <NavRow icon={<Bookmark className="h-4 w-4" />} label="Recuerdos" value={`${memories.length} ${memories.length === 1 ? "guardado" : "guardados"}`} onClick={() => setPage("memories")} />}
        {agent && cli && <NavRow icon={<Puzzle className="h-4 w-4" />} label="Habilidades y MCP" onClick={() => setPage("skills")} />}
        {agent && (
          <NavRow
            icon={<FolderOpen className="h-4 w-4" />}
            label="Archivos"
            value="Abrir su carpeta"
            title={agent.workspace}
            onClick={() => void openInExplorer(agent.workspace).catch((e) => toast(errText(e), "error"))}
          />
        )}
      </Group>

      <Group title="Hace">
        {agent && onRoutines && <NavRow icon={<AlarmClock className="h-4 w-4" />} label="Rutinas" value={`${routinesCount} ${routinesCount === 1 ? "configurada" : "configuradas"}`} onClick={onRoutines} />}
        {cli && <NavRow icon={<Layers className="h-4 w-4" />} label="Hilos en paralelo" value={String(form.taskLimit || 4)} onClick={() => setPage("threads")} />}
        {cli && (
          <SwitchRow
            icon={<MousePointerClick className="h-4 w-4" />}
            label="Controlar el ordenador"
            checked={!!form.computerUse}
            onChange={(v) => set("computerUse", v)}
            title="Puede ver tu pantalla y usar el ratón y el teclado. La primera acción de cada turno te pide permiso."
          />
        )}
      </Group>
      {cli && form.computerUse && <p className="-mt-3 px-1 text-[11px] leading-snug text-amber-300/90">Actúa como si fueras tú. Actívalo solo en bots de confianza y quédate delante mientras trabaja.</p>}

      <Group title="Reglas">
        {cli && <NavRow icon={<Shield className="h-4 w-4" />} label="Acceso" value={permission?.label} onClick={() => setPage("access")} />}
        <NavRow
          icon={<Folder className="h-4 w-4" />}
          label="Carpetas"
          value={form.projectDirs.length ? `${form.projectDirs.length} ${form.projectDirs.length === 1 ? "añadida" : "añadidas"}` : "Ninguna añadida"}
          onClick={() => setPage("folders")}
        />
      </Group>

      {agent && (
        <Group title="Conversación">
          <NavRow
            icon={<RotateCcw className="h-4 w-4" />}
            label="Conversación nueva"
            value="Olvida el hilo de la CLI"
            disabled={!agent.sessionId || agent.status !== "idle"}
            onClick={() =>
              void team
                .newSession(agent.id)
                .then(() => toast(`${agent.name} empezará una conversación nueva`))
                .catch((e) => toast(errText(e), "error"))
            }
          />
          {confirmDelete ? (
            <button type="button" disabled={busy} onClick={() => void remove()} className="flex h-11 w-full items-center gap-2.5 bg-red-500/90 px-3 text-left text-[13px] font-medium text-white hover:bg-red-500 cursor-pointer">
              <Trash2 className="h-4 w-4" /> Confirmar: borrar a {agent.name}, su carpeta y su historial
            </button>
          ) : (
            <button type="button" onClick={() => setConfirmDelete(true)} className="flex h-11 w-full items-center gap-2.5 px-3 text-left text-[13px] font-medium text-red-400 hover:bg-red-500/10 cursor-pointer">
              <Trash2 className="h-4 w-4" /> Borrar bot
            </button>
          )}
        </Group>
      )}
    </div>
  );

  const modelPage = (
    <div className="space-y-4">
      <div>
        <Label>Conexión</Label>
        <Segmented<TeamProfile["connection"]>
          value={form.connection}
          onChange={(c) => setForm((f) => ({ ...f, connection: c, model: "default" }))}
          options={[
            { value: "cli", label: "CLI" },
            { value: "api", label: "API" },
          ]}
        />
        <p className="mt-1.5 text-[11.5px] leading-snug text-neutral-500">
          {form.connection === "api" ? "Usa tu clave de Ajustes. Conversa y coordina al equipo, pero no toca archivos ni terminales." : "Usa la CLI que ya tienes iniciada: trabaja con archivos, comandos y herramientas."}
        </p>
      </div>
      {form.connection === "api" ? (
        <>
          <label className="block">
            <Label>Proveedor</Label>
            <Select
              className={selectCls}
              value={form.provider}
              onChange={(e) => setForm((f) => ({ ...f, provider: e.target.value as TeamProfile["provider"], model: "default" }))}
              aria-label="Proveedor"
              options={TEAM_PROVIDERS.map((id) => {
                const base = id === "custom" ? "Endpoint compatible con OpenAI" : providerName(id, PROVIDER_LABEL[id as keyof typeof PROVIDER_LABEL]);
                const local = id === "ollama" || id === "lmstudio" ? (localFound[id] ? " · detectado" : localFound[id] === false ? " · no detectado" : "") : "";
                const text = `${base}${local}`;
                return { value: id, label: text, text };
              })}
            />
          </label>
          <label className="block">
            <Label>Modelo</Label>
            {form.provider === "custom" ? (
              <TextInput value={form.model === "default" ? "" : form.model} onChange={(e) => set("model", e.target.value.trim() || "default")} placeholder="nombre-del-modelo" aria-label="Modelo" className="h-9" />
            ) : (
              <ModelSelect
                compact
                className="h-9 w-full"
                provider={form.provider as Exclude<TeamProfile["provider"], "custom">}
                endpoint={form.endpoint || undefined}
                value={form.model === "default" ? "" : form.model}
                onChange={(m) => set("model", m || "default")}
                aria-label="Modelo"
              />
            )}
          </label>
          {(form.provider === "custom" || form.provider === "ollama" || form.provider === "lmstudio") && (
            <label className="block">
              <Label>Dirección</Label>
              <TextInput value={form.endpoint} onChange={(e) => set("endpoint", e.target.value)} placeholder={form.provider === "custom" ? "https://…/v1" : form.provider === "ollama" ? "http://localhost:11434/v1" : "http://localhost:1234/v1"} className="h-9 font-mono" />
              <p className="mt-1.5 text-[11.5px] leading-snug text-neutral-500">
                {form.provider === "custom" ? "La de tu servidor o servicio compatible con OpenAI (por ejemplo https://mi-servidor/v1)" : "Vacía usa la de siempre en este equipo; cámbiala si lo tienes en otro puerto u ordenador"}
              </p>
            </label>
          )}
          {form.provider === "custom" && (
            <label className="block">
              <Label>Clave del endpoint</Label>
              <TextInput type="password" value={endpointKey} onChange={(e) => setEndpointKey(e.target.value)} placeholder="sk-…" autoComplete="off" className="h-9" />
              <p className="mt-1.5 text-[11.5px] leading-snug text-neutral-500">Opcional. Se guarda en el almacén de credenciales de Windows, no en el perfil.</p>
            </label>
          )}
        </>
      ) : (
        <>
          <label className="block">
            <Label>CLI</Label>
            <Select
              className={selectCls}
              value={form.cli}
              onChange={(e) => setForm((f) => ({ ...f, cli: e.target.value, model: "default", effort: "default" }))}
              aria-label="CLI"
              options={TEAM_CLIS.map((id) => {
                const text = `${CLI_LABEL[id]}${installed(id) ? "" : " (no instalado)"}`;
                return { value: id, label: text, text, disabled: !installed(id) && form.cli !== id, group: ACP_CLIS.has(id) ? "Por ACP (Agent Client Protocol)" : "Con driver propio" };
              })}
            />
          </label>
          <label className="block">
            <Label>Modelo</Label>
            {acp ? (
              <TextInput value={form.model === "default" ? "" : form.model} onChange={(e) => set("model", e.target.value.trim() || "default")} placeholder="El del agente" aria-label="Modelo" className="h-9" />
            ) : (
              <CliModelSelect compact className="h-9 w-full" agent={form.cli} installed={installed(form.cli)} value={form.model || "default"} onChange={(m) => set("model", m)} aria-label="Modelo" />
            )}
          </label>
          <label className="block">
            <Label>Esfuerzo</Label>
            <Select className={selectCls} value={effortOptions.includes(form.effort) ? form.effort : "default"} onChange={(e) => set("effort", e.target.value)} aria-label="Esfuerzo" disabled={acp || effortLevels === null}>
              {effortOptions.map((l) => (
                <option key={l} value={l}>
                  {EFFORT_LABEL[l] ?? l}
                </option>
              ))}
            </Select>
          </label>
          {form.cli === "acp" && (
            <label className="block">
              <Label>Comando del agente</Label>
              <TextInput value={form.customCommand} onChange={(e) => set("customCommand", e.target.value)} placeholder="mi-agente --acp" className="h-9 font-mono" />
              <p className="mt-1.5 text-[11.5px] leading-snug text-neutral-500">El programa y sus argumentos para que hable ACP por stdio. Ej.: npx -y @zed-industries/claude-code-acp</p>
            </label>
          )}
        </>
      )}
    </div>
  );

  const backupsPage = (
    <div className="space-y-3">
      <p className="text-[12px] leading-relaxed text-neutral-500">
        Si su cuenta llega al límite de uso, el turno sigue con el primero que funcione (en una sesión nueva que lee la conversación reciente). Durante 30 min va directo al respaldo.
      </p>
      {(form.backups ?? []).map((b, i) => (
        <div key={i} className="flex items-center gap-2">
          <span className="w-4 text-right text-[11px] text-neutral-500">{i + 1}</span>
          <div className="w-40 shrink-0">
            <Select
              className={selectCls}
              value={b.cli}
              onChange={(e) => set("backups", form.backups.map((x, j) => (j === i ? { cli: e.target.value, model: "default" } : x)))}
              aria-label="Motor de respaldo"
              options={TEAM_CLIS.filter((id) => id !== "acp").map((id) => {
                const text = `${CLI_LABEL[id]}${installed(id) ? "" : " (no instalado)"}`;
                return { value: id, label: text, text, disabled: !installed(id) && b.cli !== id };
              })}
            />
          </div>
          <TextInput
            value={b.model === "default" ? "" : b.model}
            onChange={(e) => set("backups", form.backups.map((x, j) => (j === i ? { ...x, model: e.target.value.trim() || "default" } : x)))}
            placeholder="Modelo (el suyo)"
            aria-label="Modelo de respaldo"
            className="h-9"
          />
          <button type="button" onClick={() => set("backups", form.backups.filter((_, j) => j !== i))} aria-label="Quitar este respaldo" className="text-neutral-500 hover:text-white cursor-pointer">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ))}
      {(form.backups ?? []).length < 3 && (
        <button
          type="button"
          onClick={() => set("backups", [...(form.backups ?? []), { cli: TEAM_CLIS.find((id) => id !== form.cli && id !== "acp" && installed(id)) ?? "codex", model: "default" }])}
          className="flex h-9 items-center gap-1.5 rounded-lg border border-dashed border-neutral-700 px-3 text-[12px] text-neutral-400 hover:text-white cursor-pointer"
        >
          + Añadir respaldo
        </button>
      )}
    </div>
  );

  const instructionsPage = (
    <div className="space-y-2">
      <p className="text-[12px] leading-relaxed text-neutral-500">Tus reglas fijas para este bot: estilo, proyectos, qué debe consultar antes.</p>
      <textarea
        value={form.instructions}
        onChange={(e) => set("instructions", e.target.value)}
        rows={16}
        autoFocus
        className={`${area} font-mono text-[12px]`}
        placeholder={"- Responde en español\n- Usa pnpm\n- No hagas commits sin preguntar"}
      />
    </div>
  );

  const memoriesPage = (
    <div className="space-y-3">
      <p className="text-[12px] leading-relaxed text-neutral-500">Lo que aprende el bot y lo que añades tú. Los recuerdos se guardan al instante y los lee en cada turno.</p>
      {memoryError && <p role="alert" className="text-[12px] leading-relaxed text-red-400 break-words">{memoryError}</p>}
      {addingMemory ? (
        <div className="space-y-2">
          <label className="block">
            <Label>Nuevo recuerdo</Label>
            <textarea
              value={memoryDraft}
              onChange={(e) => setMemoryDraft(e.target.value)}
              rows={4}
              maxLength={2000}
              disabled={memoryBusy}
              autoFocus
              aria-label="Nuevo recuerdo"
              placeholder="Añade un dato o una preferencia que quieras conservar"
              className={`${area} focus-visible:ring-2 focus-visible:ring-[var(--tint)] disabled:opacity-50`}
            />
          </label>
          <div className="flex items-center justify-end gap-2">
            <button type="button" disabled={memoryBusy} onClick={stopAddingMemory} className="btn-soft h-8 rounded-full px-3 text-[12px] disabled:opacity-50 cursor-pointer">Cancelar</button>
            <button type="button" disabled={memoryBusy || !memoryDraft.trim()} onClick={() => void remember()} className="btn-tint flex h-8 items-center gap-1.5 rounded-full px-3 text-[12px] font-medium disabled:opacity-50 cursor-pointer">
              {memoryBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Guardar recuerdo
            </button>
          </div>
        </div>
      ) : (
        <button ref={newMemoryRef} type="button" disabled={memoriesLoading || memoryBusy} onClick={() => { setMemoryError(null); setAddingMemory(true); }} className="btn-soft flex h-9 w-full items-center gap-2 rounded-lg px-3 text-left text-[12.5px] font-medium disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--tint)] cursor-pointer">
          <Plus className="h-4 w-4" /> Nuevo recuerdo
        </button>
      )}
      {memoriesLoading ? (
        <p role="status" className="text-[12px] text-neutral-500">Cargando recuerdos…</p>
      ) : memories.length === 0 ? (
        <p className="rounded-lg border border-dashed border-neutral-700 px-3 py-3 text-[12px] text-neutral-500">Todavía no ha guardado nada.</p>
      ) : (
        <div className="space-y-1.5">
          {memories.map((m) => (
            <div key={m.id} className="flex items-start gap-2 rounded-lg bg-neutral-900 px-3 py-2 text-[12px] text-neutral-300">
              <span className="min-w-0 flex-1 select-text whitespace-pre-wrap break-words">{m.text}</span>
              <button type="button" disabled={memoryBusy} onClick={() => void forget(m)} title="Olvidar" aria-label="Olvidar" className="mt-0.5 text-neutral-500 hover:text-red-300 disabled:opacity-50 cursor-pointer">
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );

  const threadsPage = (
    <div className="space-y-2">
      <p className="text-[12px] leading-relaxed text-neutral-500">Cuántos hilos secundarios puede trabajar a la vez, además de su chat.</p>
      <Select className={selectCls} value={String(form.taskLimit || 4)} onChange={(e) => set("taskLimit", Number(e.target.value))} aria-label="Hilos en paralelo">
        {[1, 2, 3, 4, 5, 6, 7, 8].map((n) => (
          <option key={n} value={n}>
            {n}
          </option>
        ))}
      </Select>
    </div>
  );

  const accessPage = (
    <div className="space-y-2">
      <div className="settings-card divide-y overflow-hidden rounded-xl" role="radiogroup" aria-label="Acceso" style={{ borderColor: "var(--border)" }}>
        {PERMISSIONS.map((p) => (
          <button
            key={p.id}
            type="button"
            role="radio"
            aria-checked={form.permission === p.id}
            onClick={() => set("permission", p.id)}
            className="flex w-full items-start gap-3 px-3 py-2.5 text-left hover:bg-neutral-900 cursor-pointer"
            style={{ borderColor: "var(--border)" }}
          >
            <span className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${form.permission === p.id ? "border-[var(--tint)] bg-[var(--tint)]" : "border-neutral-600"}`}>
              {form.permission === p.id && <span className="h-1.5 w-1.5 rounded-full bg-white" />}
            </span>
            <span className="min-w-0">
              <span className={`block text-[13px] font-medium ${p.id === "full" && form.permission === p.id ? "text-amber-300" : "text-white"}`}>{p.label}</span>
              <span className="block text-[11.5px] leading-snug text-neutral-500">{p.hint}</span>
            </span>
          </button>
        ))}
      </div>
      {form.cli === "codex" && form.permission !== "full" && (
        <p className="text-[11.5px] leading-snug text-neutral-500">Codex no puede preguntar a mitad de un turno: trabaja en su carpeta y en las de proyecto, y lo que salga de ahí falla en vez de ejecutarse.</p>
      )}
      {(form.cli === "opencode" || form.cli === "antigravity") && form.permission !== "full" && (
        <p className="text-[11.5px] leading-snug text-neutral-500">{`${CLI_LABEL[form.cli]} no puede preguntar a mitad de un turno: «Pedir permiso» lo deja en solo lectura y «Editar sin preguntar» edita archivos pero no ejecuta comandos.`}</p>
      )}
      {acp && form.permission !== "full" && (
        <p className="text-[11.5px] leading-snug text-neutral-500">Los agentes ACP piden permiso por el protocolo: lee, busca y piensa sin preguntar; lo demás te lo pregunta Maquina en el chat.</p>
      )}
      {form.cli === "antigravity" && (
        <p className="text-[11.5px] leading-snug text-neutral-500">Antigravity trabaja sin las herramientas de equipo de Maquina (enviar mensajes, recuerdos): solo responde a quien le escribe.</p>
      )}
    </div>
  );

  const foldersPage = (
    <div className="space-y-2">
      <p className="text-[12px] leading-relaxed text-neutral-500">Además de la suya propia, dónde puede leer y escribir.</p>
      {form.projectDirs.map((d) => (
        <div key={d} className="flex items-center gap-2 rounded-lg bg-neutral-900 px-3 py-2 font-mono text-[11.5px] text-neutral-300">
          <Folder className="h-3.5 w-3.5 shrink-0 text-neutral-500" />
          <span className="min-w-0 flex-1 truncate" title={d}>
            {d}
          </span>
          <button type="button" onClick={() => set("projectDirs", form.projectDirs.filter((x) => x !== d))} aria-label={`Quitar ${d}`} className="text-neutral-500 hover:text-white cursor-pointer">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ))}
      <button
        ref={addDirRef}
        type="button"
        onClick={(e) => setPicker(e.currentTarget.getBoundingClientRect())}
        className="flex h-9 items-center gap-1.5 rounded-lg border border-dashed border-neutral-700 px-3 text-[12px] text-neutral-400 hover:text-white cursor-pointer"
      >
        <FolderPlus className="h-3.5 w-3.5" /> Añadir carpeta
      </button>
    </div>
  );

  const body =
    page === "home" ? home
    : page === "avatar" ? (
      <div className="space-y-4">
        {form.avatar?.kind === "oba" && (() => {
          const look = form.avatar;
          const base = getObaBot(look.id);
          const own = { color: base?.color ?? look.color, eyeColor: base?.eyeLook?.color ?? OBA_DEFAULT_EYES };
          const changed = look.color.toLowerCase() !== own.color.toLowerCase() || look.eyeColor.toLowerCase() !== own.eyeColor.toLowerCase();
          return (
            <section className="settings-card space-y-3 rounded-xl p-3">
              <div className="flex justify-center">
                <BotAvatar source={look} size={96} label={form.name || "Avatar"} interactive />
              </div>
              <ColorRow label="Cuerpo" value={look.color} onChange={(c) => set("avatar", { ...look, color: c })} palette={BODY_COLORS} />
              <ColorRow label="Ojos" value={look.eyeColor} onChange={(c) => set("avatar", { ...look, eyeColor: c })} palette={EYE_COLORS} />
              <div className="space-y-1.5">
                <div className="px-1 text-xs text-neutral-200">Material</div>
                <MaterialChips value={look.material} onChange={(m) => set("avatar", { ...look, material: m })} />
              </div>
              {changed && (
                <button type="button" onClick={() => set("avatar", { ...look, ...own })} className="btn-soft ml-1 flex h-7 items-center gap-1.5 rounded-full px-3 text-[11.5px] font-medium cursor-pointer">
                  <RotateCcw className="h-3 w-3" /> Colores originales
                </button>
              )}
            </section>
          );
        })()}
        <p className="text-[12px] leading-relaxed text-neutral-500">Su cara en el chat y en el escritorio cuando lo eliges como bot activo.</p>
        <AvatarPicker value={form.avatar} onChange={(a) => set("avatar", a)} />
      </div>
    )
    : page === "model" ? modelPage
    : page === "backups" ? backupsPage
    : page === "instructions" ? instructionsPage
    : page === "memories" ? memoriesPage
    : page === "skills" && agent ? <BotExtensions agentId={agent.id} cli={form.cli} />
    : page === "threads" ? threadsPage
    : page === "access" ? accessPage
    : page === "folders" ? foldersPage
    : home;

  return (
    <form
      className="flex h-full min-h-0 w-full flex-col"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      {page !== "home" && (
        <div className="flex h-11 shrink-0 items-center gap-1 border-b border-neutral-800 px-2">
          <button type="button" onClick={() => setPage("home")} className="flex h-8 items-center gap-1 rounded-lg px-2 text-[13px] text-[var(--tint)] hover:bg-neutral-900 cursor-pointer">
            <ChevronLeft className="h-4 w-4" /> Ajustes
          </button>
          <span className="flex-1 truncate text-center text-[13px] font-semibold text-white">{PAGE_TITLE[page]}</span>
          <span className="w-[84px]" />
        </div>
      )}

      <div key={page} className="view-enter min-h-0 flex-1 overflow-y-auto px-4 py-4">
        {body}
      </div>

      <div className="shrink-0 space-y-2 border-t border-neutral-800 px-4 py-3">
        {error && <p className="text-xs leading-relaxed text-red-400 break-words">{error}</p>}
        <div className="flex items-center gap-2">
          <span className="flex-1" />
          <button type="button" disabled={memoryBusy} onClick={() => onDone()} className="btn-soft h-8 rounded-full px-4 text-[12.5px] font-medium disabled:opacity-50 cursor-pointer">
            Cancelar
          </button>
          <button type="submit" disabled={busy || memoryBusy || !form.name.trim()} className="btn-tint flex h-8 items-center gap-2 rounded-full px-4 text-[12.5px] font-medium disabled:opacity-50 cursor-pointer">
            {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {agent ? "Guardar" : "Crear bot"}
          </button>
        </div>
      </div>

      <DirectoryPickerModal
        open={!!picker}
        anchor={picker}
        initialPath={form.projectDirs[form.projectDirs.length - 1] ?? "D:\\"}
        ignoreEl={addDirRef.current}
        onClose={() => setPicker(null)}
        onSelect={(path) => {
          if (path && !form.projectDirs.some((d) => d.toLowerCase() === path.toLowerCase())) set("projectDirs", [...form.projectDirs, path]);
          setPicker(null);
        }}
      />
    </form>
  );
};
