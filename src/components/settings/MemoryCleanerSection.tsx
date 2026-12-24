import React, { useEffect, useRef, useState } from "react";
import { Keyboard, Loader2, Plus, ShieldCheck, X } from "lucide-react";
import { Block, Choice, Group, Row, Slider, Toggle, inputClass, inputStyle, smallButtonClass } from "./settingsUi";
import { useSettingsStore } from "../../store/useSettingsStore";
import { useMemoryCleanerStore } from "../../store/useMemoryCleanerStore";
import { comboFromEvent } from "../voice/ShortcutCapture";
import { LEVEL_HINT, LEVEL_LABEL, STARTUP_LOCATION_LABEL, parseExclusions, parseLimits, type AppLimit, type MemoryLevel } from "../../lib/memoryCleaner";
import { formatBytes } from "../../lib/systemStatsFormat";
import { isTauriEnvironment, memoryResetIgnored } from "../../lib/tauriBridge";
import { t } from "../../lib/i18n";

/**
 * The global shortcut of «Liberar memoria», recorded by pressing it (Esc cancels). Only Ctrl, Alt or Win count as
 * modifiers on their own: a Shift-only shortcut would take capitals away from every app.
 */
const ShortcutField: React.FC<{ value: string; onCommit: (value: string) => void }> = ({ value, onCommit }) => {
  const [capturing, setCapturing] = useState(false);
  const [hint, setHint] = useState("");
  const commit = useRef(onCommit);
  commit.current = onCommit;
  useEffect(() => {
    if (!capturing) return;
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") {
        setCapturing(false);
        return;
      }
      if (["Control", "Shift", "Alt", "Meta", "OS"].includes(e.key)) return;
      const combo = comboFromEvent(e);
      if (!combo || (!/^F\d+$/.test(combo.split("+").pop()!) && !(e.ctrlKey || e.altKey || e.metaKey))) {
        setHint("Usa una letra, número, Espacio o tecla F junto con Ctrl, Alt o Win");
        return;
      }
      setCapturing(false);
      commit.current(combo);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [capturing]);
  return (
    <span className="flex flex-col items-end gap-1">
      <span className="flex items-center gap-1.5">
        <button
          type="button"
          aria-label={t("Atajo para liberar memoria")}
          aria-pressed={capturing}
          title={t("Haz clic y pulsa la combinación (Esc para cancelar)")}
          className={smallButtonClass}
          style={capturing ? { boxShadow: "0 0 0 1px var(--tint)" } : undefined}
          onClick={() => {
            setHint("");
            setCapturing((c) => !c);
          }}
          onBlur={() => setCapturing(false)}
        >
          <Keyboard size={13} />
          {capturing ? t("Pulsa la combinación…") : value || t("Sin atajo")}
        </button>
        {value && !capturing && (
          <button type="button" className={smallButtonClass} onClick={() => onCommit("")}>
            {t("Quitar")}
          </button>
        )}
      </span>
      {hint && capturing && (
        <span className="text-[10px]" style={{ color: "var(--muted-foreground)" }}>
          {t(hint)}
        </span>
      )}
    </span>
  );
};

/**
 * «Inicio con Windows»: what starts with the machine, biggest first, switched like Task Manager does (the entry stays,
 * Windows just skips it). The ones of every user ask for administrator rights once.
 */
