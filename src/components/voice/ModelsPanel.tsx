import React, { useEffect, useMemo, useState } from "react";
import { Check, Download, FolderOpen, RefreshCw, Search, Trash2, X } from "lucide-react";
import { openInExplorer } from "../../lib/tauriBridge";
import { VoiceModelInfo, voiceModelsDir } from "../../lib/voiceBridge";
import { useVoiceStore } from "../../store/useVoiceStore";
import { Button, MiniSelect, Segmented, ToolButton } from "../ui/kit";
import { formatBytes, Meter } from "./ui";
import { currentLocale, useLanguage } from "../../lib/i18n";

// ------------------------------------------------------------------ vocabulary

const FAMILIES: { id: string; label: string; hint: string }[] = [
  { id: "whisper", label: "Whisper", hint: "OpenAI · 99 idiomas, el más versátil" },
  { id: "distil", label: "Distil-Whisper", hint: "Whisper destilado, solo inglés, muy rápido" },
  { id: "parakeet", label: "Parakeet", hint: "NVIDIA · rápidos en CPU, muy precisos" },
  { id: "canary", label: "Canary", hint: "NVIDIA · varios idiomas, pide elegir idioma" },
  { id: "moonshine", label: "Moonshine", hint: "Diminutos y casi instantáneos" },
  { id: "sensevoice", label: "SenseVoice", hint: "Chino, inglés, japonés, coreano y cantonés" },
  { id: "omnilingual", label: "Omnilingual", hint: "Más de 1.600 idiomas" },
  { id: "gigaam", label: "GigaAM", hint: "Ruso" },
  { id: "custom", label: "Propios", hint: "Archivos .bin de tu carpeta de modelos" },
];

const familyLabel = (id: string) => FAMILIES.find((f) => f.id === id)?.label ?? id;

const SIZE_LIMITS: { value: string; label: string; mb: number }[] = [
  { value: "any", label: "Cualquier tamaño", mb: Infinity },
  { value: "100", label: "Hasta 100 MB", mb: 100 },
  { value: "250", label: "Hasta 250 MB", mb: 250 },
  { value: "600", label: "Hasta 600 MB", mb: 600 },
  { value: "1500", label: "Hasta 1,5 GB", mb: 1500 },
];

type SortKey = "best" | "accuracy" | "speed" | "size" | "name";
type StatusFilter = "all" | "installed" | "available";

interface Filters {
  query: string;
  /** "" = any language */
  language: string;
  status: StatusFilter;
  families: string[];
  maxSize: string;
  autoDetect: boolean;
  sort: SortKey;
}

const DEFAULT_FILTERS: Filters = {
  query: "",
  language: "",
  status: "all",
  families: [],
  maxSize: "any",
  autoDetect: false,
  sort: "best",
};

const STORAGE_KEY = "maquina_voice_model_filters_v1";

function loadFilters(): Filters {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return { ...DEFAULT_FILTERS, ...JSON.parse(raw), query: "" };
  } catch {
    // private window or corrupt value: start clean
  }
  return DEFAULT_FILTERS;
}

let displayNames: Intl.DisplayNames | null = null;
let displayLocale = "";
function languageName(code: string): string {
  try {
    const locale = currentLocale();
    if (displayLocale !== locale) {
      displayNames = null;
      displayLocale = locale;
    }
    displayNames ??= new Intl.DisplayNames([locale], { type: "language" });
    const name = displayNames.of(code);
    if (name && name !== code) return name.charAt(0).toUpperCase() + name.slice(1);
  } catch {
    // unknown code
  }
  return code;
}

const normalize = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

const supports = (m: VoiceModelInfo, code: string) => !code || m.languages.includes("*") || m.languages.includes(code);

function languageSummary(m: VoiceModelInfo): string {
  if (m.languages.includes("*")) return m.family === "omnilingual" ? "1.600+ idiomas" : m.custom ? "Multilingüe" : "99 idiomas";
  if (m.languages.length === 1) return languageName(m.languages[0]);
  if (m.languages.length <= 3) return m.languages.map(languageName).join(" · ");
  return `${m.languages.length} idiomas`;
}

