import React, { useEffect, useMemo, useState } from "react";
import { ColorField } from "../../ui/ColorPicker";
import { Copy, RefreshCw } from "lucide-react";
import type { WorkspaceNode } from "../../../types/workspace";
import { toast } from "../../../lib/toast";
import { Btn, copyText, Field, Shell, Tabs } from "./ui";
import { currentLocale, t, useLanguage } from "../../../lib/i18n";

/** The engine's JSON error is English ("Expected property name… (line 1 column 2)"): keep only where it broke. */
function jsonError(e: unknown): string {
  const at = String(e).match(/line (\d+) column (\d+)/);
  return at ? t("JSON no válido: línea {line}, columna {column}", { line: at[1], column: at[2] }) : t("JSON no válido");
}

const TABS = [
  { id: "json", label: "JSON" },
  { id: "encode", label: "Codificar" },
  { id: "hash", label: "Hash" },
  { id: "gen", label: "Generar" },
  { id: "date", label: "Fecha" },
  { id: "color", label: "Color" },
  { id: "regex", label: "Regex" },
  { id: "text", label: "Texto" },
];

const Area: React.FC<React.TextareaHTMLAttributes<HTMLTextAreaElement>> = ({ className = "", ...rest }) => (
  <textarea
    spellCheck={false}
    {...rest}
    className={`w-full resize-none rounded-md border border-neutral-800 bg-neutral-950 p-2 font-mono text-[11px] leading-relaxed text-white placeholder:text-neutral-600 focus:border-neutral-500 focus:outline-none ${className}`}
  />
);

const CopyBtn: React.FC<{ text: string; label?: string }> = ({ text, label = "Copiar" }) => (
  <Btn disabled={!text} onClick={() => void copyText(text).then(() => toast("Copiado", "info", 1200))}>
    <Copy className="mr-1 inline h-3 w-3" />
    {label}
  </Btn>
);

/** Small tools a developer reaches for ten times a day: format JSON, encode, hash, generate, convert dates and colours. */
export const ToolboxWidget: React.FC<{ node: WorkspaceNode }> = () => {
  // dates and names are drawn in the language of the interface: draw again when it changes
  useLanguage((st) => st.lang);
  const [tab, setTab] = useState("json");
  return (
    <Shell>
      <Tabs tabs={TABS} value={tab} onChange={setTab} />
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {tab === "json" && <Json />}
        {tab === "encode" && <Encode />}
        {tab === "hash" && <Hash />}
        {tab === "gen" && <Generate />}
        {tab === "date" && <DateTool />}
        {tab === "color" && <ColorTool />}
        {tab === "regex" && <RegexTool />}
        {tab === "text" && <TextTool />}
      </div>
    </Shell>
  );
};

const Json: React.FC = () => {
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const run = (spaces: number | null) => {
    try {
      const value = JSON.parse(text);
      setText(spaces === null ? JSON.stringify(value) : JSON.stringify(value, null, spaces));
      setError("");
    } catch (e) {
      setError(jsonError(e));
    }
  };
  const sortKeys = () => {
    const sort = (v: unknown): unknown =>
      Array.isArray(v) ? v.map(sort) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, sort(x)])) : v;
    try {
      setText(JSON.stringify(sort(JSON.parse(text)), null, 2));
      setError("");
    } catch (e) {
      setError(jsonError(e));
    }
  };
  return (
    <div className="space-y-2">
      <Area rows={11} value={text} onChange={(e) => setText(e.target.value)} placeholder='Pega aquí un JSON… {"a":1}' />
      <div className="flex flex-wrap gap-1.5">
        <Btn tone="solid" onClick={() => run(2)}>
          Formatear
        </Btn>
        <Btn onClick={() => run(null)}>Minificar</Btn>
        <Btn onClick={sortKeys}>Ordenar claves</Btn>
        <CopyBtn text={text} />
      </div>
      {error ? <p className="text-red-300">{error}</p> : text && <p className="text-[11px] text-emerald-400">JSON válido</p>}
    </div>
  );
};

