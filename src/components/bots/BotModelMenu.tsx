import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Clock, Plus, Search, SlidersHorizontal } from "lucide-react";
import { PopoverBranches, Select } from "../ui/kit";
import { useModelList } from "../ui/ModelSelect";
import { ProviderIcon } from "../ui/ProviderIcon";
import { AGENTS, Logo } from "../layout/AgentLauncher";
import { EFFORT_LEVELS } from "../director/directorOptions";
import { aiCliAgents, aiCliModels, aiListModels } from "../../lib/tauriBridge";
import { ACP_CLIS, CLI_LABEL, TEAM_CLIS, team, type TeamAgent, type TeamProvider } from "../../lib/team";
import { KEY_PROVIDERS, PROVIDER_LABEL, providerCredentials, providerIds, providerLabel, type ProviderId } from "../../lib/aiProviders";
import { useTeamStore } from "../../store/useTeamStore";
import { useSettingsStore } from "../../store/useSettingsStore";
import { toast } from "../../lib/toast";
import { botModelPatch, modelEffort } from "../../lib/botModelChoice";
import { cliEffortLevels, LIVE_EFFORT_CLIS, peekCliEffortLevels } from "../../lib/cliEfforts";
import { pickerList, pickerRows, prettyModelName, type PickerGroup, type PickerRow } from "../../lib/modelPicker";

/** Short, readable model name: "claude-opus-5-5" -> "Claude Opus 5.5" */
export const modelLabel = prettyModelName;

const EFFORT_SHORT: Record<string, string> = {
  default: "Predeterminado",
  none: "Sin razonamiento",
  minimal: "Mínimo",
  low: "Bajo",
  medium: "Medio",
  high: "Alto",
  xhigh: "Muy alto",
  max: "Máximo",
  ultra: "Ultra",
};

/** Rail order: agent CLIs first, then API providers */
const CLI_ORDER = ["claude", "codex", "opencode", "gemini", "antigravity", "cursor", "cline", "kimi", "qwen", "devin", "copilot", "goose", "hermes", "acp"];
const API_ORDER: TeamProvider[] = ["anthropic", "openai", "gemini", "deepseek", "openrouter", "opencode", "ollama", "lmstudio", "custom"];

type Status = "ok" | "checking" | "missing" | "nokey";

interface Tab {
  key: string;
  connection: "cli" | "api";
  id: string;
  name: string;
  status: Status;
  /** Second line under the name, and in the rail tooltip */
  summary: string;
  /** The model is typed, not listed (ACP agents, custom endpoints) */
  freeForm: boolean;
}

interface Runtime {
  connection: TeamAgent["connection"];
  cli: string;
  provider: TeamAgent["provider"];
  model: string;
  effort: string;
  endpoint: string;
}

const runtimeOf = (a: Runtime): Runtime => ({ connection: a.connection, cli: a.cli, provider: a.provider, model: a.model, effort: a.effort, endpoint: a.endpoint });
const tabKeyOf = (r: Runtime) => (r.connection === "api" ? `api:${r.provider}` : `cli:${r.cli}`);
const sameRuntime = (a: Runtime, b: Runtime) => tabKeyOf(a) === tabKeyOf(b) && a.model === b.model && (a.connection === "api" || a.effort === b.effort);
/**
 * The efforts on offer for a model of this entry. Claude Code, Codex, OpenCode and Antigravity report their own per
 * model (cliEfforts); until that answer is in, the fixed list (none for OpenCode, whose levels are model variants).
 */
const effortLevels = (tab: Pick<Tab, "connection" | "id">, model = "") => {
  if (tab.connection !== "cli") return [];
  if (!LIVE_EFFORT_CLIS.has(tab.id)) return EFFORT_LEVELS[tab.id] ?? [];
  return peekCliEffortLevels(tab.id, model || "default") ?? (tab.id === "opencode" ? [] : EFFORT_LEVELS[tab.id] ?? []);
};
const errText = (e: unknown) => String(e).replace(/^Error:\s*/, "");

