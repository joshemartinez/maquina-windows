/**
 * «Liberar memoria»: types of the memory cleaner's backend (src-tauri/src/memory_cleaner) and the pure helpers the
 * widget and the settings use. No imports, so `node --test` loads it as it is.
 */

export type MemoryLevel = "light" | "normal" | "deep";

export const MEMORY_LEVELS: MemoryLevel[] = ["light", "normal", "deep"];

/** A cleaning level, or «Vaciar caché» (turns the standby cache into free memory; separate and never automatic). */
export type CleanLevel = MemoryLevel | "cache";

export interface MemoryCleanerSettings {
  /** clean by itself when memory runs short */
  auto: boolean;
  /** RAM in use (percent) that starts an automatic cleaning */
  threshold: number;
  /** minutes between two automatic cleanings */
  cooldownMin: number;
  /** strongest level the automatic mode may use («a fondo» is never automatic) */
  autoLevel: "light" | "normal";
  /** wait while a game, a video or a presentation fills the screen */
  skipFullscreen: boolean;
  /** follow private memory and point at processes that keep growing */
  leakWatch: boolean;
  /** give programs unused for a while a low memory priority (restored when they come back to the front) */
  lowerPriority: boolean;
  /** a Windows notification when a program leaks a lot */
  leakNotify: boolean;
  /** when a game fills the screen: everything else gets a low memory priority, and one cleaning if RAM is full */
  gameMode: boolean;
  /** during a game, empty the standby cache only when free memory runs out (needs administrator rights) */
  gamePurge: boolean;
  /** Maquina's own windows use little memory after two minutes minimized or hidden (nothing changes on screen) */
  ownSaver: boolean;
  /** most memory an app may hold in RAM; over it, its largest background processes are trimmed */
  limits: AppLimit[];
  /** process names that are never trimmed */
  exclusions: string[];
  /** global shortcut that cleans from any app ("" for none) */
  shortcut: string;
  shortcutLevel: MemoryLevel;
  /** ask for administrator rights (one UAC prompt) when Maquina opens */
  elevateOnStart: boolean;
}

export interface AppLimit {
  /** process name, as in «Nunca recortar» (chrome, msedge…) */
  name: string;
  /** megabytes */
  mb: number;
}

/** Limits typed by the user: a name and at least 256 MB each, one per app, at most 20. */
export function parseLimits(raw: unknown): AppLimit[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: AppLimit[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const { name, mb } = item as Partial<AppLimit>;
    if (typeof name !== "string" || typeof mb !== "number" || !Number.isFinite(mb)) continue;
    const clean = name.trim();
    const key = clean.toLowerCase().replace(/\.exe$/, "");
    if (!clean || clean.length > 80 || seen.has(key) || key === "maquina") continue;
    seen.add(key);
    out.push({ name: clean, mb: Math.min(256 * 1024, Math.max(256, Math.round(mb))) });
    if (out.length >= 20) break;
  }
  return out;
}

export const DEFAULT_MEMORY_CLEANER: MemoryCleanerSettings = {
  auto: false,
  threshold: 85,
  cooldownMin: 10,
  autoLevel: "normal",
  skipFullscreen: true,
  leakWatch: true,
  lowerPriority: true,
  leakNotify: true,
  gameMode: true,
  gamePurge: false,
  ownSaver: true,
  limits: [],
  exclusions: [],
  shortcut: "",
  shortcutLevel: "normal",
  elevateOnStart: false,
};

const clamp = (value: unknown, min: number, max: number, fallback: number) =>
  typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback;

const isLevel = (value: unknown): value is MemoryLevel => value === "light" || value === "normal" || value === "deep";

/** Names typed by the user: split on commas, semicolons or lines, without «.exe» duplicates, at most 50. */
export function parseExclusions(text: string | string[]): string[] {
  const parts = Array.isArray(text) ? text : text.split(/[,;\n]+/);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of parts) {
    if (typeof raw !== "string") continue;
    const name = raw.trim();
    const key = name.toLowerCase().replace(/\.exe$/, "");
    if (!name || name.length > 80 || seen.has(key)) continue;
    seen.add(key);
    out.push(name);
    if (out.length >= 50) break;
  }
  return out;
}