const formatSize = (mb: number) => (mb >= 1024 ? `${(mb / 1024).toFixed(1).replace(".", ",")} GB` : `${mb} MB`);

/** How well a model suits the wanted language: dedicated models beat general ones. */
function languageFit(m: VoiceModelInfo, code: string): number {
  if (!code) return 0;
  if (!supports(m, code)) return -1;
  if (m.languages.includes("*")) return 1;
  return m.languages.length === 1 ? 3 : 2;
}

function score(m: VoiceModelInfo, code: string): number {
  return languageFit(m, code) * 100 + (m.recommended ? 25 : 0) + m.accuracy * 8 + m.speed * 3 - m.size_mb / 400;
}

// ------------------------------------------------------------------ pieces

const Tag: React.FC<{ children: React.ReactNode; tone?: "plain" | "strong"; title?: string }> = ({
  children,
  tone = "plain",
  title,
}) => (
  <span
    title={title}
    className={`inline-flex items-center h-[18px] px-1.5 rounded text-[10.5px] whitespace-nowrap ${
      tone === "strong" ? "bg-neutral-800 text-white" : "border border-neutral-800 text-neutral-400"
    }`}
  >
    {children}
  </span>
);

const FilterChip: React.FC<{ active: boolean; onClick: () => void; title?: string; children: React.ReactNode }> = ({
  active,
  onClick,
  title,
  children,
}) => (
  <button
    type="button"
    title={title}
    aria-pressed={active}
    onClick={onClick}
    className={`h-6 px-2 rounded-md text-[11px] cursor-pointer border ${
      active
        ? "bg-neutral-800 border-neutral-600 text-white"
        : "border-neutral-800 text-neutral-400 hover:text-white hover:bg-neutral-900"
    }`}
  >
    {children}
  </button>
);

// ------------------------------------------------------------------ panel