const STATUS_LABEL: Record<Exclude<Status, "ok">, string> = {
  checking: "Comprobando",
  missing: "No está instalado",
  nokey: "Falta la clave",
};

/** The logo of a rail entry: the CLI's own mark, the provider's mark, a sliders glyph for custom, or its initial */
const TabLogo: React.FC<{ tab: Pick<Tab, "connection" | "id" | "name">; className?: string }> = ({ tab, className = "h-[19px] w-[19px]" }) => {
  if (tab.connection === "api" && tab.id === "custom") return <SlidersHorizontal className={className} aria-hidden />;
  const cli = tab.connection === "cli" ? AGENTS.find((a) => a.id === tab.id && a.logo) : undefined;
  if (cli) return <Logo agent={cli} className={className} />;
  if (tab.id in PROVIDER_LABEL && tab.id !== "custom") return <ProviderIcon provider={tab.id as ProviderId} className={className} />;
  return (
    <span aria-hidden className={`mp-initial ${className}`}>
      {tab.name.charAt(0)}
    </span>
  );
};

function runtimeText(r: Runtime, names: Map<string, string>) {
  const model = names.get(`${tabKeyOf(r)}|${r.model}`) ?? prettyModelName(r.model);
  const effort = r.connection === "cli" && r.effort !== "default" && effortLevels({ connection: "cli", id: r.cli }, r.model).includes(r.effort) ? EFFORT_SHORT[r.effort] ?? r.effort : "";
  return { model, effort };
}

/**
 * The bot's brain in the chat header: a pill with the provider logo, model and effort. It opens a panel with a rail
 * of providers on the left and the chosen provider's models on the right, with search, an "older models" fold and
 * the effort at the bottom. Every change shows at once and is saved right away; it applies from the next turn.
 */