export function normalizeMemoryCleaner(raw: unknown): MemoryCleanerSettings {
  const r = (raw && typeof raw === "object" ? raw : {}) as Partial<Record<keyof MemoryCleanerSettings, unknown>>;
  const d = DEFAULT_MEMORY_CLEANER;
  return {
    auto: typeof r.auto === "boolean" ? r.auto : d.auto,
    threshold: clamp(r.threshold, 60, 97, d.threshold),
    cooldownMin: clamp(r.cooldownMin, 1, 120, d.cooldownMin),
    autoLevel: r.autoLevel === "light" || r.autoLevel === "normal" ? r.autoLevel : d.autoLevel,
    skipFullscreen: typeof r.skipFullscreen === "boolean" ? r.skipFullscreen : d.skipFullscreen,
    leakWatch: typeof r.leakWatch === "boolean" ? r.leakWatch : d.leakWatch,
    lowerPriority: typeof r.lowerPriority === "boolean" ? r.lowerPriority : d.lowerPriority,
    leakNotify: typeof r.leakNotify === "boolean" ? r.leakNotify : d.leakNotify,
    gameMode: typeof r.gameMode === "boolean" ? r.gameMode : d.gameMode,
    gamePurge: typeof r.gamePurge === "boolean" ? r.gamePurge : d.gamePurge,
    ownSaver: typeof r.ownSaver === "boolean" ? r.ownSaver : d.ownSaver,
    limits: parseLimits(r.limits),
    exclusions: Array.isArray(r.exclusions) ? parseExclusions(r.exclusions as string[]) : [],
    shortcut: typeof r.shortcut === "string" ? r.shortcut.trim().slice(0, 60) : d.shortcut,
    shortcutLevel: isLevel(r.shortcutLevel) ? r.shortcutLevel : d.shortcutLevel,
    elevateOnStart: typeof r.elevateOnStart === "boolean" ? r.elevateOnStart : d.elevateOnStart,
  };
}

/** What the backend reads (`memory_configure`). */
export function backendConfig(s: MemoryCleanerSettings) {
  return {
    auto: s.auto,
    threshold: s.threshold,
    cooldownMin: s.cooldownMin,
    autoLevel: s.autoLevel,
    skipFullscreen: s.skipFullscreen,
    leakWatch: s.leakWatch,
    lowerPriority: s.lowerPriority,
    leakNotify: s.leakNotify,
    gameMode: s.gameMode,
    gamePurge: s.gamePurge,
    ownSaver: s.ownSaver,
    limits: s.limits,
    exclusions: s.exclusions,
    shortcut: s.shortcut,
    shortcutLevel: s.shortcutLevel,
  };
}

// ------------------------------------------------------------------------------------------------ backend types

export interface MemSnapshot {
  total: number;
  available: number;
  free: number | null;
  standby: number | null;
  modified: number | null;
  compressed: number | null;
  commitUsed: number;
  commitLimit: number;
  fileCache: number | null;
}

export interface MemStepResult {
  step: string;
  ok: boolean;
  skipped: boolean;
  detail: string | null;
  bytes: number | null;
  count: number | null;
}

export interface MemFollowup {
  usedLater: number;
  kept: number;
  faultsBefore: number | null;
  faultsAfter: number | null;
}

export type MemVerdict = "pending" | "useful" | "little" | "temporary" | "counterproductive";

export interface MemCleanRecord {
  id: number;
  /** Unix milliseconds */
  at: number;
  level: CleanLevel;
  source: "manual" | "auto" | "shortcut" | "game";
  admin: boolean;
  before: MemSnapshot;
  after: MemSnapshot;
  /** RAM in use before minus right after */
  freed: number;
  /** free memory right after minus before (what «Vaciar caché» turned into free memory); 0 in old records */
  toFree?: number;
  steps: MemStepResult[];
  durationMs: number;
  followup: MemFollowup | null;
  verdict: MemVerdict;
}

export interface MemLeak {
  /** the first process of the app; `pids` has them all */
  pid: number;
  pids?: number[];
  /** processes of the app that grow */
  count?: number;
  name: string;
  current: number;
  grown: number;
  perMinute: number;
  minutes: number;
}

export interface MemAdmin {
  elevated: boolean;
  agent: boolean;
  privileges: string[];
}

