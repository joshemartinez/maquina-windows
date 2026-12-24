import React, { useEffect, useMemo, useState } from "react";
import { CheckCircle2, Loader2, Play, RefreshCw, RotateCcw, Sparkles, Terminal } from "lucide-react";
import { allProviders, defaultChatConfig, KEY_PROVIDERS, providerCredentials, providerLabel } from "../../lib/aiProviders";
import { t } from "../../lib/i18n";
import { aiCliAgents, type CliAgentInfo2 } from "../../lib/tauriBridge";
import {
  CLI_LABELS,
  CLI_PRIORITY,
  CONTEXT_LINE_PRESETS,
  DEFAULT_TERMINAL_AI_SETTINGS,
  effortFor,
  resolveCliAgent,
  type TerminalAiCliChoice,
  type TerminalAiLanguage,
  type TerminalAiMode,
} from "../../lib/terminalExtras/aiSettings";
import { askTerminalAi } from "../../lib/workbench/aiText";
import { useCliEffortLevels } from "../../lib/useCliEffortLevels";
import { EFFORT_LABEL } from "../director/directorOptions";
import { useSettingsStore } from "../../store/useSettingsStore";
import { CliModelSelect, ModelSelect } from "../ui/ModelSelect";
import { Select } from "../ui/kit";
import { Block, Choice, Group, Row, Toggle, inputClass, inputStyle, smallButtonClass } from "./settingsUi";

interface Props {
  onOpenApiProviders?: () => void;
}