export const BotModelMenu: React.FC<{ agent: TeamAgent }> = ({ agent }) => {
  const refresh = useTeamStore((s) => s.refresh);
  const providers = useSettingsStore((s) => s.providers);
  const openSettings = useSettingsStore((s) => s.openSettings);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const branches = useRef(new Set<HTMLElement>());
  const returnFocus = useRef<HTMLElement | null>(null);

  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const [closing, setClosing] = useState(false);
  const [installed, setInstalled] = useState<Set<string> | null>(null);
  const [tabKey, setTabKey] = useState("");
  const [frozen, setFrozen] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [queued, setQueued] = useState<Record<string, string>>({});
  const [olderOpen, setOlderOpen] = useState<Set<string>>(() => new Set());
  /** What the trigger and panel show while a save is in flight */
  const [optimistic, setOptimistic] = useState<Runtime | null>(null);
  const saveSeq = useRef(0);
  const saveChain = useRef<Promise<unknown>>(Promise.resolve());
  /** model names seen in lists, so the pill reads the provider's own name */
  const [names, setNames] = useState<Map<string, string>>(() => new Map());

  const stored = runtimeOf(agent);
  const shown = optimistic ?? stored;
  const open = !!anchor;

  // a change made elsewhere (or another bot) drops the optimistic copy and the panel
  useEffect(() => {
    setOptimistic(null);
    setAnchor(null);
    setQueued({});
    saveSeq.current++;
  }, [agent.id]);

  /* ---------- which CLIs are installed ---------- */
  const detect = useCallback(() => {
    void Promise.allSettled([aiCliAgents(), team.detectClis()]).then(([drivers, detected]) => {
      const ids = new Set<string>();
      if (drivers.status === "fulfilled") drivers.value.filter((c) => c.installed).forEach((c) => ids.add(c.id));
      if (detected.status === "fulfilled") Object.entries(detected.value).filter(([, found]) => found).forEach(([id]) => ids.add(id));
      setInstalled(ids);
    });
  }, []);
  useEffect(() => detect(), [detect]);

  /* ---------- rail entries ---------- */
  const allTabs = useMemo<Tab[]>(() => {
    const tabs: Tab[] = [];
    for (const id of CLI_ORDER) {
      if (!(TEAM_CLIS as readonly string[]).includes(id)) continue;
      if (id === "acp" && !agent.customCommand) continue;
      const name = id === "acp" ? "Agente propio" : CLI_LABEL[id] ?? id;
      const status: Status = id === "acp" ? "ok" : installed === null ? "checking" : installed.has(id) ? "ok" : "missing";
      tabs.push({
        key: `cli:${id}`,
        connection: "cli",
        id,
        name,
        status,
        summary: status === "ok" ? `${name} listo` : STATUS_LABEL[status],
        freeForm: ACP_CLIS.has(id),
      });
    }
    for (const id of [...new Set([...API_ORDER, ...providerIds(providers)])]) {
      if (id === "custom" && !(agent.connection === "api" && agent.provider === "custom") && !agent.endpoint) continue;
      const name = id === "custom" ? "Personalizado" : `${providerLabel(id, providers)}${id === "gemini" || id === "opencode" ? " (API)" : ""}`;
      const key = id === "custom" ? "" : providerCredentials(id, providers).apiKey;
      const status: Status = KEY_PROVIDERS.includes(id as ProviderId) && !key ? "nokey" : "ok";
      const local = id === "ollama" || id === "lmstudio";
      tabs.push({
        key: `api:${id}`,
        connection: "api",
        id,
        name,
        status,
        summary: status === "nokey" ? STATUS_LABEL.nokey : id === "custom" ? agent.endpoint || "Endpoint propio" : local ? "En este equipo" : "API con tu clave",
        freeForm: id === "custom",
      });
    }
    return tabs;
  }, [agent.customCommand, agent.connection, agent.provider, agent.endpoint, installed, providers]);

  const currentKey = tabKeyOf(shown);
  const visibleKeys = useMemo(() => {
    const usable = allTabs.filter((t) => t.status === "ok" || t.status === "checking").map((t) => t.key);
    if (!usable.length) return allTabs.map((t) => t.key);
    return allTabs.filter((t) => usable.includes(t.key) || t.key === currentKey).map((t) => t.key);
  }, [allTabs, currentKey]);
  // the entries listed when the panel opened stay until it closes, so nothing vanishes under the pointer
  const railTabs = allTabs.filter((t) => (open ? frozen.includes(t.key) || t.key === currentKey : visibleKeys.includes(t.key)));
  const tab = railTabs.find((t) => t.key === tabKey) ?? railTabs.find((t) => t.key === currentKey) ?? railTabs[0];
  const shownTab = allTabs.find((t) => t.key === currentKey);

  /* ---------- the models of the selected entry ---------- */
  const cliBlocked = !tab || tab.connection !== "cli" || tab.freeForm || tab.status !== "ok";
  const cliList = useModelList(`cli|${tab?.connection === "cli" ? tab.id : ""}`, () => aiCliModels(tab!.id), cliBlocked);
  const apiProvider = tab?.connection === "api" && tab.id !== "custom" ? (tab.id as ProviderId) : null;
  const creds = apiProvider ? providerCredentials(apiProvider, providers) : null;
  const apiEndpoint = apiProvider && agent.connection === "api" && agent.provider === apiProvider && agent.endpoint ? agent.endpoint : creds?.endpoint ?? "";
  const apiBlocked = !apiProvider || tab!.status !== "ok";
  const apiList = useModelList(
    `${apiProvider ?? ""}|${apiEndpoint}|${creds?.apiKey ?? ""}`,
    () => aiListModels({ provider: apiProvider!, endpoint: apiEndpoint, apiKey: creds?.apiKey ?? "", protocol: creds?.protocol }),
    apiBlocked
  );
  const list = tab?.connection === "cli" ? cliList : apiList;
  const source = tab ? (tab.connection === "api" ? tab.id : tab.id) : "";

  const rows = useMemo<PickerRow[]>(() => {
    if (!tab) return [];
    if (tab.freeForm) {
      const own = tab.key === currentKey && shown.model && shown.model !== "default" ? [{ id: shown.model, name: shown.model }] : [];
      return pickerRows(own, source);
    }
    return pickerRows(list.models, source);
  }, [tab, list.models, source, currentKey, shown.model]);

  // remember the provider's names so the pill can read them
  useEffect(() => {
    if (!tab || !list.models.length) return;
    setNames((prev) => {
      const next = new Map(prev);
      for (const r of pickerRows(list.models, source)) next.set(`${tab.key}|${r.id}`, r.name);
      return next;
    });
  }, [tab, list.models, source]);

  const selectedId = tab && tab.key === currentKey ? shown.model : "";
  const view = useMemo(() => pickerList(rows, selectedId, query), [rows, selectedId, query]);
  const hasDefaultRow = !!tab && tab.connection === "cli";
  const defaultMatches = !query.trim() || "predeterminado default".includes(query.trim().toLowerCase());
  const typed = query.trim();
  const offerTyped = !!tab && tab.freeForm && !!typed && !rows.some((r) => r.id === typed);

  // the efforts of the models in play: the bot's own (for the pill) and the one the effort row of this entry uses
  const [, setEffortsLoaded] = useState(0);
  const effortTargets = [
    shown.connection === "cli" && LIVE_EFFORT_CLIS.has(shown.cli) ? `${shown.cli}\t${shown.model || "default"}` : "",
    open && tab?.connection === "cli" && LIVE_EFFORT_CLIS.has(tab.id)
      ? `${tab.id}\t${(tab.key === currentKey ? shown.model : view.main[0]?.rows[0]?.id) || "default"}`
      : "",
  ].filter((t) => t && !peekCliEffortLevels(...(t.split("\t") as [string, string])));
  const effortKey = effortTargets.join("\n");
  useEffect(() => {
    if (!effortKey) return;
    let alive = true;
    void Promise.all(effortKey.split("\n").map((t) => cliEffortLevels(...(t.split("\t") as [string, string])))).then(
      () => alive && setEffortsLoaded((n) => n + 1)
    );
    return () => {
      alive = false;
    };
  }, [effortKey]);

  /* ---------- open / close ---------- */
  const close = useCallback(() => {
    if (!anchor || closing) return;
    setClosing(true);
    window.setTimeout(() => {
      setAnchor(null);
      setClosing(false);
      const target = returnFocus.current;
      const active = document.activeElement;
      // focus goes back unless the user has put it somewhere on purpose meanwhile
      if (target && (!active || active === document.body || panelRef.current?.contains(active) || active === triggerRef.current)) target.focus();
    }, 150);
  }, [anchor, closing]);

  const openPanel = () => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    returnFocus.current = (document.activeElement as HTMLElement) ?? triggerRef.current;
    setQuery("");
    setQueued({});
    setFrozen(visibleKeys);
    setTabKey(currentKey);
    detect();
    setAnchor(rect);
  };

  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => {
      const t = e.target as Node;
      if (panelRef.current?.contains(t) || triggerRef.current?.contains(t) || [...branches.current].some((b) => b.contains(t))) return;
      close();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || branches.current.size) return;
      e.stopPropagation();
      e.preventDefault();
      close();
    };
    const resize = () => close();
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("resize", resize);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("resize", resize);
    };
  }, [open, close]);

  // focus lands on the selected rail entry
  useLayoutEffect(() => {
    if (!open || closing) return;
    panelRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
    // only on open
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  /* ---------- saving ---------- */
  const save = (next: Runtime, failText: string) => {
    const seq = ++saveSeq.current;
    const agentId = agent.id;
    setOptimistic(next);
    saveChain.current = saveChain.current
      .catch(() => undefined)
      .then(async () => {
        // a newer pick replaces this one, and leaving the bot drops it
        if (seq !== saveSeq.current) return;
        const latest = useTeamStore.getState().agents.find((a) => a.id === agentId);
        if (!latest) return;
        try {
          await team.save({ ...latest, ...botModelPatch(next) });
          await refresh();
          if (seq === saveSeq.current) setOptimistic(null);
        } catch (e) {
          if (seq !== saveSeq.current) return;
          setOptimistic(null);
          toast(`${failText} ${errText(e) ? `(${errText(e)})` : ""}`.trim(), "error");
        }
      });
  };

  /** The model the effort row of an entry applies to: the bot's own on its entry, else the first one listed */
  const effortModel = (t: Tab) => (t.key === currentKey ? shown.model : t.key === tab?.key ? view.main[0]?.rows[0]?.id ?? "" : "");

  /** The effort a pick on this entry would keep: queued there, else the bot's own if the model takes it, else default */
  const effortFor = (t: Tab, levels: string[]) => {
    if (!levels.length) return "default";
    const q = t.key !== currentKey ? queued[t.key] : undefined;
    return q && levels.includes(q) ? q : modelEffort(levels, shown.effort);
  };
  const tabEffort = (t: Tab) => {
    const levels = effortLevels(t, effortModel(t));
    return t.key === currentKey ? (levels.includes(shown.effort) ? shown.effort : "default") : effortFor(t, levels);
  };

  const pick = async (t: Tab, model: string) => {
    if (t.status !== "ok" || (t.key === currentKey && model === shown.model)) return;
    const levels = t.connection === "cli" && LIVE_EFFORT_CLIS.has(t.id) ? await cliEffortLevels(t.id, model || "default") : effortLevels(t);
    const effort = t.connection === "cli" ? effortFor(t, levels) : "default";
    const sameProvider = t.key === tabKeyOf(stored);
    save(
      {
        connection: t.connection,
        cli: t.connection === "cli" ? t.id : shown.cli,
        provider: t.connection === "api" ? (t.id as TeamProvider) : shown.provider,
        model: model || "default",
        effort: levels.length ? effort : "default",
        endpoint: t.connection === "cli" ? stored.endpoint : sameProvider ? stored.endpoint : "",
      },
      "No se pudo cambiar el modelo. Inténtalo de nuevo."
    );
    setQuery("");
    // without an effort to set there is nothing left to do here
    if (levels.length <= 1) close();
  };

  const changeEffort = (t: Tab, effort: string) => {
    if (!effortLevels(t, effortModel(t)).includes(effort)) return;
    if (t.key !== currentKey) {
      setQueued((q) => ({ ...q, [t.key]: effort }));
      return;
    }
    save({ ...shown, effort }, "No se pudo cambiar el esfuerzo. Inténtalo de nuevo.");
  };

  /* ---------- "after this turn" ---------- */
  const working = agent.running.length > 0;
  const turnRuntime = useRef<Runtime | null>(null);
  if (working && !turnRuntime.current) turnRuntime.current = stored;
  if (!working && turnRuntime.current) turnRuntime.current = null;
  const pendingFrom = working && turnRuntime.current && !sameRuntime(turnRuntime.current, shown) ? turnRuntime.current : null;

  /* ---------- keyboard ---------- */
  const onRailKey = (e: React.KeyboardEvent) => {
    const keys = ["ArrowUp", "ArrowLeft", "ArrowDown", "ArrowRight", "Home", "End"];
    if (!keys.includes(e.key) || !railTabs.length) return;
    e.preventDefault();
    const i = Math.max(0, railTabs.findIndex((t) => t.key === tab?.key));
    const n = railTabs.length;
    const next = e.key === "Home" ? 0 : e.key === "End" ? n - 1 : e.key === "ArrowUp" || e.key === "ArrowLeft" ? (i - 1 + n) % n : (i + 1) % n;
    selectTab(railTabs[next].key);
    window.requestAnimationFrame(() => panelRef.current?.querySelector<HTMLElement>(`[data-tab="${railTabs[next].key}"]`)?.focus());
  };

  const typeahead = useRef({ text: "", at: 0 });
  const onListKey = (e: React.KeyboardEvent) => {
    const options = [...(panelRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]:not([aria-disabled="true"])') ?? [])];
    if (!options.length) return;
    const i = options.indexOf(document.activeElement as HTMLButtonElement);
    let next = -1;
    if (e.key === "ArrowDown") next = (i + 1) % options.length;
    else if (e.key === "ArrowUp") next = (i - 1 + options.length) % options.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = options.length - 1;
    else if (e.key.length === 1 && /\S/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const now = Date.now();
      const ta = typeahead.current;
      ta.text = now - ta.at > 700 ? e.key.toLowerCase() : ta.text + e.key.toLowerCase();
      ta.at = now;
      const from = i < 0 ? 0 : i + (ta.text.length === 1 ? 1 : 0);
      for (let k = 0; k < options.length; k++) {
        const o = options[(from + k) % options.length];
        if ((o.dataset.name ?? "").toLowerCase().startsWith(ta.text)) {
          next = (from + k) % options.length;
          break;
        }
      }
    } else return;
    e.preventDefault();
    if (next >= 0) options[next].focus();
  };

  const selectTab = (key: string) => {
    setTabKey(key);
    setQuery("");
  };

  /* ---------- scroll fades ---------- */
  const scrollRef = useRef<HTMLDivElement>(null);
  const [fade, setFade] = useState({ top: false, bottom: false });
  const measureFade = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const top = el.scrollTop > 2;
    const bottom = el.scrollTop + el.clientHeight < el.scrollHeight - 2;
    setFade((f) => (f.top === top && f.bottom === bottom ? f : { top, bottom }));
  }, []);
  useLayoutEffect(measureFade, [measureFade, view, tab?.key, open, olderOpen, list.loading]);

  /* ---------- drawing ---------- */
  const pill = runtimeText(shown, names);
  const providerName = shownTab?.name ?? (shown.connection === "api" ? PROVIDER_LABEL[shown.provider as ProviderId] ?? shown.provider : CLI_LABEL[shown.cli] ?? shown.cli);
  const titleParts = [providerName, pill.model, pill.effort].filter(Boolean).join(" · ");
  const logoTab = { connection: shown.connection, id: shown.connection === "api" ? shown.provider : shown.cli, name: providerName };

  const renderRow = (t: Tab, r: { id: string; name: string; free?: boolean; isDefault?: boolean }) => {
    const selected = t.key === currentKey && (r.id === shown.model || (r.isDefault && (!shown.model || shown.model === "default")));
    const disabled = t.status !== "ok";
    const label = [r.name, r.isDefault ? "predeterminado" : "", r.free ? "gratis" : ""].filter(Boolean).join(", ");
    return (
      <button
        key={`${t.key}|${r.id}`}
        type="button"
        role="option"
        aria-selected={selected}
        aria-disabled={disabled || undefined}
        aria-label={label}
        data-name={r.name}
        tabIndex={-1}
        onClick={() => !disabled && void pick(t, r.id)}
        className={`mp-row ${selected ? "is-selected" : ""}`}
      >
        <span className="mp-check" aria-hidden>
          <Check className="h-[11px] w-[11px]" strokeWidth={3} />
        </span>
        <span className="mp-row-name">{r.name}</span>
        {r.free && <span className="mp-tag">Gratis</span>}
      </button>
    );
  };

  const renderGroups = (t: Tab, groups: PickerGroup[], label: string) =>
    groups.map((g) => (
      <div key={`${label}|${g.name}`} role="group" aria-label={g.name || undefined}>
        {g.name && <div className="mp-group">{g.name}</div>}
        {g.rows.map((r) => renderRow(t, r))}
      </div>
    ));

  const levels = tab ? effortLevels(tab, effortModel(tab)) : [];
  const olderKey = tab?.key ?? "";
  const showOlder = !!tab && !query.trim() && view.olderCount > 0;
  const isOlderOpen = olderOpen.has(olderKey);
  const nothing = !!tab && tab.status === "ok" && !list.loading && !list.error && !view.main.length && !(hasDefaultRow && defaultMatches) && !offerTyped;

  const width = Math.min(360, window.innerWidth - 24);
  const top = anchor ? anchor.bottom + 8 : 0;
  const left = anchor ? Math.max(12, Math.min(anchor.right - width, window.innerWidth - width - 12)) : 0;
  const maxHeight = Math.max(226, Math.min(520, window.innerHeight - 100, window.innerHeight - top - 12));

  return (
    <>
      {pendingFrom && (
        <span
          role="status"
          className="mp-pending"
          title={`${runtimeText(pendingFrom, names).model} termina este turno; ${pill.model} empieza con el siguiente.`}
        >
          <Clock className="h-3 w-3" aria-hidden />
          Tras este turno
        </span>
      )}
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Modelo del bot: ${[pill.model, pill.effort].filter(Boolean).join(" · ")}`}
        title={titleParts}
        onClick={() => (open ? close() : openPanel())}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && !open) {
            e.preventDefault();
            openPanel();
          }
        }}
        className={`mp-pill ${open ? "is-open" : ""}`}
      >
        <span key={currentKey} className="mp-pill-logo">
          <TabLogo tab={logoTab} className="h-[15px] w-[15px]" />
        </span>
        <span key={`m|${pill.model}`} className="mp-pill-model mp-swap">
          {pill.model}
        </span>
        {pill.effort && (
          <span key={`e|${pill.effort}`} className="mp-pill-effort mp-swap">
            {`· ${pill.effort}`}
          </span>
        )}
        <ChevronDown className="mp-pill-chevron" aria-hidden />
      </button>

      {anchor &&
        tab &&
        createPortal(
          <PopoverBranches.Provider value={branches.current}>
            <div
              ref={panelRef}
              role="dialog"
              aria-label="Elegir el modelo del bot"
              className={`mp-panel ${closing ? "is-closing" : ""}`}
              style={{ top, left, width, maxHeight, minHeight: Math.min(226, maxHeight) }}
            >
              {/* rail of providers */}
              <div className="mp-rail">
                <div role="tablist" aria-orientation="vertical" aria-label="Proveedores de modelos" className="mp-rail-tabs" onKeyDown={onRailKey}>
                  {railTabs.map((t) => {
                    const selected = t.key === tab.key;
                    const fixable = t.status === "nokey";
                    return (
                      <button
                        key={t.key}
                        type="button"
                        role="tab"
                        data-tab={t.key}
                        aria-selected={selected}
                        aria-label={`${t.name}: ${t.summary}`}
                        tabIndex={selected ? 0 : -1}
                        title={`${t.name}\n${t.summary}`}
                        onClick={() => selectTab(t.key)}
                        className={`mp-tab ${selected ? "is-selected" : ""} ${t.status === "ok" || t.status === "checking" ? "" : "is-off"}`}
                      >
                        <TabLogo tab={t} />
                        {t.status !== "ok" && t.status !== "checking" && <span className={`mp-dot ${fixable ? "is-warn" : ""}`} aria-hidden />}
                      </button>
                    );
                  })}
                </div>
                <button
                  type="button"
                  className="mp-tab mp-add"
                  title="Añadir proveedor"
                  aria-label="Añadir proveedor"
                  onClick={() => {
                    close();
                    openSettings("models");
                  }}
                >
                  <Plus className="h-4 w-4" />
                </button>
              </div>

              {/* the chosen provider */}
              <div className="mp-main" role="tabpanel" aria-label={tab.name}>
                <div className="mp-head">
                  <div className="mp-head-name">{tab.name}</div>
                  <div className="mp-head-sub">{tab.summary}</div>
                </div>

                {tab.status !== "ok" && (
                  <div className="mp-status" role="status">
                    <span>
                      {tab.status === "checking"
                        ? "Comprobando si está instalado…"
                        : tab.status === "missing"
                          ? `${tab.name} no está instalado en este equipo.`
                          : `Añade tu clave de ${tab.name} en Ajustes para usar sus modelos.`}
                    </span>
                    {tab.status !== "checking" && (
                      <button
                        type="button"
                        className="mp-status-btn"
                        onClick={() => {
                          close();
                          openSettings(tab.status === "nokey" ? "models" : "agents");
                        }}
                      >
                        {tab.status === "nokey" ? "Añadir clave" : "Ver en Ajustes"}
                      </button>
                    )}
                  </div>
                )}

                <label className="mp-search">
                  <Search className="h-3.5 w-3.5 shrink-0 opacity-50" aria-hidden />
                  <input
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "ArrowDown") {
                        e.preventDefault();
                        panelRef.current?.querySelector<HTMLElement>('[role="option"]:not([aria-disabled="true"])')?.focus();
                      } else if (e.key === "Enter" && offerTyped) {
                        void pick(tab, typed);
                      }
                    }}
                    placeholder={tab.freeForm ? "Buscar o escribir un modelo" : "Buscar modelos"}
                    aria-label="Buscar modelos"
                    spellCheck={false}
                  />
                </label>

                <div
                  ref={scrollRef}
                  onScroll={measureFade}
                  className={`mp-list ${fade.top ? "fade-top" : ""} ${fade.bottom ? "fade-bottom" : ""}`}
                  onKeyDown={onListKey}
                >
                  {tab.status === "ok" && list.loading && !rows.length && !tab.freeForm && <div className="mp-empty">Cargando modelos…</div>}
                  {tab.status === "ok" && list.error && !tab.freeForm && (
                    <div className="mp-empty">
                      <span>{list.error}</span>
                      <button type="button" className="mp-status-btn" onClick={list.refresh}>
                        Reintentar
                      </button>
                    </div>
                  )}
                  <div role="listbox" aria-label={`Modelos de ${tab.name}`}>
                    {hasDefaultRow && defaultMatches && renderRow(tab, { id: "default", name: "Predeterminado de la CLI", isDefault: true })}
                    {renderGroups(tab, view.main, "main")}
                    {offerTyped && renderRow(tab, { id: typed, name: `Usar «${typed}»` })}
                  </div>
                  {nothing && (
                    <div className="mp-empty" role="status">
                      {query.trim()
                        ? "Ningún modelo coincide con la búsqueda."
                        : tab.freeForm
                          ? "Escribe arriba el id del modelo que quieres usar."
                          : `${tab.name} no ofrece modelos ahora mismo.`}
                    </div>
                  )}
                  {showOlder && (
                    <>
                      <button
                        type="button"
                        className="mp-row mp-fold"
                        aria-expanded={isOlderOpen}
                        onClick={() =>
                          setOlderOpen((s) => {
                            const next = new Set(s);
                            if (next.has(olderKey)) next.delete(olderKey);
                            else next.add(olderKey);
                            return next;
                          })
                        }
                      >
                        <span className="mp-row-name">Modelos anteriores</span>
                        <span className="mp-tag">{view.olderCount}</span>
                        <ChevronDown className={`mp-fold-chevron ${isOlderOpen ? "is-open" : ""}`} aria-hidden />
                      </button>
                      {isOlderOpen && (
                        <div role="listbox" aria-label={`Modelos anteriores de ${tab.name}`}>
                          {renderGroups(tab, view.older, "older")}
                        </div>
                      )}
                    </>
                  )}
                </div>

                {levels.length > 1 && (
                  <div className="mp-foot">
                    <span>Esfuerzo</span>
                    <Select
                      className="mp-effort"
                      value={tabEffort(tab)}
                      disabled={tab.status !== "ok"}
                      onChange={(e) => changeEffort(tab, e.target.value)}
                      options={levels.map((l) => ({ value: l, label: EFFORT_SHORT[l] ?? l }))}
                      placeholder="Elegir esfuerzo"
                      aria-label="Esfuerzo de razonamiento del bot"
                    />
                  </div>
                )}
              </div>
            </div>
          </PopoverBranches.Provider>,
          document.body
        )}
    </>
  );
};