export interface MemStatus {
  supported: boolean;
  snapshot: MemSnapshot | null;
  faultsPerSec: number | null;
  admin: MemAdmin;
  cleaning: boolean;
  auto: {
    enabled: boolean;
    state: "disabled" | "below" | "calm" | "cooldown" | "fullscreen" | "armed";
    remainingSecs: number | null;
    /** the threshold in use: the user's, or higher when the latest automatic cleanings did not help */
    threshold?: number;
    tuned?: "counterproductive" | "not_helping" | "little_effect" | null;
  };
  leakWatch: boolean;
  history: MemCleanRecord[];
  leaks: MemLeak[];
  /** other RAM cleaners running next to this one */
  otherCleaners: string[];
  /** background programs get a low memory priority */
  lowerPriority?: boolean;
  /** how many have it right now */
  lowered?: number;
  /** the last hour, one point every 30 s */
  timeline?: MemTimePoint[];
  game?: MemGame;
  /** apps that took their memory straight back after trims: only «a fondo» trims them */
  learned?: string[];
  /** seconds until RAM in use / the commit charge reach 95 % at the pace of the last ten minutes */
  forecast?: { ram: number | null; commit: number | null };
  limits?: MemLimitStatus[];
  /** Maquina's own web views using little memory (their windows are minimized or hidden) */
  ownLow?: number;
}

export interface MemLimitStatus {
  name: string;
  /** bytes */
  limit: number;
  current: number;
  /** times it was trimmed for going over */
  trims: number;
}

export interface MemForecastAlert {
  /** "commit": programs will fail to get memory; "ram": RAM fills up (automatic mode off) */
  kind: "commit" | "ram";
  secs: number;
  app: string | null;
  grown: number;
}

export interface MemRamModule {
  capacity: number;
  speed: number;
  configured: number;
  bank: string;
  locator: string;
  kind: string;
  manufacturer: string;
  part: string;
}

export interface MemRamInfo {
  modules: MemRamModule[];
  slots: number;
  maxCapacity: number;
}

export interface MemTimePoint {
  /** Unix milliseconds */
  at: number;
  /** RAM in use, percent */
  used: number;
  /** commit charge, percent of its limit */
  commit: number;
  faults: number | null;
}

export interface MemGame {
  enabled: boolean;
  /** a game fills the screen right now */
  active: boolean;
  app: string | null;
  /** times the standby cache was emptied during this game */
  purges: number;
}

export interface MemApp {
  key: string;
  name: string;
  count: number;
  private: number;
  workingSet: number;
  /** Maquina itself (webviews, terminals, agents) */
  own: boolean;
}

export type MemCheckId =
  | "other_cleaners"
  | "pagefile_missing"
  | "commit_high"
  | "compression_off"
  | "paging"
  | "startup_many"
  | "low_ram"
  | "single_channel"
  | "ram_slow"
  | "ram_mixed"
  | "no_swap"
  | "zram_off"
  | "stall"
  | "all_good";

export interface MemCheck {
  id: MemCheckId;
  severity: "ok" | "info" | "warn";
}

export interface MemDiagnosis {
  apps: MemApp[];
  checks: MemCheck[];
  startupEnabled: number;
  startupTotal: number;
  pagefile: number;
  compression: boolean | null;
  total: number;
  hardware?: MemRamInfo | null;
  /** Linux: swap in bytes and whether it is zram */
  swap?: number | null;
  zram?: boolean | null;
}

export interface MemStartupEntry {
  /** "location|name" */
  id: string;
  name: string;
  displayName: string;
  command: string;
  exe: string | null;
  location: "user_run" | "machine_run" | "machine_run32" | "user_folder" | "common_folder" | "autostart_user" | "autostart_system";
  /** for every user: changing it needs administrator rights */
  machine: boolean;
  enabled: boolean;
  running: boolean;
  processes: number;
  memory: number;
}

export interface MemCloseReport {
  /** cleaners closed, by name */
  closed: string[];
  /** still running: they run as administrator and Maquina has no rights */
  needsAdmin: string[];
}

// ------------------------------------------------------------------------------------------------------ helpers

export const usedOf = (s: MemSnapshot) => Math.max(0, s.total - s.available);

export interface MemSegment {
  key: "inUse" | "compressed" | "modified" | "standby" | "free" | "available";
  label: string;
  bytes: number;
  color: string;
}

/**
 * The memory bar, left to right: what programs hold, the compressed store, pages waiting to be written, the
 * standby cache and free memory. Without the detailed lists (another system) it falls back to in use / available.
 */