const StartupGroup: React.FC = () => {
  const startup = useMemoryCleanerStore((s) => s.startup);
  const switching = useMemoryCleanerStore((s) => s.switching);
  const loadStartup = useMemoryCleanerStore((s) => s.loadStartup);
  const setStartup = useMemoryCleanerStore((s) => s.setStartup);
  const [showAll, setShowAll] = useState(false);

  useEffect(() => {
    void loadStartup();
  }, [loadStartup]);

  const enabled = startup?.filter((e) => e.enabled).length ?? 0;
  const shown = startup ? (showAll ? startup : startup.slice(0, 12)) : [];
  return (
    <Group
      title="Inicio con Windows"
      description="Cada programa que arranca con Windows ocupa memoria desde que enciendes el equipo. Desactivarlo no lo desinstala ni borra nada: igual que en el Administrador de tareas."
      actions={
        startup ? (
          <span className="text-[11px]" style={{ color: "var(--muted-foreground)" }}>
            {t("{n} de {total} activos", { n: enabled, total: startup.length })}
          </span>
        ) : null
      }
    >
      {!startup ? (
        <Block>
          <span className="flex items-center gap-1.5" style={{ color: "var(--muted-foreground)" }}>
            <Loader2 size={12} className="animate-spin" />
            {t("Leyendo el inicio…")}
          </span>
        </Block>
      ) : startup.length === 0 ? (
        <Block>
          <span style={{ color: "var(--muted-foreground)" }}>{t("Ningún programa arranca con Windows.")}</span>
        </Block>
      ) : (
        <>
          {shown.map((entry) => (
            <div key={entry.id} className="settings-row flex items-center justify-between gap-4 px-4 py-2.5 text-xs" data-testid="memclean-startup-row" data-id={entry.id}>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="truncate" title={entry.command}>
                    {entry.displayName}
                  </span>
                  {entry.machine && (
                    <span title={t("Para todos los usuarios: cambiarlo pide permisos de administrador")}>
                      <ShieldCheck size={11} style={{ color: "var(--muted-foreground)" }} aria-label={t("Necesita permisos de administrador")} />
                    </span>
                  )}
                </div>
                <div className="mt-0.5 truncate text-[11px]" style={{ color: "var(--muted-foreground)" }}>
                  {[entry.running ? t("Abierto ahora · {size}", { size: formatBytes(entry.memory) }) : t("No está abierto"), t(STARTUP_LOCATION_LABEL[entry.location])].join(" · ")}
                </div>
              </div>
              <span className="flex items-center gap-2">
                {switching.includes(entry.id) && <Loader2 size={12} className="animate-spin" style={{ color: "var(--muted-foreground)" }} />}
                <Toggle
                  label={t("Abrir {name} con Windows", { name: entry.displayName })}
                  checked={entry.enabled}
                  disabled={switching.includes(entry.id)}
                  onChange={(v) => void setStartup(entry.id, v)}
                />
              </span>
            </div>
          ))}
          {startup.length > 12 && (
            <Block>
              <button type="button" className={smallButtonClass} onClick={() => setShowAll(!showAll)}>
                {showAll ? t("Mostrar menos") : t("Mostrar los {n}", { n: startup.length })}
              </button>
            </Block>
          )}
        </>
      )}
    </Group>
  );
};

/** Apps that took their memory straight back after being trimmed: «Suave» and «Normal» leave them alone. */
const NONE: string[] = [];

const LearnedRow: React.FC = () => {
  // a constant fallback: a new [] on every read would make zustand re-render forever
  const learned = useMemoryCleanerStore((s) => s.status?.learned ?? NONE);
  const forget = useMemoryCleanerStore((s) => s.forgetLearned);
  return (
    <Row
      label="Apps que necesitan su memoria"
      stacked
      hint="Si una app vuelve a ocupar casi toda su memoria al minuto de recortarla dos veces, recortarla solo hace que Windows la relea del disco: Suave y Normal la dejan en paz. «A fondo» sí la recorta."
    >
      {learned.length === 0 ? (
        <span className="text-[11px]" style={{ color: "var(--muted-foreground)" }}>
          {t("Ninguna todavía: se aprende de cada limpieza.")}
        </span>
      ) : (
        <div className="flex flex-wrap items-center gap-1.5" data-testid="memclean-learned">
          {learned.map((name) => (
            <span key={name} className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px]" style={{ background: "var(--secondary)" }}>
              {name}
              <button
                type="button"
                className="cursor-pointer opacity-60 hover:opacity-100"
                aria-label={t("Olvidar {name}", { name })}
                title={t("Olvidar {name}", { name })}
                onClick={() => void forget(name)}
              >
                <X size={10} />
              </button>
            </span>
          ))}
          <button type="button" className={smallButtonClass} onClick={() => void forget(null)}>
            {t("Olvidar todas")}
          </button>
        </div>
      )}
    </Row>
  );
};

const NO_LIMITS: { name: string; limit: number; current: number; trims: number }[] = [];

/**
 * «Límites por app»: the most RAM an app may hold. Over it, its largest background processes are trimmed (at most
 * every 30 s); the app keeps working and reads back from disk what it really needs.
 */