export const TerminalAiSection: React.FC<Props> = ({ onOpenApiProviders }) => {
  const ai = useSettingsStore((s) => s.terminalAi);
  const providers = useSettingsStore((s) => s.providers);
  const updateTerminalAi = useSettingsStore((s) => s.updateTerminalAi);

  const [agents, setAgents] = useState<CliAgentInfo2[]>([]);
  const [detecting, setDetecting] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);

  const detect = () => {
    setDetecting(true);
    void aiCliAgents()
      .then((list) => setAgents(list))
      .catch(() => setAgents([]))
      .finally(() => setDetecting(false));
  };

  useEffect(() => {
    detect();
  }, []);

  const providerList = useMemo(() => allProviders(providers), [providers]);
  const defaultCfg = useMemo(() => defaultChatConfig(providers), [providers]);
  const effectiveApiProvider = ai.apiProvider || defaultCfg.apiProvider;
  const effectiveApiLabel = providerLabel(effectiveApiProvider, providers);
  const effectiveCreds = useMemo(
    () => providerCredentials(effectiveApiProvider, providers),
    [effectiveApiProvider, providers]
  );
  const effectiveApiModel = ai.apiModel.trim() || effectiveCreds.model;
  const missingKey = KEY_PROVIDERS.includes(effectiveApiProvider) && !effectiveCreds.apiKey;
  const apiReady = !!effectiveApiModel && !missingKey;

  const resolvedCli = useMemo(() => resolveCliAgent(ai.cliAgent, agents), [ai.cliAgent, agents]);
  const selectedCliInfo = useMemo(
    () => (ai.cliAgent === "auto" ? resolvedCli : agents.find((a) => a.id === ai.cliAgent) ?? null),
    [ai.cliAgent, agents, resolvedCli]
  );

  const defaultProviderName = providerLabel(defaultCfg.apiProvider, providers);
  const installedClis = CLI_PRIORITY.filter((id) => agents.some((a) => a.id === id && a.installed));

  // The reasoning levels come from the CLI that will answer and its model, not from a fixed list
  const effortAgent = ai.cliAgent === "auto" ? resolvedCli?.id ?? null : ai.cliAgent;
  const effortModel = ai.cliAgent === "auto" ? "default" : ai.cliModel || "default";
  const effortAgentName = effortAgent ? CLI_LABELS[effortAgent as keyof typeof CLI_LABELS] ?? effortAgent : "";
  const effortLevels = useCliEffortLevels(effortAgent, effortModel);
  // what a call would use now: a level this CLI/model lacks becomes the nearest one it has (the choice is kept)
  const effectiveEffort = effortLevels?.length ? effortFor(effortLevels, ai.cliEffort) : ai.cliEffort;
  const effortName = (level: string) => t(EFFORT_LABEL[level] ?? level.charAt(0).toUpperCase() + level.slice(1));

  const runConnectionTest = async () => {
    setTesting(true);
    setTestResult(null);
    const started = performance.now();
    try {
      const answer = await askTerminalAi(
        "Responde solo con la palabra ok.",
        "Comprobación de conexión desde Maquina.",
        ai
      );
      const ms = Math.round(performance.now() - started);
      setTestResult({
        ok: true,
        text: `${answer.source} · ${ms} ms · "${answer.text.trim().slice(0, 60)}"`,
      });
    } catch (err) {
      setTestResult({
        ok: false,
        text: String(err).replace(/^Error:\s*/, ""),
      });
    } finally {
      setTesting(false);
    }
  };

  const resetDefaults = () => {
    updateTerminalAi(DEFAULT_TERMINAL_AI_SETTINGS);
    setTestResult(null);
  };

  const showApiControls = ai.mode === "api" || ai.mode === "auto";
  const showCliControls = ai.mode === "cli" || ai.mode === "auto" || (ai.mode === "api" && ai.fallbackToCli);

  return (
    <>
      <Group
        title="Estado actual"
        description="Qué responderá al pulsar «Explicar y arreglar», «Arreglar» o al escribir # en la terminal."
        actions={
          <>
            <button
              type="button"
              className={smallButtonClass}
              disabled={testing}
              onClick={() => void runConnectionTest()}
            >
              {testing ? <Loader2 className="h-3 w-3 animate-spin" /> : <Play className="h-3 w-3" />}
              {t("Probar IA")}
            </button>
            <button
              type="button"
              className={smallButtonClass}
              onClick={resetDefaults}
            >
              <RotateCcw className="h-3 w-3" />
              {t("Restablecer")}
            </button>
          </>
        }
      >
        <Block className="space-y-2">
          {ai.mode === "cli" ? (
            <div className="flex items-start gap-2.5">
              <Terminal className="h-4 w-4 mt-0.5 shrink-0" style={{ color: "var(--tint)" }} />
              <div className="min-w-0 space-y-0.5">
                <p className="font-medium">
                  {resolvedCli
                    ? t("Responderá directamente con {name}", { name: resolvedCli.name })
                    : t("No se detectó la CLI seleccionada en tu PATH")}
                </p>
                <p className="text-[11px]" style={{ color: "var(--muted-foreground)" }} data-no-i18n="">
                  {resolvedCli
                    ? `${resolvedCli.name} · ${ai.cliModel === "default" ? "modelo predeterminado de la CLI" : ai.cliModel} · razonamiento ${effortName(effectiveEffort).toLowerCase()}`
                    : `CLI elegida: ${ai.cliAgent === "auto" ? CLI_PRIORITY.map((id) => CLI_LABELS[id]).join(" → ") : CLI_LABELS[ai.cliAgent]}`}
                </p>
              </div>
            </div>
          ) : (
            <div className="flex items-start gap-2.5">
              <Sparkles className="h-4 w-4 mt-0.5 shrink-0" style={{ color: "var(--tint)" }} />
              <div className="min-w-0 space-y-0.5">
                <p className="font-medium" data-no-i18n="">
                  {apiReady
                    ? `1. ${effectiveApiLabel} (${effectiveApiModel})`
                    : `${effectiveApiLabel}: ${missingKey ? "falta clave de API" : "falta modelo"}`}
                </p>
                <p className="text-[11px]" style={{ color: "var(--muted-foreground)" }}>
                  {ai.mode === "auto" || ai.fallbackToCli
                    ? resolvedCli
                      ? t("Si {provider} no responde o no está abierto, usará automáticamente {cli}.", {
                          provider: effectiveApiLabel,
                          cli: resolvedCli.name,
                        })
                      : t("Si {provider} falla, no hay ninguna CLI instalada para respaldar.", {
                          provider: effectiveApiLabel,
                        })
                    : t("Modo estricto de API: si falla, mostrará el error sin usar ninguna CLI.")}
                </p>
              </div>
            </div>
          )}

          {testResult && (
            <p
              role="status"
              data-no-i18n=""
              className="flex items-center gap-1.5 text-[11px] pt-1"
              style={{ color: testResult.ok ? "var(--terminal-ansi-green)" : "var(--destructive)" }}
            >
              {testResult.ok && <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />}
              <span className="truncate">{testResult.text}</span>
            </p>
          )}
        </Block>
      </Group>

      <Group
        title="Detección y botones en la terminal"
        description="Controla cuándo detecta comandos fallidos y cómo se muestran las ayudas."
      >
        <Row
          label="Mostrar aviso «Falló · Explicar y arreglar»"
          hint="Muestra la pastilla flotante abajo a la derecha cuando el último comando termina con error."
        >
          <Toggle
            label={t("Mostrar aviso «Falló · Explicar y arreglar»")}
            checked={ai.showFailedBadge}
            onChange={(v) => updateTerminalAi({ showFailedBadge: v })}
          />
        </Row>

        <Row
          label="Mostrar botón «Arreglar» en bloques"
          hint="Aparece en la barra flotante al pasar el cursor o seleccionar un bloque fallido en el borde izquierdo."
        >
          <Toggle
            label={t("Mostrar botón «Arreglar» en bloques")}
            checked={ai.showBlockFixButton}
            onChange={(v) => updateTerminalAi({ showBlockFixButton: v })}
          />
        </Row>

        <Row
          label="Diagnosticar automáticamente al fallar"
          hint="Abre la tarjeta «Por qué falló» al instante cuando un comando termina con código distinto de 0."
        >
          <Toggle
            label={t("Diagnosticar automáticamente al fallar")}
            checked={ai.autoExplainOnError}
            onChange={(v) => updateTerminalAi({ autoExplainOnError: v })}
          />
        </Row>

        <Row
          label="Comandos desde lenguaje natural (#)"
          hint="Al escribir # seguido de lo que quieres hacer y pulsar Enter, la IA propone el comando exacto."
        >
          <Toggle
            label={t("Comandos desde lenguaje natural (#)")}
            checked={ai.enableNaturalCommands}
            onChange={(v) => updateTerminalAi({ enableNaturalCommands: v })}
          />
        </Row>
      </Group>

      <Group
        title="Motor y modelo de IA"
        description="Elige si quieres usar una CLI instalada en tu equipo, un proveedor de API concreto o el modo automático."
      >
        <Row
          label="Modo de respuesta"
          hint="El modo «CLI instalada» evita intentar conectarse a Ollama o APIs cuando solo usas una de tus CLIs (Claude Code, Codex, OpenCode, Mistral Vibe…)."
        >
          <Choice<TerminalAiMode>
            value={ai.mode}
            onChange={(mode) => updateTerminalAi({ mode })}
            options={[
              { value: "auto", label: t("Auto (API → CLI)") },
              { value: "cli", label: t("CLI instalada") },
              { value: "api", label: t("Proveedor de API") },
            ]}
          />
        </Row>

        {showApiControls && (
          <>
            <Row
              label="Proveedor de API"
              hint={
                missingKey
                  ? t("Este proveedor necesita una clave de API en Ajustes → IA → Proveedores de API.")
                  : t("Puedes usar el proveedor predeterminado de Ajustes o elegir uno distinto solo para la terminal.")
              }
            >
              <div className="flex items-center gap-2">
                <Select
                  value={ai.apiProvider}
                  aria-label={t("Proveedor de API")}
                  onChange={(e) => updateTerminalAi({ apiProvider: e.target.value, apiModel: "" })}
                  listWidth="auto"
                  style={inputStyle}
                  className={`${inputClass} max-w-[230px]`}
                >
                  <option value="">{`${t("Predeterminado")} (${defaultProviderName})`}</option>
                  {providerList.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </Select>
                {missingKey && onOpenApiProviders && (
                  <button type="button" className={smallButtonClass} onClick={onOpenApiProviders}>
                    {t("Añadir clave")}
                  </button>
                )}
              </div>
            </Row>

            <Row
              label="Modelo de API"
              hint={
                ai.apiModel
                  ? t("Modelo propio para errores y comandos de terminal.")
                  : t("Heredando el modelo configurado en {provider}: {model}", {
                      provider: effectiveApiLabel,
                      model: effectiveCreds.model || t("ninguno"),
                    })
              }
            >
              <div className="flex items-center gap-1.5 min-w-0">
                <div className="w-52 min-w-0">
                  <ModelSelect
                    provider={effectiveApiProvider}
                    value={ai.apiModel || effectiveCreds.model}
                    onChange={(model) => updateTerminalAi({ apiModel: model })}
                    aria-label={t("Modelo de API")}
                    compact
                  />
                </div>
                {ai.apiModel && (
                  <button
                    type="button"
                    className={smallButtonClass}
                    onClick={() => updateTerminalAi({ apiModel: "" })}
                  >
                    {t("Heredar")}
                  </button>
                )}
              </div>
            </Row>
          </>
        )}

        {ai.mode === "api" && (
          <Row
            label="Respaldo automático con CLI"
            hint="Si el proveedor de API falla o falta clave, intenta responder con una de tus CLIs instaladas."
          >
            <Toggle
              label={t("Respaldo automático con CLI")}
              checked={ai.fallbackToCli}
              onChange={(v) => updateTerminalAi({ fallbackToCli: v })}
            />
          </Row>
        )}

        {showCliControls && (
          <>
            <Row
              label={ai.mode === "cli" ? "Agente CLI" : "Agente CLI de respaldo"}
              hint={
                detecting
                  ? t("Detectando herramientas instaladas…")
                  : agents.length
                    ? installedClis.length
                      ? t("Detectadas: {list}", { list: installedClis.map((id) => CLI_LABELS[id]).join(", ") })
                      : t("No se detectó ninguna CLI en tu PATH.")
                    : undefined
              }
            >
              <div className="flex items-center gap-1.5">
                <Select
                  value={ai.cliAgent}
                  aria-label={t("Agente CLI")}
                  onChange={(e) =>
                    updateTerminalAi({
                      cliAgent: e.target.value as TerminalAiCliChoice,
                      cliModel: "default",
                    })
                  }
                  listWidth="auto"
                  style={inputStyle}
                  className={inputClass}
                >
                  <option value="auto">{t("Automático (la primera instalada)")}</option>
                  {/* installed first, then the ones not found */}
                  {[...installedClis, ...CLI_PRIORITY.filter((id) => !installedClis.includes(id))].map((id) => {
                    const installed = agents.find((a) => a.id === id)?.installed;
                    return (
                      <option key={id} value={id}>
                        {`${CLI_LABELS[id]}${agents.length ? (installed ? ` (${t("Instalado")})` : ` (${t("No detectado")})`) : ""}`}
                      </option>
                    );
                  })}
                </Select>
                <button
                  type="button"
                  className={smallButtonClass}
                  disabled={detecting}
                  title={t("Detectar herramientas instaladas")}
                  aria-label={t("Detectar herramientas instaladas")}
                  onClick={detect}
                >
                  <RefreshCw className={`h-3 w-3 ${detecting ? "animate-spin" : ""}`} />
                </button>
              </div>
            </Row>

            {ai.cliAgent !== "auto" && (
              <Row
                label="Modelo de la CLI"
                hint={
                  selectedCliInfo?.installed
                    ? t("«Predeterminado de la CLI» usa el modelo que ya tengas activo en {name}.", {
                        name: CLI_LABELS[ai.cliAgent],
                      })
                    : t("{name} no se detectó en el PATH.", { name: CLI_LABELS[ai.cliAgent] })
                }
              >
                <div className="w-56 min-w-0">
                  <CliModelSelect
                    agent={ai.cliAgent}
                    installed={!!selectedCliInfo?.installed}
                    value={ai.cliModel || "default"}
                    onChange={(cliModel) => updateTerminalAi({ cliModel: cliModel || "default" })}
                    aria-label={t("Modelo de la CLI")}
                    compact
                  />
                </div>
              </Row>
            )}

            <Row
              label="Nivel de razonamiento"
              hint={
                !effortAgent
                  ? t("No hay ninguna CLI instalada para elegir su nivel.")
                  : effortLevels === null
                    ? t("Leyendo los niveles de {name}…", { name: effortAgentName })
                    : !effortLevels.length
                      ? effortAgent === "opencode" && effortModel === "default"
                        ? t("Elige un modelo para ver sus niveles: en {name} el razonamiento depende de cada modelo.", { name: effortAgentName })
                        : effortAgent === "mistral"
                        ? t("{name} no permite elegir el razonamiento desde fuera: cada modelo usa el de su configuración.", { name: effortAgentName })
                        : t("Este modelo de {name} no tiene niveles de razonamiento.", { name: effortAgentName })
                      : effectiveEffort !== ai.cliEffort
                        ? t("{name} no tiene «{level}»: usará «{used}».", { name: effortAgentName, level: effortName(ai.cliEffort), used: effortName(effectiveEffort) })
                        : t("Los niveles son los que admite {name} con este modelo. «Bajo» responde mucho más rápido para errores sencillos de consola.", { name: effortAgentName })
              }
            >
              <Select
                value={effortLevels?.length ? effectiveEffort : ai.cliEffort}
                aria-label={t("Nivel de razonamiento")}
                disabled={!effortLevels?.length}
                onChange={(e) => updateTerminalAi({ cliEffort: e.target.value })}
                listWidth="auto"
                style={inputStyle}
                className={inputClass}
              >
                {(effortLevels?.length ? effortLevels : [ai.cliEffort]).map((level) => (
                  <option key={level} value={level}>
                    {effortName(level)}
                  </option>
                ))}
              </Select>
            </Row>
          </>
        )}
      </Group>

      <Group
        title="Diagnóstico e instrucciones"
        description="Ajusta cuánto contexto lee la IA y personaliza cómo debe explicarte y corregir comandos."
      >
        <Row label="Idioma de las respuestas">
          <Select
            value={ai.responseLanguage}
            aria-label={t("Idioma de las respuestas")}
            onChange={(e) => updateTerminalAi({ responseLanguage: e.target.value as TerminalAiLanguage })}
            style={inputStyle}
            className={inputClass}
          >
            <option value="auto">{t("Igual que la interfaz")}</option>
            <option value="es">Español</option>
            <option value="en">English</option>
            <option value="zh">中文（简体）</option>
          </Select>
        </Row>

        <Row
          label="Líneas de salida analizadas"
          hint="Cuántas líneas finales del comando fallido se envían a la IA para encontrar la causa."
        >
          <Select
            value={ai.contextLines}
            aria-label={t("Líneas de salida analizadas")}
            onChange={(e) => updateTerminalAi({ contextLines: Number(e.target.value) })}
            style={inputStyle}
            className={inputClass}
          >
            {CONTEXT_LINE_PRESETS.map((n) => (
              <option key={n} value={n}>
                {t("{n} líneas", { n })}
              </option>
            ))}
          </Select>
        </Row>

        <Row
          label="Instrucciones personalizadas"
          hint="Se añaden a cada diagnóstico de error y traducción #. Útil para indicar tu gestor de paquetes o reglas propias."
          stacked
        >
          <textarea
            data-no-i18n=""
            rows={3}
            maxLength={1500}
            value={ai.customInstructions}
            onChange={(e) => updateTerminalAi({ customInstructions: e.target.value })}
            aria-label={t("Instrucciones personalizadas")}
            placeholder="Ej.: Prioriza pnpm sobre npm, usa comandos compatibles con PowerShell y explica la causa en pasos muy cortos."
            style={inputStyle}
            className="settings-input w-full rounded-lg border px-2.5 py-2 text-[11px] leading-relaxed focus:outline-none resize-y min-h-[68px]"
          />
        </Row>
      </Group>
    </>
  );
};