export function memorySegments(s: MemSnapshot): MemSegment[] {
  const used = usedOf(s);
  if (s.standby === null || s.free === null) {
    return [
      { key: "inUse", label: "En uso", bytes: used, color: "var(--mem-in-use)" },
      { key: "available", label: "Disponible (libre + caché)", bytes: s.available, color: "var(--mem-free)" },
    ];
  }
  const modified = Math.min(used, s.modified ?? 0);
  const compressed = Math.min(used - modified, s.compressed ?? 0);
  return [
    { key: "inUse", label: "En uso", bytes: Math.max(0, used - modified - compressed), color: "var(--mem-in-use)" },
    { key: "compressed", label: "Comprimida", bytes: compressed, color: "var(--mem-compressed)" },
    { key: "modified", label: "Modificada", bytes: modified, color: "var(--mem-modified)" },
    { key: "standby", label: "Caché en espera", bytes: s.standby, color: "var(--mem-standby)" },
    { key: "free", label: "Libre", bytes: s.free, color: "var(--mem-free)" },
  ];
}

/**
 * How pressed the machine is: the RAM in use, the commit charge (programs fail to allocate near its limit) and the
 * pages read back from disk each second.
 */
export function pressureOf(s: MemSnapshot, faultsPerSec: number | null): "low" | "medium" | "high" {
  const usedPct = s.total ? (usedOf(s) * 100) / s.total : 0;
  const commitPct = s.commitLimit ? (s.commitUsed * 100) / s.commitLimit : 0;
  const faults = faultsPerSec ?? 0;
  if (usedPct >= 92 || commitPct >= 92 || faults >= 400) return "high";
  if (usedPct >= 80 || commitPct >= 80 || faults >= 100) return "medium";
  return "low";
}

export const LEVEL_LABEL: Record<CleanLevel, string> = { light: "Suave", normal: "Normal", deep: "A fondo", cache: "Vaciar caché" };

export const LEVEL_HINT: Record<CleanLevel, string> = {
  light: "Recorta los programas en segundo plano que llevan más de 10 minutos sin usarse y no tienes a la vista. Mantiene la caché. Sin coste apreciable.",
  normal: "También los que trabajan poco o llevan 3 minutos sin usarse, nunca los que tienes a la vista. Mantiene la caché.",
  deep: "Todo menos la app en uso, y reduce la caché de archivos del sistema. Mantiene la caché en espera.",
  cache: "Convierte la caché en espera en memoria libre. No aumenta la memoria disponible y los archivos se vuelven a leer del disco: úsalo solo si un juego da tirones.",
};

export const STEP_LABEL: Record<string, string> = {
  trim_processes: "Recortar programas",
  flush_modified: "Guardar páginas modificadas",
  combine_pages: "Combinar páginas repetidas",
  purge_low_priority_standby: "Vaciar caché de baja prioridad",
  trim_file_cache: "Reducir caché de archivos",
  purge_standby: "Vaciar caché en espera",
};

/** The backend's short codes in words. */
export function stepDetail(r: MemStepResult): string | null {
  const d = r.detail ?? "";
  if (d === "needs_admin") return "Necesita permisos de administrador";
  if (d === "privilege") return "Sin el privilegio necesario";
  if (d === "denied") return "Acceso denegado";
  if (d === "unsupported") return "No disponible en este sistema";
  if (d.startsWith("denied:")) return `${d.slice(7)} sin acceso`;
  if (d.startsWith("status:")) return `Windows respondió ${d.slice(7)}`;
  if (d.startsWith("error:")) return d.slice(6);
  return d || null;
}

export const VERDICT_LABEL: Record<MemVerdict, string> = {
  pending: "Midiendo…",
  useful: "Útil",
  little: "Poco efecto",
  temporary: "Temporal",
  counterproductive: "Contraproducente",
};

export const VERDICT_HINT: Record<MemVerdict, string> = {
  pending: "Se mide durante 90 segundos si la memoria sigue libre y si Windows tuvo que leer del disco.",
  useful: "Liberó memoria, siguió libre y el equipo no tuvo que volver a leerla del disco.",
  little: "Liberó muy poco: no había mucho que recuperar.",
  temporary: "Liberó memoria, pero a los 90 segundos los programas ya la habían vuelto a ocupar: la necesitaban.",
  counterproductive: "Después el equipo leyó mucho del disco: se tiró memoria que estaba en uso. Prueba un nivel más suave.",
};

export const SOURCE_LABEL: Record<MemCleanRecord["source"], string> = { manual: "Manual", auto: "Automática", shortcut: "Atajo", game: "Juego" };