const LimitsRow: React.FC<{ limits: AppLimit[]; onChange: (limits: AppLimit[]) => void }> = ({ limits, onChange }) => {
  const live = useMemoryCleanerStore((s) => s.status?.limits ?? NO_LIMITS);
  const [name, setName] = useState("");
  const [gb, setGb] = useState("4");
  const add = () => {
    const size = Number(gb.replace(",", "."));
    if (!name.trim() || !Number.isFinite(size) || size <= 0) return;
    const next = parseLimits([...limits, { name: name.trim(), mb: Math.round(size * 1024) }]);
    if (next.length === limits.length) return;
    onChange(next);
    setName("");
  };
  return (
    <Row
      label="Límites por app"
      stacked
      hint="La memoria en RAM que puede ocupar una app como mucho. Si la pasa, se recortan sus procesos más grandes en segundo plano (como mucho cada 30 segundos); la app sigue funcionando. Úsalo con apps que crecen sin control."
    >
      <div className="space-y-1.5" data-testid="memclean-limits">
        {limits.map((limit) => {
          const now = live.find((l) => l.name.toLowerCase() === limit.name.toLowerCase());
          return (
            <div key={limit.name} className="flex items-center gap-2 text-[11px]" data-testid="memclean-limit-row">
              <span className="min-w-0 flex-1 truncate">{limit.name}</span>
              {now && now.current > 0 && (
                <span className="shrink-0" style={{ color: now.current > now.limit ? "#f59e0b" : "var(--muted-foreground)" }}>
                  {t("usa {size}", { size: formatBytes(now.current) })}
                  {now.trims > 0 ? ` · ${t("recortada {n} veces", { n: now.trims })}` : ""}
                </span>
              )}
              <input
                type="number"
                min={0.25}
                step={0.5}
                className={`${inputClass} w-16`}
                style={inputStyle}
                aria-label={t("Límite de {name} en GB", { name: limit.name })}
                defaultValue={String(Math.round((limit.mb / 1024) * 100) / 100)}
                onBlur={(e) => {
                  const size = Number(e.target.value.replace(",", "."));
                  if (Number.isFinite(size) && size > 0) onChange(parseLimits(limits.map((l) => (l === limit ? { ...l, mb: Math.round(size * 1024) } : l))));
                }}
              />
              <span style={{ color: "var(--muted-foreground)" }}>GB</span>
              <button
                type="button"
                className="cursor-pointer opacity-60 hover:opacity-100"
                aria-label={t("Quitar el límite de {name}", { name: limit.name })}
                onClick={() => onChange(limits.filter((l) => l !== limit))}
              >
                <X size={12} />
              </button>
            </div>
          );
        })}
        <div className="flex items-center gap-2">
          <input
            className={`${inputClass} min-w-0 flex-1`}
            style={inputStyle}
            placeholder="chrome"
            aria-label={t("App a limitar")}
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") add();
            }}
          />
          <input
            type="number"
            min={0.25}
            step={0.5}
            className={`${inputClass} w-16`}
            style={inputStyle}
            aria-label={t("Límite en GB")}
            value={gb}
            onChange={(e) => setGb(e.target.value)}
          />
          <span style={{ color: "var(--muted-foreground)" }}>GB</span>
          <button type="button" className={smallButtonClass} onClick={add} disabled={!name.trim()}>
            <Plus size={12} />
            {t("Añadir")}
          </button>
        </div>
      </div>
    </Row>
  );
};