export const ModelsPanel: React.FC = () => {
  // dates and names are drawn in the language of the interface: draw again when it changes
  useLanguage((st) => st.lang);
  const models = useVoiceStore((st) => st.models);
  const downloads = useVoiceStore((st) => st.downloads);
  const settings = useVoiceStore((st) => st.settings);
  const update = useVoiceStore((st) => st.updateSettings);
  const download = useVoiceStore((st) => st.downloadModel);
  const cancel = useVoiceStore((st) => st.cancelDownload);
  const remove = useVoiceStore((st) => st.deleteModel);
  const refresh = useVoiceStore((st) => st.refreshModels);

  const [filters, setFilters] = useState<Filters>(loadFilters);
  // First time here: start from the dictation language so the list is already relevant. Settings load
  // asynchronously, so this waits for a real language instead of reading the initial "auto".
  const [seeded, setSeeded] = useState(() => {
    try {
      return localStorage.getItem(STORAGE_KEY) !== null;
    } catch {
      return true;
    }
  });
  useEffect(() => {
    if (seeded || settings.language === "auto") return;
    setSeeded(true);
    setFilters((f) => ({ ...f, language: settings.language }));
  }, [seeded, settings.language]);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(filters));
    } catch {
      // not essential
    }
  }, [filters]);

  const patch = (next: Partial<Filters>) => setFilters((f) => ({ ...f, ...next }));
  const toggleFamily = (id: string) =>
    patch({ families: filters.families.includes(id) ? filters.families.filter((f) => f !== id) : [...filters.families, id] });

  // languages that actually exist in the catalogue, Spanish and English first
  const languageOptions = useMemo(() => {
    const codes = new Set<string>();
    models.forEach((m) => m.languages.forEach((l) => l !== "*" && codes.add(l)));
    const priority = ["es", "en"];
    return [...codes].sort((a, b) => {
      const pa = priority.indexOf(a);
      const pb = priority.indexOf(b);
      if (pa !== -1 || pb !== -1) return (pa === -1 ? 99 : pa) - (pb === -1 ? 99 : pb);
      return languageName(a).localeCompare(languageName(b), "es");
    });
  }, [models]);

  const presentFamilies = useMemo(() => FAMILIES.filter((f) => models.some((m) => m.family === f.id)), [models]);

  const visible = useMemo(() => {
    const q = normalize(filters.query.trim());
    const limit = SIZE_LIMITS.find((s) => s.value === filters.maxSize)?.mb ?? Infinity;
    const list = models.filter((m) => {
      if (filters.status === "installed" && !m.downloaded) return false;
      if (filters.status === "available" && m.downloaded) return false;
      if (filters.families.length && !filters.families.includes(m.family)) return false;
      if (!supports(m, filters.language)) return false;
      if (m.size_mb > limit) return false;
      if (filters.autoDetect && !m.auto_detect) return false;
      if (q) {
        const haystack = normalize(
          `${m.name} ${m.description} ${familyLabel(m.family)} ${m.engine} ${m.quant} ${m.languages.map(languageName).join(" ")}`
        );
        if (!q.split(/\s+/).every((word) => haystack.includes(word))) return false;
      }
      return true;
    });
    const lang = filters.language;
    const sorters: Record<SortKey, (a: VoiceModelInfo, b: VoiceModelInfo) => number> = {
      best: (a, b) => score(b, lang) - score(a, lang),
      accuracy: (a, b) => b.accuracy - a.accuracy || b.speed - a.speed || a.size_mb - b.size_mb,
      speed: (a, b) => b.speed - a.speed || b.accuracy - a.accuracy || a.size_mb - b.size_mb,
      size: (a, b) => a.size_mb - b.size_mb,
      name: (a, b) => a.name.localeCompare(b.name, "es"),
    };
    return [...list].sort(sorters[filters.sort]);
  }, [models, filters]);

  const installedCount = models.filter((m) => m.downloaded).length;
  const filtersActive =
    filters.query !== "" ||
    filters.language !== "" ||
    filters.status !== "all" ||
    filters.families.length > 0 ||
    filters.maxSize !== "any" ||
    filters.autoDetect;

  const openFolder = async () => {
    const dir = await voiceModelsDir().catch(() => "");
    if (dir) openInExplorer(dir).catch(() => {});
  };

  const active = models.find((m) => m.id === settings.model);

  return (
    <div className="space-y-3">
      {/* search + sort */}
      <div className="flex items-center gap-2">
        <div className="flex-1 min-w-0 h-8 flex items-center gap-2 px-2.5 rounded-md border border-neutral-800 focus-within:border-neutral-600 bg-black">
          <Search className="w-3.5 h-3.5 text-neutral-600 shrink-0" />
          <input
            type="text"
            value={filters.query}
            onChange={(e) => patch({ query: e.target.value })}
            placeholder="Buscar por nombre, idioma o familia"
            aria-label="Buscar modelos"
            className="flex-1 min-w-0 bg-transparent text-xs text-white focus:outline-none placeholder:text-neutral-600"
          />
          {filters.query && (
            <button
              type="button"
              onClick={() => patch({ query: "" })}
              className="text-neutral-500 hover:text-white cursor-pointer"
              aria-label="Borrar búsqueda"
            >
              <X className="w-3 h-3" />
            </button>
          )}
        </div>
        <MiniSelect
          value={filters.sort}
          onChange={(e) => patch({ sort: e.target.value as SortKey })}
          aria-label="Ordenar"
          className="!h-8"
        >
          <option value="best">Mejores para ti</option>
          <option value="accuracy">Más precisos</option>
          <option value="speed">Más rápidos</option>
          <option value="size">Más pequeños</option>
          <option value="name">Nombre</option>
        </MiniSelect>
      </div>

      {/* filters */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <MiniSelect
            value={filters.language}
            onChange={(e) => patch({ language: e.target.value })}
            aria-label="Idioma"
          >
            <option value="">Cualquier idioma</option>
            {languageOptions.map((code) => (
              <option key={code} value={code}>
                {languageName(code)}
              </option>
            ))}
          </MiniSelect>

          <MiniSelect value={filters.maxSize} onChange={(e) => patch({ maxSize: e.target.value })} aria-label="Tamaño">
            {SIZE_LIMITS.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </MiniSelect>

          <Segmented
            value={filters.status}
            onChange={(status) => patch({ status })}
            options={[
              { value: "all", label: "Todos" },
              { value: "installed", label: `Instalados${installedCount ? ` ${installedCount}` : ""}` },
              { value: "available", label: "Por descargar" },
            ]}
          />

          <FilterChip
            active={filters.autoDetect}
            onClick={() => patch({ autoDetect: !filters.autoDetect })}
            title="Modelos que reconocen solos el idioma que hablas"
          >
            Detecta el idioma
          </FilterChip>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {presentFamilies.map((f) => (
            <FilterChip key={f.id} active={filters.families.includes(f.id)} onClick={() => toggleFamily(f.id)} title={f.hint}>
              {f.label}
            </FilterChip>
          ))}
        </div>
      </div>

      <div className="flex items-center justify-between text-[11px] text-neutral-500">
        <span>
          {visible.length === models.length
            ? `${models.length} modelos · ${installedCount} instalados`
            : `${visible.length} de ${models.length} modelos`}
        </span>
        {filtersActive && (
          <button
            type="button"
            onClick={() => setFilters({ ...DEFAULT_FILTERS })}
            className="text-neutral-400 hover:text-white cursor-pointer"
          >
            Quitar filtros
          </button>
        )}
      </div>

      {active?.downloaded && active.needs_language && settings.language === "auto" && (
        <div className="px-3 py-2 rounded-md border border-amber-500/30 bg-amber-500/10 text-[11px] text-amber-200 leading-relaxed">{`«${active.name}» necesita saber el idioma y no lo detecta solo: elige uno en General o se usará ${languageName(active.languages[0])}.`}</div>
      )}

      {/* list */}
      <div className="space-y-2">
        {visible.map((m) => {
          const progress = downloads[m.id];
          const extracting = progress?.phase === "extract";
          const percent = progress && progress.total > 0 ? Math.min(100, (progress.downloaded / progress.total) * 100) : 0;
          const isActive = settings.model === m.id;
          const partialPercent = m.partial_bytes > 0 ? Math.round((m.partial_bytes / (m.size_mb * 1024 * 1024)) * 100) : 0;
          const langMatch = filters.language ? languageFit(m, filters.language) : 0;

          return (
            <div
              key={m.id}
              className={`p-3 rounded-lg border transition-colors ${
                isActive && m.downloaded ? "border-neutral-500 bg-neutral-950" : "border-neutral-800 bg-neutral-950/50 hover:border-neutral-700"
              }`}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 space-y-1.5">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-xs font-medium text-white">{m.name}</span>
                    <span className="text-[11px] text-neutral-500 tabular-nums">{formatSize(m.size_mb)}</span>
                    {m.recommended && <Tag tone="strong">Recomendado</Tag>}
                    {langMatch === 3 && <Tag tone="strong" title="Entrenado para este idioma">Especialista</Tag>}
                    {isActive && m.downloaded && (
                      <span className="inline-flex items-center gap-1 text-[11px] text-emerald-400">
                        <Check className="w-3 h-3" /> En uso
                      </span>
                    )}
                  </div>

                  <p className="text-[11px] text-neutral-500 leading-snug">{m.description}</p>

                  <div className="flex items-center gap-1.5 flex-wrap">
                    <Tag>{familyLabel(m.family)}</Tag>
                    <Tag title="Idiomas que reconoce">{languageSummary(m)}</Tag>
                    {m.auto_detect ? (
                      <Tag title="Reconoce solo el idioma que hablas">Detecta idioma</Tag>
                    ) : m.needs_language ? (
                      <Tag title="Elige el idioma en General: no lo detecta solo">Pide idioma</Tag>
                    ) : null}
                    {m.quant && m.quant !== "fp16" && <Tag title="Modelo comprimido: menos espacio, casi la misma calidad">{m.quant}</Tag>}
                    <Tag title={m.engine === "onnx" ? "Motor ONNX (CPU)" : "Motor whisper.cpp"}>
                      {m.engine === "onnx" ? "ONNX" : "whisper.cpp"}
                    </Tag>
                  </div>

                  {!m.custom && (
                    <div className="flex items-center gap-5 pt-0.5">
                      <Meter value={m.speed} label="Velocidad" />
                      <Meter value={m.accuracy} label="Precisión" />
                    </div>
                  )}
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  {progress ? (
                    <Button size="sm" onClick={() => cancel(m.id)} disabled={extracting}>
                      Cancelar
                    </Button>
                  ) : m.downloaded ? (
                    <>
                      {!isActive && (
                        <Button size="sm" variant="primary" onClick={() => update({ model: m.id })}>
                          Usar
                        </Button>
                      )}
                      {confirmDelete === m.id ? (
                        <Button
                          size="sm"
                          variant="danger"
                          autoFocus
                          onBlur={() => setConfirmDelete(null)}
                          onClick={() => {
                            setConfirmDelete(null);
                            remove(m.id);
                          }}
                        >
                          ¿Borrar?
                        </Button>
                      ) : (
                        <ToolButton
                          onClick={() => setConfirmDelete(m.id)}
                          icon={<Trash2 className="w-3.5 h-3.5" />}
                          title="Eliminar el modelo del disco"
                          className="hover:!text-red-400"
                        />
                      )}
                    </>
                  ) : (
                    <Button size="sm" variant="primary" onClick={() => download(m.id)}>
                      <Download className="w-3 h-3" />
                      {partialPercent > 0 ? `Reanudar ${partialPercent}%` : "Descargar"}
                    </Button>
                  )}
                </div>
              </div>

              {progress && (
                <div className="mt-2.5 space-y-1">
                  <div className="h-1 rounded-full bg-neutral-800 overflow-hidden">
                    <div
                      className={`h-full bg-white transition-[width] duration-150 ${
                        extracting || percent === 0 ? "animate-pulse w-full opacity-60" : ""
                      }`}
                      style={!extracting && percent > 0 ? { width: `${percent}%` } : undefined}
                    />
                  </div>
                  <div className="flex justify-between text-[11px] text-neutral-500 tabular-nums">
                    <span>
                      {extracting
                        ? "Descomprimiendo e instalando…"
                        : progress.total > 0
                        ? `${formatBytes(progress.downloaded)} de ${formatBytes(progress.total)}`
                        : "Conectando…"}
                    </span>
                    <span>{!extracting && percent > 0 ? `${percent.toFixed(0)}%` : ""}</span>
                  </div>
                </div>
              )}
            </div>
          );
        })}

        {visible.length === 0 && (
          <div className="py-10 text-center space-y-2">
            <p className="text-xs text-neutral-300">Ningún modelo cumple esos filtros</p>
            <p className="text-[11px] text-neutral-500">Prueba con otro idioma o quita alguna restricción.</p>
            <Button size="sm" onClick={() => setFilters({ ...DEFAULT_FILTERS })}>
              Quitar filtros
            </Button>
          </div>
        )}
      </div>

      <div className="flex items-center gap-1.5 pt-1">
        <Button size="sm" onClick={openFolder}>
          <FolderOpen className="w-3.5 h-3.5" /> Carpeta de modelos
        </Button>
        <Button size="sm" variant="ghost" onClick={refresh}>
          <RefreshCw className="w-3.5 h-3.5" /> Actualizar
        </Button>
      </div>
      <p className="text-[11px] text-neutral-600 leading-relaxed">
        Todo se ejecuta en tu equipo: el audio nunca sale de él. Puedes añadir modelos Whisper propios (.bin en formato ggml)
        copiándolos a la carpeta de modelos.
      </p>
    </div>
  );
};