/** What each check of the diagnosis says, and what fixes it. */
export const CHECK_TEXT: Record<MemCheckId, { title: string; hint: string }> = {
  other_cleaners: {
    title: "Otro limpiador de memoria está abierto",
    hint: "Vacían la caché una y otra vez y Windows vuelve a leer del disco lo que ya tenía en memoria. Ciérralo y quítalo del inicio.",
  },
  pagefile_missing: {
    title: "El archivo de paginación es muy pequeño o no existe",
    hint: "Sin él, los programas fallan al pedir memoria aunque quede RAM. Déjalo en «Tamaño administrado por el sistema».",
  },
  commit_high: {
    title: "La memoria comprometida llegó al 90 % de su límite",
    hint: "Cerca del límite los programas no pueden reservar más. Agranda el archivo de paginación o cierra lo que más ocupa.",
  },
  compression_off: {
    title: "La compresión de memoria está desactivada",
    hint: "Windows comprime en RAM lo que no se usa en vez de escribirlo al disco. Actívala (necesita permisos y reiniciar).",
  },
  paging: {
    title: "El equipo lee mucho del disco por falta de memoria",
    hint: "En la última hora Windows recuperó del disco muchas páginas por segundo. Cierra programas que no uses o añade RAM.",
  },
  startup_many: {
    title: "Muchos programas arrancan con Windows",
    hint: "Cada uno ocupa memoria desde que enciendes el equipo. Desactiva los que no necesites al inicio.",
  },
  low_ram: {
    title: "Este equipo tiene poca RAM",
    hint: "Con menos de 8 GB, el navegador y un par de programas la llenan. Es lo que más ayuda ampliar.",
  },
  single_channel: {
    title: "La memoria funciona en un solo canal",
    hint: "Con un único módulo (o todos en el mismo canal) la RAM tiene la mitad de ancho de banda. Un segundo módulo igual en la otra ranura lo duplica.",
  },
  ram_slow: {
    title: "La RAM va más lenta de lo que admite",
    hint: "En un portátil suele ser el límite del procesador y no tiene arreglo. En un sobremesa, activa el perfil XMP o EXPO en la BIOS.",
  },
  ram_mixed: {
    title: "Los módulos de RAM no son iguales",
    hint: "Con módulos de distinto tamaño o velocidad, parte de la memoria puede ir en un solo canal o todos a la velocidad del más lento.",
  },
  no_swap: {
    title: "Sin swap ni zram",
    hint: "Cuando se llena la RAM, Linux cierra programas a la fuerza. Activa zram (comprime en RAM, como Windows) o un archivo de swap.",
  },
  zram_off: {
    title: "La swap está solo en disco",
    hint: "Con zram, Linux comprime en RAM lo que no se usa antes de escribirlo al disco: mucho más rápido. La mayoría de distribuciones lo traen con zram-generator.",
  },
  stall: {
    title: "Los programas esperan por memoria",
    hint: "En el último minuto los programas estuvieron parados esperando memoria más del 10 % del tiempo. Cierra lo que no uses o activa zram.",
  },
  all_good: {
    title: "Todo en orden",
    hint: "La configuración de memoria de Windows es correcta y no hay presión.",
  },
};

export const STARTUP_LOCATION_LABEL: Record<MemStartupEntry["location"], string> = {
  user_run: "Registro (tu usuario)",
  machine_run: "Registro (todos los usuarios)",
  machine_run32: "Registro 32 bits (todos los usuarios)",
  user_folder: "Carpeta Inicio (tu usuario)",
  common_folder: "Carpeta Inicio (todos los usuarios)",
  autostart_user: "Autoinicio (tu usuario)",
  autostart_system: "Autoinicio (del sistema)",
};

export const TUNED_TEXT: Record<"counterproductive" | "not_helping" | "little_effect", string> = {
  counterproductive: "Las últimas limpiezas hicieron leer del disco: espera a más presión y solo usa Suave",
  not_helping: "Las últimas limpiezas apenas duraron: espera a más presión y solo usa Suave",
  little_effect: "Algunas limpiezas liberaron poco: espera a un poco más de presión",
};

/** «~4 min», «~1 h 10 min», «ahora» — for forecasts. */
export function etaText(secs: number): string {
  if (secs < 45) return "ahora";
  const min = Math.round(secs / 60);
  if (min < 60) return `~${min} min`;
  const h = Math.floor(min / 60);
  const rest = min % 60;
  return rest ? `~${h} h ${rest} min` : `~${h} h`;
}

type Tr = (text: string, vars?: Record<string, string | number>) => string;
const fill: Tr = (text, vars) => text.replace(/\{(\w+)\}/g, (_, k: string) => String(vars?.[k] ?? `{${k}}`));

