import React, { useCallback, useEffect, useMemo, useState } from "react";
import { RefreshCw } from "lucide-react";
import { MiniSelect, Select, type SelectOption } from "./kit";
import { aiCliModels, aiListModels, type ModelInfo } from "../../lib/tauriBridge";
import { KEY_PROVIDERS, providerCredentials, type ProviderId } from "../../lib/aiProviders";
import { groupModels, type ModelSource } from "../../lib/modelGroups";
import { useSettingsStore } from "../../store/useSettingsStore";

const TTL = 5 * 60 * 1000;
const cache = new Map<string, { at: number; models: ModelInfo[] }>();
const inflight = new Map<string, Promise<ModelInfo[]>>();

/** A list of models loaded on demand and cached for a few minutes. `blocked` = nothing to ask yet (e.g. no key). */
export function useModelList(key: string, loader: () => Promise<ModelInfo[]>, blocked: boolean) {
  const [models, setModels] = useState<ModelInfo[]>(() => cache.get(key)?.models ?? []);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    (force: boolean) => {
      if (blocked) {
        setModels([]);
        setError(null);
        return;
      }
      const hit = cache.get(key);
      if (hit && !force && Date.now() - hit.at < TTL) {
        setModels(hit.models);
        setError(null);
        return;
      }
      let alive = true;
      setLoading(true);
      setError(null);
      const request = inflight.get(key) ?? loader();
      inflight.set(key, request);
      request
        .then((list) => {
          cache.set(key, { at: Date.now(), models: list });
          if (alive) setModels(list);
        })
        .catch((e) => {
          if (alive) {
            setModels([]);
            setError(String(e).replace(/^Error:\s*/, ""));
          }
        })
        .finally(() => {
          inflight.delete(key);
          if (alive) setLoading(false);
        });
      return () => {
        alive = false;
      };
    },
    // the loader closes over what `key` already describes
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key, blocked]
  );

  useEffect(() => load(false), [load]);

  return { models, loading, error, refresh: () => load(true) };
}

/** The models a provider offers, read from the provider (cached for a few minutes). */
export function useProviderModels(provider: ProviderId, endpointOverride?: string) {
  const providers = useSettingsStore((s) => s.providers);
  const creds = providerCredentials(provider, providers);
  const endpoint = endpointOverride ?? creds.endpoint;
  const apiKey = creds.apiKey;
  // OpenCode and OpenRouter publish their list without a key; the others do not
  const needsKey = !["opencode", "openrouter"].includes(provider) && KEY_PROVIDERS.includes(provider) && !apiKey;
  const list = useModelList(`${provider}|${endpoint}|${apiKey}|${creds.protocol ?? ""}`, () => aiListModels({ provider, endpoint, apiKey, protocol: creds.protocol }), needsKey);
  return { ...list, needsKey };
}

interface PickerProps {
  models: ModelInfo[];
  /** Decides how a long list is put under headings */
  source: ModelSource;
  loading: boolean;
  error: string | null;
  /** Shown instead of the list when it cannot be asked for yet */
  blockedHint?: string;
  refresh: () => void;
  value: string;
  onChange: (model: string) => void;
  className?: string;
  compact?: boolean;
  "aria-label"?: string;
}

const ModelPicker: React.FC<PickerProps> = ({ models, source, loading, error, blockedHint, refresh, value, onChange, className = "", compact, ...rest }) => {
  const Control = compact ? MiniSelect : Select;

  const options = useMemo<SelectOption[]>(() => {
    const list: SelectOption[] = groupModels(models, source).map(({ model: m, group }) => ({
      group,
      value: m.id,
      label: m.name && m.name !== m.id ? (
        <span className="flex min-w-0 items-baseline gap-2">
          <span className="truncate">{m.name}</span>
          <span className="truncate font-mono text-[10px] opacity-50">{m.id}</span>
        </span>
      ) : (
        m.id
      ),
      text: `${m.name} ${m.id}`,
      triggerLabel: m.name && m.name !== m.id ? m.name : m.id,
    }));
    // a model chosen earlier that the list does not have (any more) stays visible rather than vanishing
    if (value && !models.some((m) => m.id === value)) {
      list.unshift({ value, label: value, text: value, title: models.length ? "Este modelo ya no aparece en la lista" : undefined });
    }
    return list;
  }, [models, source, value]);

  const blocked = !!blockedHint;
  const placeholder = blockedHint ?? (loading ? "Cargando modelos…" : error ? "No se pudo cargar la lista" : "Elegir modelo…");

  return (
    <div className={`flex min-w-0 items-center gap-1 ${className}`}>
      <div className="min-w-0 flex-1" title={error ?? undefined}>
        <Control
          value={value}
          onChange={(e) => onChange(e.target.value)}
          options={options}
          disabled={blocked || (loading && !options.length)}
          placeholder={placeholder}
          listWidth="auto"
          aria-label={rest["aria-label"] ?? "Modelo"}
        />
      </div>
      <button
        type="button"
        onClick={refresh}
        disabled={blocked || loading}
        title={error ? `${error}\n\nVolver a intentar` : "Actualizar la lista de modelos"}
        aria-label="Actualizar la lista de modelos"
        className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-md hover:bg-neutral-800 disabled:opacity-40 cursor-pointer ${error ? "text-red-400" : "text-neutral-500 hover:text-white"}`}
      >
        <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
      </button>
    </div>
  );
};

interface Props {
  provider: ProviderId;
  value: string;
  onChange: (model: string) => void;
  /** Overrides the endpoint saved in Ajustes (local providers) */
  endpoint?: string;
  className?: string;
  /** Smaller control for toolbars */
  compact?: boolean;
  "aria-label"?: string;
}

/** Pick a model from the ones the provider really has: nothing is typed by hand. */
export const ModelSelect: React.FC<Props> = ({ provider, endpoint, ...rest }) => {
  const { needsKey, ...list } = useProviderModels(provider, endpoint);
  return <ModelPicker {...list} {...rest} source={provider} blockedHint={needsKey ? "Añade tu clave en Ajustes" : undefined} />;
};

/** Same, for the models an agent CLI (Claude Code, Codex, OpenCode, Antigravity) can use. */
export const CliModelSelect: React.FC<Omit<Props, "provider" | "endpoint"> & { agent: string; installed: boolean }> = ({ agent, installed, ...rest }) => {
  const list = useModelList(`cli|${agent}`, () => aiCliModels(agent), !installed);
  return <ModelPicker {...list} {...rest} source={agent as ModelSource} blockedHint={installed ? undefined : "No está instalado"} />;
};
