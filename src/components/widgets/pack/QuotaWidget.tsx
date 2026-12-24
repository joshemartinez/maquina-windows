import React, { useCallback, useEffect, useMemo, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { WorkspaceNode } from "../../../types/workspace";
import { quotaClaude, quotaCodex, quotaOpenrouter, usageScan, type OpenRouterQuota, type Quota, type UsageRow } from "../../../lib/tauriBridge";
import { loadChatUsage } from "../../../lib/chatUsage";
import { useSettingsStore } from "../../../store/useSettingsStore";
import { Bar, Btn, Shell, useNow } from "./ui";

const CACHE_KEY = "maquina_quota_cache_v1";

interface Entry<T> {
  at: number;
  data?: T;
  error?: string;
}

function readCache<T>(id: string): Entry<T> | null {
  try {
    return (JSON.parse(localStorage.getItem(CACHE_KEY) || "{}") as Record<string, Entry<T>>)[id] ?? null;
  } catch {
    return null;
  }
}

function writeCache<T>(id: string, entry: Entry<T>) {
  try {
    const all = JSON.parse(localStorage.getItem(CACHE_KEY) || "{}");
    all[id] = entry;
    localStorage.setItem(CACHE_KEY, JSON.stringify(all));
  } catch {
    // the numbers are simply asked again next time
  }
}

/** A fetched value that is remembered between sessions, with its age. `auto` fetches by itself when it is older than 5 minutes. */
function useFetched<T>(id: string, fetcher: () => Promise<T>, auto: boolean) {
  const [entry, setEntry] = useState<Entry<T> | null>(() => readCache<T>(id));
  const [loading, setLoading] = useState(false);
  const refresh = useCallback(() => {
    setLoading(true);
    fetcher()
      .then((data) => ({ at: Date.now(), data }) as Entry<T>)
      .catch((e) => ({ at: Date.now(), error: String(e).replace(/^Error:\s*/, "") }) as Entry<T>)
      .then((next) => {
        writeCache(id, next);
        setEntry(next);
        setLoading(false);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
  useEffect(() => {
    if (auto && (!entry || Date.now() - entry.at > 5 * 60_000)) refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auto, refresh]);
  return { entry, loading, refresh };
}

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return "ahora";
  if (s < 3600) return `hace ${Math.round(s / 60)} min`;
  if (s < 86400) return `hace ${Math.round(s / 3600)} h`;
  return `hace ${Math.round(s / 86400)} d`;
}

function resetsIn(at: number | null, now: number): string {
  if (!at) return "";
  const s = at - Math.floor(now / 1000);
  if (s <= 0) return "ya se reinició";
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `se reinicia en ${d ? `${d} d ` : ""}${h ? `${h} h ` : ""}${!d ? `${m} min` : ""}`.trim();
}

const tokens = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} M` : n >= 1e3 ? `${(n / 1e3).toFixed(n >= 1e5 ? 0 : 1)} k` : String(n));
const money = (n: number) => `$${n.toFixed(n < 10 ? 2 : 0)}`;

const Section: React.FC<{ title: string; hint?: string; right?: React.ReactNode; children: React.ReactNode }> = ({ title, hint, right, children }) => (
  <section className="space-y-2 rounded-xl border border-neutral-900 p-3">
    <div className="flex items-center gap-2">
      <h3 className="text-xs font-medium">{title}</h3>
      {hint && <span className="text-[10px] text-neutral-600">{hint}</span>}
      <span className="ml-auto flex items-center gap-1.5">{right}</span>
    </div>
    {children}
  </section>
);

const Windows: React.FC<{ q: Quota; now: number }> = ({ q, now }) => (
  <div className="space-y-2.5">
    {q.windows.map((w) => (
      <div key={w.name} className="space-y-1">
        <div className="flex items-baseline justify-between gap-2">
          <span>{w.name}</span>
          <span className="font-mono tabular-nums">{w.used_percent.toFixed(0)} %</span>
        </div>
        <Bar value={w.used_percent / 100} />
        <p className="text-[10px] text-neutral-600">{resetsIn(w.resets_at, now)}{w.status && w.status !== "allowed" ? ` · ${w.status}` : ""}</p>
      </div>
    ))}
    {!q.windows.length && <p className="text-[11px] text-neutral-600">La CLI no devolvió ventanas de cuota.</p>}
    {q.note && <p className="text-[10px] text-neutral-600">{q.note}</p>}
  </div>
);

const Status: React.FC<{ entry: Entry<unknown> | null; loading: boolean; now: number; onRefresh: () => void; label?: string }> = ({ entry, loading, now, onRefresh, label }) => (
  <>
    {entry && <span className="text-[10px] text-neutral-600">{ago(now - entry.at)}</span>}
    <Btn aria-label="Actualizar" disabled={loading} onClick={onRefresh} className="h-6 px-2">
      <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
      {label && <span className="ml-1">{label}</span>}
    </Btn>
  </>
);

/** How much of the subscriptions and keys is left, and what has been spent. Only numbers the services really report. */
export const QuotaWidget: React.FC<{ node: WorkspaceNode }> = () => {
  const now = useNow(30_000);
  const openrouterKey = useSettingsStore((s) => s.providers.openrouterKey);
  const claude = useFetched<Quota>("claude", quotaClaude, false);
  const codex = useFetched<Quota>("codex", quotaCodex, true);
  const router = useFetched<OpenRouterQuota>(`openrouter:${openrouterKey ? openrouterKey.slice(-6) : "none"}`, () => quotaOpenrouter(openrouterKey), !!openrouterKey);
  const [usage, setUsage] = useState<UsageRow[]>([]);
  useEffect(() => {
    void usageScan(7).then(setUsage).catch(() => setUsage([]));
  }, []);

  // the backend groups usage by LOCAL day; toISOString() is the UTC day, which is already "tomorrow" in the evening
  const localNow = new Date();
  const today = `${localNow.getFullYear()}-${String(localNow.getMonth() + 1).padStart(2, "0")}-${String(localNow.getDate()).padStart(2, "0")}`;
  const bySource = useMemo(() => {
    const map = new Map<string, { today: number; week: number }>();
    for (const r of usage) {
      const total = r.input + r.output + r.cache_write;
      const cur = map.get(r.source) ?? { today: 0, week: 0 };
      cur.week += total;
      if (r.day === today) cur.today += total;
      map.set(r.source, cur);
    }
    return [...map].sort((a, b) => b[1].week - a[1].week);
  }, [usage, today]);

  const chat = useMemo(() => {
    const week = Date.now() - 7 * 86_400_000;
    const map = new Map<string, number>();
    for (const r of loadChatUsage()) {
      if (new Date(`${r.day}T00:00:00`).getTime() < week) continue;
      map.set(r.provider, (map.get(r.provider) ?? 0) + r.input + r.output);
    }
    return [...map].sort((a, b) => b[1] - a[1]);
  }, []);

  return (
    <Shell>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
        <Section
          title="Claude Code"
          hint="suscripción"
          right={<Status entry={claude.entry} loading={claude.loading} now={now} onRefresh={claude.refresh} label={claude.entry ? undefined : "Consultar"} />}
        >
          {claude.entry?.data ? (
            <Windows q={claude.entry.data} now={now} />
          ) : claude.entry?.error ? (
            <p className="text-[11px] text-red-300">{claude.entry.error}</p>
          ) : (
            <p className="text-[11px] leading-relaxed text-neutral-600">Pulsa «Consultar»: Claude Code informa de su cuota con cada respuesta, así que se envía el mensaje más pequeño posible (gasta una mínima parte de tu suscripción).</p>
          )}
        </Section>

        <Section title="Codex" hint="suscripción" right={<Status entry={codex.entry} loading={codex.loading} now={now} onRefresh={codex.refresh} />}>
          {codex.entry?.data ? <Windows q={codex.entry.data} now={now} /> : codex.entry?.error ? <p className="text-[11px] leading-relaxed text-neutral-500">{codex.entry.error}</p> : <p className="text-[11px] text-neutral-600">Consultando…</p>}
        </Section>

        <Section title="OpenRouter" hint="clave de API" right={openrouterKey ? <Status entry={router.entry} loading={router.loading} now={now} onRefresh={router.refresh} /> : null}>
          {!openrouterKey ? (
            <p className="text-[11px] text-neutral-600">Añade tu clave en Ajustes → IA para ver el saldo y el gasto.</p>
          ) : router.entry?.data ? (
            <div className="space-y-2">
              {router.entry.data.limit !== null && router.entry.data.limit_remaining !== null && (
                <div className="space-y-1">
                  <div className="flex justify-between">
                    <span>Límite de esta clave</span>
                    <span className="font-mono">{`${money(router.entry.data.limit_remaining)} libres de ${money(router.entry.data.limit)}`}</span>
                  </div>
                  <Bar value={router.entry.data.usage / router.entry.data.limit} />
                </div>
              )}
              {router.entry.data.credits_total !== null && router.entry.data.credits_used !== null && (
                <div className="flex justify-between">
                  <span>Saldo de la cuenta</span>
                  <span className="font-mono">{`${money(router.entry.data.credits_total - router.entry.data.credits_used)} de ${money(router.entry.data.credits_total)}`}</span>
                </div>
              )}
              <div className="grid grid-cols-3 gap-2 text-center">
                {(
                  [
                    ["Hoy", router.entry.data.usage_daily],
                    ["Semana", router.entry.data.usage_weekly],
                    ["Mes", router.entry.data.usage_monthly],
                  ] as const
                ).map(([name, v]) => (
                  <div key={name} className="rounded-lg border border-neutral-900 py-1.5">
                    <p className="font-mono text-sm tabular-nums">{money(v)}</p>
                    <p className="text-[10px] text-neutral-600">{name}</p>
                  </div>
                ))}
              </div>
            </div>
          ) : router.entry?.error ? (
            <p className="text-[11px] text-red-300">{router.entry.error}</p>
          ) : (
            <p className="text-[11px] text-neutral-600">Consultando…</p>
          )}
        </Section>

        <Section title="Lo que has gastado" hint="tokens, últimos 7 días">
          {bySource.length === 0 && chat.length === 0 && <p className="text-[11px] text-neutral-600">Todavía no hay consumo registrado.</p>}
          {bySource.map(([source, v]) => (
            <div key={source} className="flex items-center justify-between">
              <span className="capitalize">{source}</span>
              <span className="font-mono tabular-nums text-neutral-400">{`hoy ${tokens(v.today)} · semana ${tokens(v.week)}`}</span>
            </div>
          ))}
          {chat.map(([provider, total]) => (
            <div key={provider} className="flex items-center justify-between">
              <span>{`Chat IA · ${provider}`}</span>
              <span className="font-mono tabular-nums text-neutral-400">{`semana ${tokens(total)}`}</span>
            </div>
          ))}
          <p className="text-[10px] leading-relaxed text-neutral-600">
            OpenAI, Anthropic y OpenCode no publican la cuota con una clave normal (solo con claves de administrador), así que de ellos solo se ve lo que gastas desde Maquina.
          </p>
        </Section>
      </div>
    </Shell>
  );
};