/**
 * «2 × 8 GB DDR5 · doble canal · 4800 de 5600 MHz · hasta 64 GB cambiando módulos» — the memory modules in a few
 * parts. `tr` translates each template (the window passes `t`).
 */
export function hardwareSummary(info: MemRamInfo, format: (bytes: number) => string, tr: Tr = fill): string[] {
  const parts: string[] = [];
  if (info.modules.length === 0) return parts;
  const sizes = info.modules.map((m) => m.capacity);
  const same = sizes.every((x) => x === sizes[0]);
  const kind = info.modules[0].kind;
  const modules = same ? tr("{n} × {size}", { n: info.modules.length, size: format(sizes[0]) }) : sizes.map(format).join(" + ");
  parts.push(kind ? `${modules} ${kind}` : modules);
  const channels = channelsOf(info);
  if (channels === 1) parts.push(tr("un canal"));
  else if (channels === 2) parts.push(tr("doble canal"));
  else if (channels && channels > 2) parts.push(tr("{n} canales", { n: channels }));
  const m = info.modules[0];
  if (m.speed > 0) {
    parts.push(m.configured > 0 && m.configured < m.speed ? tr("{now} de {max} MHz", { now: m.configured, max: m.speed }) : tr("{speed} MHz", { speed: m.speed }));
  }
  if (info.maxCapacity > 0) {
    const free = info.slots - info.modules.length;
    if (free > 0) parts.push(tr(free === 1 ? "1 ranura libre, hasta {size}" : "{n} ranuras libres, hasta {size}", { n: free, size: format(info.maxCapacity) }));
    else parts.push(tr("hasta {size} cambiando módulos", { size: format(info.maxCapacity) }));
  }
  return parts;
}

/** Same rule as the backend: one module is one channel; otherwise only labels that name the channel count. */
export function channelsOf(info: MemRamInfo): number | null {
  if (info.modules.length === 1) return 1;
  const letters = info.modules.map((m) => /CHANNEL\s*([A-Z0-9])/i.exec(m.bank)?.[1]?.toUpperCase() ?? null);
  if (letters.some((l) => l === null)) return null;
  return new Set(letters).size;
}

/**
 * The SVG path of a line through `values` (0–100) in a `width`×`height` box, oldest on the left. Points spread by
 * time, so a gap (Maquina was closed) stays a gap in width. Empty with fewer than two points.
 */
export function sparkPath(points: { at: number; value: number }[], width: number, height: number): string {
  if (points.length < 2) return "";
  const first = points[0].at;
  const span = Math.max(1, points[points.length - 1].at - first);
  const y = (v: number) => height - (Math.min(100, Math.max(0, v)) / 100) * height;
  return points
    .map((p, i) => `${i === 0 ? "M" : "L"}${(((p.at - first) / span) * width).toFixed(1)},${y(p.value).toFixed(1)}`)
    .join(" ");
}

/** Where on the graph (0–1 from the left) a moment falls, or null when outside it. */
export function sparkX(points: { at: number }[], at: number): number | null {
  if (points.length < 2) return null;
  const first = points[0].at;
  const last = points[points.length - 1].at;
  if (at < first || at > last) return null;
  return (at - first) / Math.max(1, last - first);
}

/** True when some step of the level could not run for lack of administrator rights. */
export function missedAdmin(record: MemCleanRecord): boolean {
  return record.steps.some((s) => s.skipped && s.detail === "needs_admin") || record.steps.some((s) => !s.ok && s.detail === "privilege");
}

/** Error codes of the commands in words. */
export function errorText(error: unknown): string {
  const text = String(error ?? "").replace(/^Error:\s*/, "");
  if (text === "busy") return "Ya se está liberando memoria";
  if (text === "unsupported") return "No disponible en este sistema";
  if (text === "uac_cancelled") return "Permiso de administrador cancelado";
  if (text === "agent_timeout" || text === "agent_exited") return "El ayudante con permisos no arrancó";
  if (text === "denied") return "Acceso denegado";
  if (text === "needs_admin") return "Necesita permisos de administrador";
  if (text === "not_found") return "Ya no existe";
  if (text === "compression_failed") return "Windows no pudo activar la compresión";
  if (text.startsWith("registry:")) return `El registro respondió ${text.slice(9)}`;
  if (text.startsWith("uac_error:")) return "No se pudieron pedir permisos de administrador";
  return text;
}