/** Ajustes → Terminal → Memoria: the automatic mode, the leak watch, administrator rights, shortcut and exclusions. */
export const MemoryCleanerSection: React.FC = () => {
  const settings = useSettingsStore((s) => s.memoryCleaner);
  const update = useSettingsStore((s) => s.updateMemoryCleaner);
  const status = useMemoryCleanerStore((s) => s.status);
  const elevating = useMemoryCleanerStore((s) => s.elevating);
  const [exclusions, setExclusions] = useState(settings.exclusions.join(", "));
  const [ignoredReset, setIgnoredReset] = useState(false);

  useEffect(() => {
    setExclusions(settings.exclusions.join(", "));
  }, [settings.exclusions]);

  useEffect(() => {
    void useMemoryCleanerStore.getState().refresh();
  }, []);

  const admin = status ? status.admin.elevated || status.admin.agent : false;

  return (
    <>
      <Group
        title="Limpieza automática"
        description="Libera memoria sola cuando de verdad escasea. Solo usa los niveles Suave y Normal, recorta lo justo, espera entre limpiezas y se detiene si una limpieza no ayuda."
      >
        <Row label="Limpieza automática" hint="Mira la RAM en uso, la memoria comprometida y las lecturas del disco cada 10 segundos.">
          <Toggle label="Limpieza automática" checked={settings.auto} onChange={(v) => update({ auto: v })} />
        </Row>
        <Row
          label="Empezar cuando la RAM en uso pase del"
          hint="Y además Windows esté leyendo del disco: una RAM llena de caché no es un problema. También limpia si la memoria comprometida pasa del 90 % o la RAM del 95 %."
        >
          <Slider label="Empezar cuando la RAM en uso pase del" value={settings.threshold} min={60} max={97} step={1} onChange={(v) => update({ threshold: v })} format={(v) => `${v} %`} />
        </Row>
        <Row label="Esperar entre limpiezas" hint="Si una limpieza libera poco o hace que Windows lea del disco, la espera se duplica.">
          <Slider label="Esperar entre limpiezas" value={settings.cooldownMin} min={1} max={60} step={1} onChange={(v) => update({ cooldownMin: v })} format={(v) => `${v} min`} />
        </Row>
        <Row label="Nivel más fuerte" hint="Con mucha presión sube a Normal. «A fondo» nunca es automático.">
          <Choice<"light" | "normal">
            value={settings.autoLevel}
            onChange={(v) => update({ autoLevel: v })}
            options={[
              { value: "light", label: t(LEVEL_LABEL.light) },
              { value: "normal", label: t(LEVEL_LABEL.normal) },
            ]}
          />
        </Row>
        <Row label="No limpiar en pantalla completa" hint="Juegos, vídeos y presentaciones no se interrumpen.">
          <Toggle label="No limpiar en pantalla completa" checked={settings.skipFullscreen} onChange={(v) => update({ skipFullscreen: v })} />
        </Row>
      </Group>

      <Group
        title="Modo juego"
        description="Se activa solo cuando una app ocupa toda la pantalla durante 10 segundos y se apaga al salir de ella."
      >
        <Row
          label="Modo juego"
          hint="Todo lo que queda en segundo plano pasa a prioridad de memoria baja, así el juego es lo último que pierde memoria. Si la RAM pasa del 70 % al empezar, hace una limpieza Normal mientras carga."
        >
          <Toggle label="Modo juego" checked={settings.gameMode} onChange={(v) => update({ gameMode: v })} />
        </Row>
        <Row
          label="Vaciar la caché si se acaba la memoria libre"
          hint="Lo que hacen ISLC y similares, pero solo durante el juego y solo cuando la memoria libre baja de 1 GB con caché de sobra, como mucho una vez por minuto. Necesita permisos de administrador. Actívalo solo si un juego da tirones."
        >
          <Toggle label="Vaciar la caché si se acaba la memoria libre" checked={settings.gamePurge} disabled={!settings.gameMode} onChange={(v) => update({ gamePurge: v })} />
        </Row>
      </Group>

      <Group title="Permisos y atajo">
        <Row
          label="Permisos de administrador"
          hint="Para vaciar la caché, combinar páginas y recortar programas de otros usuarios. Windows lo pide una vez y dura hasta que cierres Maquina."
        >
          {!isTauriEnvironment() || !status ? null : status.admin.elevated ? (
            <span className="text-[11px]" style={{ color: "var(--muted-foreground)" }}>
              {t("Maquina ya es administrador")}
            </span>
          ) : admin ? (
            <button type="button" className={smallButtonClass} onClick={() => void useMemoryCleanerStore.getState().dropAdmin()}>
              {t("Quitar permisos")}
            </button>
          ) : (
            <button type="button" className={smallButtonClass} disabled={elevating} onClick={() => void useMemoryCleanerStore.getState().elevate()}>
              {elevating ? t("Esperando a Windows…") : t("Activar ahora")}
            </button>
          )}
        </Row>
        <Row label="Pedir permisos al abrir Maquina" hint="Útil con la limpieza automática: sin permisos solo recorta tus programas.">
          <Toggle label="Pedir permisos al abrir Maquina" checked={settings.elevateOnStart} onChange={(v) => update({ elevateOnStart: v })} />
        </Row>
        <Row label="Atajo global" hint="Libera memoria desde cualquier programa, también con Maquina minimizada.">
          <ShortcutField value={settings.shortcut} onCommit={(v) => update({ shortcut: v })} />
        </Row>
        <Row label="Nivel del atajo">
          <Choice<MemoryLevel>
            value={settings.shortcutLevel}
            onChange={(v) => update({ shortcutLevel: v })}
            options={(["light", "normal", "deep"] as MemoryLevel[]).map((level) => ({ value: level, label: t(LEVEL_LABEL[level]) }))}
          />
        </Row>
      </Group>

      <Group title="Programas y fugas">
        <Row
          label="Nunca recortar"
          stacked
          hint="Nombres de programas separados por comas (por ejemplo: obs64, spotify). La app que usas, Maquina, el escritorio y el audio de Windows nunca se recortan."
        >
          <input
            className={`${inputClass} w-full`}
            style={inputStyle}
            value={exclusions}
            placeholder="obs64, spotify"
            aria-label={t("Nunca recortar")}
            onChange={(e) => setExclusions(e.target.value)}
            onBlur={() => update({ exclusions: parseExclusions(exclusions) })}
            onKeyDown={(e) => {
              if (e.key === "Enter") update({ exclusions: parseExclusions(exclusions) });
            }}
          />
        </Row>
        <Row
          label="Prioridad baja en segundo plano"
          hint="Los programas que llevan 10 minutos sin usarse ceden su memoria primero, y solo cuando hace falta: nada se recorta ni se relee mientras sobre RAM. Recuperan su prioridad en cuanto los abres."
        >
          <Toggle label="Prioridad baja en segundo plano" checked={settings.lowerPriority} onChange={(v) => update({ lowerPriority: v })} />
        </Row>
        <Row label="Vigilar fugas de memoria" hint="Cada minuto mira la memoria privada de cada programa y avisa de los que crecen sin parar durante más de 10 minutos.">
          <Toggle label="Vigilar fugas de memoria" checked={settings.leakWatch} onChange={(v) => update({ leakWatch: v })} />
        </Row>
        <Row label="Avisar con una notificación" hint="Cuando un programa con fuga pasa de 1 GB, y otra vez por cada GB más. Dentro de Maquina es un aviso; fuera, una notificación de Windows.">
          <Toggle label="Avisar con una notificación" checked={settings.leakNotify} disabled={!settings.leakWatch} onChange={(v) => update({ leakNotify: v })} />
        </Row>
        <LearnedRow />
        <Row label="Programas ignorados" hint="Los que quitaste de la lista de fugas.">
          <button
            type="button"
            className={smallButtonClass}
            disabled={ignoredReset}
            onClick={() => {
              void memoryResetIgnored().then(() => setIgnoredReset(true));
            }}
          >
            {ignoredReset ? t("Lista vaciada") : t("Volver a avisar de todos")}
          </button>
        </Row>
      </Group>

      <Group title="Maquina y límites" description="Lo que Maquina hace con su propia memoria y con la de las apps que tú elijas.">
        <Row
          label="Usar menos memoria al minimizar Maquina"
          hint="Tras 2 minutos minimizada u oculta, sus ventanas sueltan cachés y memoria; los terminales y agentes siguen funcionando. Mientras la ves no cambia nada, ni el aspecto ni las animaciones."
        >
          <Toggle label="Usar menos memoria al minimizar Maquina" checked={settings.ownSaver} onChange={(v) => update({ ownSaver: v })} />
        </Row>
        {status?.supported !== false && <LimitsRow limits={settings.limits} onChange={(limits) => update({ limits })} />}
      </Group>

      <StartupGroup />

      <Group title="Niveles" description="Ninguno toca la app que estás usando ni a Maquina, y ninguno vacía la caché en espera: ya cuenta como memoria disponible.">
        {(["light", "normal", "deep", "cache"] as const).map((level) => (
          <Row key={level} label={LEVEL_LABEL[level]} hint={LEVEL_HINT[level]} />
        ))}
      </Group>
    </>
  );
};
