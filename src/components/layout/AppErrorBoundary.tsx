import React from "react";
import { t } from "../../lib/i18n";
import { logReactUiError, recordPanelTransition, type RecoverablePanel } from "../../lib/uiHealth";
import { mayRetry, RETRY_WINDOW_MS } from "../../lib/uiHealthRules";

type Panel = { name: RecoverablePanel; id: string; active: boolean; header?: React.ReactNode };
type Props = { children: React.ReactNode; showPanel: boolean; panel?: Panel };
type State = { failed: boolean; generation: number; crashes: number[] };

export function UiRecovery({ panel, onRetry }: { panel?: Panel; onRetry: () => void }) {
  const title = panel?.name === "ide" ? t("El chat del modo IDE se interrumpió")
    : panel?.name === "editor" ? t("El explorador y el editor se interrumpieron")
      : t("La interfaz de Maquina se interrumpió");
  return <>
    {panel?.header}
    <div role="alert" data-ui-recovery={panel?.name ?? "app"} style={{
      ...(panel ? { flex: "1 1 auto", minHeight: 0, overflow: "auto" } : { position: "fixed", inset: 0, zIndex: 3000 }),
      display: "grid", placeItems: "center", background: "var(--background)", color: "var(--foreground)",
    }}>
      <div style={{ display: "grid", gap: 12, maxWidth: 420, padding: 24, textAlign: "center" }}>
        <strong style={{ fontSize: 15 }}>{title}</strong>
        <button
          type="button"
          onClick={onRetry}
          style={{ justifySelf: "center", padding: "6px 16px", borderRadius: 8, border: "1px solid var(--border)", background: "transparent", color: "inherit", cursor: "pointer" }}
        >
          {panel ? t("Reintentar panel") : t("Recargar Maquina")}
        </button>
      </div>
    </div>
  </>;
}

/** Keep failures inside their panel. The main window can also retry unexpected errors at the root. */
export class AppErrorBoundary extends React.Component<Props, State> {
  state: State = { failed: false, generation: 0, crashes: [] };
  private retry: number | undefined;

  static getDerivedStateFromError(): Partial<State> {
    return { failed: true };
  }

  componentDidMount(): void {
    const { panel } = this.props;
    if (panel) recordPanelTransition(panel.name, panel.id, panel.active ? "abierto" : "oculto");
  }

  componentDidUpdate(previous: Props): void {
    const { panel } = this.props;
    if (panel && previous.panel?.active !== panel.active) {
      recordPanelTransition(panel.name, panel.id, panel.active ? "mostrado" : "oculto");
    }
  }

  componentDidCatch(error: unknown, info: React.ErrorInfo): void {
    const { panel } = this.props;
    if (panel) {
      logReactUiError(`interfaz-${panel.name}`, error, info.componentStack, `panel ${panel.id} (${panel.active ? "visible" : "oculto"})`);
      return;
    }
    logReactUiError("interfaz", error, info.componentStack);
    const now = Date.now();
    const crashes = [...this.state.crashes.filter((at) => now - at < RETRY_WINDOW_MS), now];
    this.setState({ crashes });
    if (!mayRetry(crashes, now)) return;
    window.clearTimeout(this.retry);
    this.retry = window.setTimeout(this.remount, 50);
  }

  private remount = () => {
    const { panel } = this.props;
    if (panel) recordPanelTransition(panel.name, panel.id, "reintento");
    this.setState((s) => ({ failed: false, generation: s.generation + 1 }));
  };

  componentWillUnmount(): void {
    window.clearTimeout(this.retry);
    const { panel } = this.props;
    if (panel) recordPanelTransition(panel.name, panel.id, "cerrado");
  }

  render(): React.ReactNode {
    const { failed, generation } = this.state;
    const { panel, showPanel } = this.props;
    if (!failed) return <React.Fragment key={generation}>{this.props.children}</React.Fragment>;
    if (!showPanel) return null;
    return <UiRecovery panel={panel} onRetry={panel ? this.remount : reloadMaquina} />;
  }
}

export function reloadMaquina(): void {
  window.location.reload();
}