const Encode: React.FC = () => {
  const [text, setText] = useState("");
  const [out, setOut] = useState("");
  const [error, setError] = useState("");
  const apply = (fn: () => string) => {
    try {
      setOut(fn());
      setError("");
    } catch (e) {
      setOut("");
      setError(t("No se pudo convertir: el texto no tiene el formato esperado"));
    }
  };
  const bytesOf = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));
  const unbytes = (s: string) => new TextDecoder().decode(Uint8Array.from(atob(s.trim()), (c) => c.charCodeAt(0)));
  return (
    <div className="space-y-2">
      <Area rows={5} value={text} onChange={(e) => setText(e.target.value)} placeholder="Texto…" />
      <div className="flex flex-wrap gap-1.5">
        <Btn onClick={() => apply(() => bytesOf(text))}>Base64 →</Btn>
        <Btn onClick={() => apply(() => unbytes(text))}>← Base64</Btn>
        <Btn onClick={() => apply(() => encodeURIComponent(text))}>URL →</Btn>
        <Btn onClick={() => apply(() => decodeURIComponent(text))}>← URL</Btn>
        <Btn onClick={() => apply(() => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`))}>HTML →</Btn>
        <Btn onClick={() => apply(() => text.replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n))).replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"'))}>← HTML</Btn>
      </div>
      <Area rows={5} readOnly value={out} placeholder="Resultado" />
      {error && <p className="text-red-300">{error}</p>}
      <CopyBtn text={out} />
    </div>
  );
};

const Hash: React.FC = () => {
  const [text, setText] = useState("");
  const [hashes, setHashes] = useState<Record<string, string>>({});
  useEffect(() => {
    let alive = true;
    const data = new TextEncoder().encode(text);
    void Promise.all(
      ["SHA-1", "SHA-256", "SHA-384", "SHA-512"].map(async (algo) => {
        const buf = await crypto.subtle.digest(algo, data);
        return [algo, [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("")] as const;
      })
    ).then((pairs) => alive && setHashes(Object.fromEntries(pairs)));
    return () => {
      alive = false;
    };
  }, [text]);
  return (
    <div className="space-y-2">
      <Area rows={4} value={text} onChange={(e) => setText(e.target.value)} placeholder="Texto a resumir (se calcula mientras escribes)…" />
      {Object.entries(hashes).map(([algo, h]) => (
        <div key={algo} className="space-y-0.5">
          <div className="flex items-center justify-between">
            <span className="text-[11px] text-neutral-500">{algo}</span>
            <button type="button" onClick={() => void copyText(h).then(() => toast("Copiado", "info", 1200))} className="text-[10px] text-neutral-600 hover:text-white cursor-pointer">
              copiar
            </button>
          </div>
          <p className="break-all font-mono text-[11px] text-neutral-300">{h}</p>
        </div>
      ))}
    </div>
  );
};

const Generate: React.FC = () => {
  const [uuids, setUuids] = useState<string[]>(() => [crypto.randomUUID()]);
  const [length, setLength] = useState(20);
  const [sets, setSets] = useState({ lower: true, upper: true, digits: true, symbols: true });
  const [password, setPassword] = useState("");

  const make = () => {
    const pool = [sets.lower && "abcdefghijkmnopqrstuvwxyz", sets.upper && "ABCDEFGHJKLMNPQRSTUVWXYZ", sets.digits && "23456789", sets.symbols && "!@#$%^&*()-_=+[]{};:,.?"].filter(Boolean) as string[];
    if (!pool.length) return setPassword("");
    const all = pool.join("");
    const random = crypto.getRandomValues(new Uint32Array(length));
    // one of each chosen set first, so it always contains what was asked for
    const chars = Array.from(random, (r, i) => (i < pool.length ? pool[i][r % pool[i].length] : all[r % all.length]));
    for (let i = chars.length - 1; i > 0; i--) {
      const j = crypto.getRandomValues(new Uint32Array(1))[0] % (i + 1);
      [chars[i], chars[j]] = [chars[j], chars[i]];
    }
    setPassword(chars.join(""));
  };
  useEffect(make, [length, sets]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="space-y-4">
      <div className="space-y-1.5">
        <div className="flex items-center gap-2">
          <span className="text-[11px] font-medium text-neutral-400">UUID v4</span>
          <Btn className="h-6 px-2" onClick={() => setUuids([crypto.randomUUID()])}>
            <RefreshCw className="h-3 w-3" />
          </Btn>
          <Btn className="h-6 px-2" onClick={() => setUuids(Array.from({ length: 5 }, () => crypto.randomUUID()))}>
            × 5
          </Btn>
          <CopyBtn text={uuids.join("\n")} />
        </div>
        {uuids.map((u) => (
          <p key={u} className="font-mono text-[11px] text-neutral-300">
            {u}
          </p>
        ))}
      </div>
      <div className="space-y-1.5">
        <div className="flex items-center gap-2">
          <span className="text-[11px] font-medium text-neutral-400">Contraseña</span>
          <Btn className="h-6 px-2" onClick={make}>
            <RefreshCw className="h-3 w-3" />
          </Btn>
          <CopyBtn text={password} />
        </div>
        <p className="break-all rounded-md border border-neutral-900 bg-neutral-950 p-2 font-mono text-[12px]">{password}</p>
        <div className="flex flex-wrap items-center gap-3 text-[11px] text-neutral-500">
          <label className="flex items-center gap-1.5">
            {length}
            <input type="range" min={8} max={64} value={length} onChange={(e) => setLength(Number(e.target.value))} className="accent-white" />
          </label>
          {(
            [
              ["lower", "a-z"],
              ["upper", "A-Z"],
              ["digits", "0-9"],
              ["symbols", "#$%"],
            ] as const
          ).map(([k, name]) => (
            <label key={k} className="flex items-center gap-1">
              <input type="checkbox" checked={sets[k]} onChange={(e) => setSets({ ...sets, [k]: e.target.checked })} className="accent-white" />
              {name}
            </label>
          ))}
        </div>
      </div>
    </div>
  );
};

const DateTool: React.FC = () => {
  const [input, setInput] = useState(() => String(Math.floor(Date.now() / 1000)));
  const date = useMemo(() => {
    const t = input.trim();
    if (!t) return null;
    if (/^-?\d+(\.\d+)?$/.test(t)) {
      const n = Number(t);
      // 13 digits are milliseconds, otherwise seconds
      return new Date(Math.abs(n) > 1e11 ? n : n * 1000);
    }
    const d = new Date(t);
    return Number.isNaN(d.getTime()) ? null : d;
  }, [input]);
  const rows: [string, string][] = date && !Number.isNaN(date.getTime())
    ? [
        ["Segundos (epoch)", String(Math.floor(date.getTime() / 1000))],
        ["Milisegundos", String(date.getTime())],
        ["ISO 8601 (UTC)", date.toISOString()],
        ["Local", date.toLocaleString(currentLocale(), { dateStyle: "full", timeStyle: "medium" })],
        ["Relativo", new Intl.RelativeTimeFormat(currentLocale(), { numeric: "auto" }).format(Math.round((date.getTime() - Date.now()) / 60000), "minute")],
      ]
    : [];
  return (
    <div className="space-y-2">
      <div className="flex gap-2">
        <Field value={input} onChange={(e) => setInput(e.target.value)} placeholder="1700000000 · 2025-01-31 · 2025-01-31T10:00:00Z" className="flex-1 font-mono" />
        <Btn onClick={() => setInput(String(Math.floor(Date.now() / 1000)))}>Ahora</Btn>
      </div>
      {!rows.length && input.trim() && <p className="text-red-300">No entiendo esa fecha.</p>}
      {rows.map(([name, value]) => (
        <button key={name} type="button" onClick={() => void copyText(value).then(() => toast("Copiado", "info", 1200))} className="flex w-full items-baseline justify-between gap-3 rounded-md px-2 py-1.5 text-left hover:bg-neutral-950 cursor-pointer">
          <span className="shrink-0 text-[11px] text-neutral-500">{name}</span>
          <span className="break-all text-right font-mono text-[11px]">{value}</span>
        </button>
      ))}
    </div>
  );
};

function parseColor(raw: string): [number, number, number] | null {
  const t = raw.trim().toLowerCase();
  const hex = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/.exec(t);
  if (hex) {
    const h = hex[1].length === 3 ? [...hex[1]].map((c) => c + c).join("") : hex[1];
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  const rgb = /^rgba?\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})/.exec(t);
  if (rgb) return [Math.min(255, +rgb[1]), Math.min(255, +rgb[2]), Math.min(255, +rgb[3])];
  const hsl = /^hsla?\(\s*(\d{1,3})[\s,]+(\d{1,3})%?[\s,]+(\d{1,3})%?/.exec(t);
  if (hsl) {
    const h = +hsl[1] / 360;
    const s = +hsl[2] / 100;
    const l = +hsl[3] / 100;
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    const f = (x: number) => {
      const k = (x + 1) % 1;
      return Math.round(255 * (k < 1 / 6 ? p + (q - p) * 6 * k : k < 1 / 2 ? q : k < 2 / 3 ? p + (q - p) * (2 / 3 - k) * 6 : p));
    };
    return s === 0 ? [Math.round(l * 255), Math.round(l * 255), Math.round(l * 255)] : [f(h + 1 / 3), f(h), f(h - 1 / 3)];
  }
  return null;
}

function toHsl([r, g, b]: [number, number, number]): [number, number, number] {
  const R = r / 255;
  const G = g / 255;
  const B = b / 255;
  const max = Math.max(R, G, B);
  const min = Math.min(R, G, B);
  const l = (max + min) / 2;
  const d = max - min;
  if (!d) return [0, 0, Math.round(l * 100)];
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = max === R ? ((G - B) / d) % 6 : max === G ? (B - R) / d + 2 : (R - G) / d + 4;
  return [Math.round((h * 60 + 360) % 360), Math.round(s * 100), Math.round(l * 100)];
}

function luminance([r, g, b]: [number, number, number]): number {
  const f = (c: number) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

const ColorTool: React.FC = () => {
  const [input, setInput] = useState("#3b82f6");
  const rgb = parseColor(input);
  const hex = rgb ? `#${rgb.map((v) => v.toString(16).padStart(2, "0")).join("")}` : "";
  const hsl = rgb ? toHsl(rgb) : null;
  const contrast = (against: number) => {
    if (!rgb) return 0;
    const a = luminance(rgb);
    return (Math.max(a, against) + 0.05) / (Math.min(a, against) + 0.05);
  };
  const rows: [string, string][] = rgb && hsl ? [["HEX", hex], ["RGB", `rgb(${rgb.join(", ")})`], ["HSL", `hsl(${hsl[0]}, ${hsl[1]}%, ${hsl[2]}%)`]] : [];
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <ColorField value={hex || "#000000"} onChange={setInput} label="Elegir color" className="h-8 w-10 shrink-0 cursor-pointer rounded border border-neutral-700" />
        <Field value={input} onChange={(e) => setInput(e.target.value)} placeholder="#3b82f6 · rgb(59,130,246) · hsl(217,91%,60%)" className="flex-1 font-mono" />
      </div>
      {rgb ? (
        <>
          <div className="h-14 rounded-lg border border-neutral-800" style={{ background: hex }} />
          {rows.map(([name, value]) => (
            <button key={name} type="button" onClick={() => void copyText(value).then(() => toast("Copiado", "info", 1200))} className="flex w-full items-center justify-between rounded-md px-2 py-1.5 hover:bg-neutral-950 cursor-pointer">
              <span className="text-[11px] text-neutral-500">{name}</span>
              <span className="font-mono text-[11px]">{value}</span>
            </button>
          ))}
          <div className="grid grid-cols-2 gap-2 text-[11px]">
            <div className="rounded-md px-3 py-2" style={{ background: hex, color: "#fff" }}>{`Texto blanco · ${contrast(1).toFixed(1)}:1 ${contrast(1) >= 4.5 ? "Pasa" : "No pasa"}`}</div>
            <div className="rounded-md px-3 py-2" style={{ background: hex, color: "#000" }}>{`Texto negro · ${contrast(0).toFixed(1)}:1 ${contrast(0) >= 4.5 ? "Pasa" : "No pasa"}`}</div>
          </div>
        </>
      ) : (
        <p className="text-red-300">No entiendo ese color.</p>
      )}
    </div>
  );
};

const RegexTool: React.FC = () => {
  const [pattern, setPattern] = useState("(\\w+)@(\\w+)\\.com");
  const [flags, setFlags] = useState("g");
  const [text, setText] = useState("ana@correo.com, luis@sitio.com");
  const result = useMemo(() => {
    if (!pattern) return { matches: [] as RegExpMatchArray[], error: "" };
    try {
      const re = new RegExp(pattern, flags.includes("g") ? flags : `${flags}g`);
      return { matches: [...text.matchAll(re)].slice(0, 200), error: "" };
    } catch (e) {
      // the engine explains it in English ("Invalid regular expression: /(/: Unterminated group")
      return { matches: [], error: t("Expresión regular no válida") };
    }
  }, [pattern, flags, text]);
  return (
    <div className="space-y-2">
      <div className="flex gap-2">
        <Field value={pattern} onChange={(e) => setPattern(e.target.value)} placeholder="patrón" className="flex-1 font-mono" aria-label="Patrón" />
        <Field value={flags} onChange={(e) => setFlags(e.target.value.replace(/[^dgimsuvy]/g, ""))} className="w-14 text-center font-mono" aria-label="Banderas" />
      </div>
      <Area rows={5} value={text} onChange={(e) => setText(e.target.value)} placeholder="Texto de prueba…" />
      {result.error ? (
        <p className="text-red-300">{result.error}</p>
      ) : (
        <div className="space-y-1">
          <p className="text-[11px] text-neutral-500">{result.matches.length} {result.matches.length === 1 ? "coincidencia" : "coincidencias"}</p>
          {result.matches.map((m, i) => (
            <div key={i} className="rounded-md border border-neutral-900 px-2 py-1 font-mono text-[11px]">
              <span className="text-emerald-300">{m[0]}</span> <span className="text-neutral-600">@{m.index}</span>
              {m.length > 1 && (
                <span className="ml-2 text-neutral-400">
                  {[...m].slice(1).map((g, gi) => (
                    <span key={gi} className="mr-2">
                      ${gi + 1}={g === undefined ? "∅" : g}
                    </span>
                  ))}
                </span>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

const words = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[^A-Za-z0-9À-ɏ]+/).filter(Boolean);

const TextTool: React.FC = () => {
  const [text, setText] = useState("");
  const [out, setOut] = useState("");
  const w = words(text);
  const stats = [
    ["Caracteres", text.length],
    ["Palabras", text.trim() ? text.trim().split(/\s+/).length : 0],
    ["Líneas", text ? text.split("\n").length : 0],
    ["Bytes", new TextEncoder().encode(text).length],
  ] as const;
  const cases: [string, () => string][] = [
    ["camelCase", () => w.map((x, i) => (i ? x.charAt(0).toUpperCase() + x.slice(1).toLowerCase() : x.toLowerCase())).join("")],
    ["PascalCase", () => w.map((x) => x.charAt(0).toUpperCase() + x.slice(1).toLowerCase()).join("")],
    ["snake_case", () => w.map((x) => x.toLowerCase()).join("_")],
    ["kebab-case", () => w.map((x) => x.toLowerCase()).join("-")],
    ["MAYÚSCULAS", () => text.toUpperCase()],
    ["minúsculas", () => text.toLowerCase()],
    ["Ordenar líneas", () => text.split("\n").sort((a, b) => a.localeCompare(b)).join("\n")],
    ["Quitar duplicadas", () => [...new Set(text.split("\n"))].join("\n")],
    ["Quitar saltos", () => text.replace(/\s*\n\s*/g, " ").trim()],
  ];
  return (
    <div className="space-y-2">
      <Area rows={6} value={text} onChange={(e) => setText(e.target.value)} placeholder="Escribe o pega un texto…" />
      <div className="flex gap-3 text-[11px] text-neutral-500">
        {stats.map(([name, n]) => (
          <span key={name}>
            <span className="font-mono text-white">{n}</span> {name.toLowerCase()}
          </span>
        ))}
      </div>
      <div className="flex flex-wrap gap-1.5">
        {cases.map(([name, fn]) => (
          <Btn key={name} onClick={() => setOut(fn())} className="h-6 px-2 text-[11px]">
            {name}
          </Btn>
        ))}
      </div>
      <Area rows={4} readOnly value={out} placeholder="Resultado" />
      <CopyBtn text={out} />
    </div>
  );
};
