import { lazy, Suspense, useEffect, useState } from "react";
import { t } from "../../lib/i18n";
import { AppErrorBoundary } from "../layout/AppErrorBoundary";

// the editor (CodeMirror) and git views load the first time a panel opens, not with the app
const Workbench = lazy(() => import("../workbench/Workbench").then((module) => ({ default: module.Workbench })));

/** The right panel of a terminal tab: the project panel (files and editor, search, agents' turns, git). It is
 * created the first time it shows and then stays mounted, so open files and unsaved text survive tab switches. */
export function TerminalSidebar({ root, cwd, id, workspaceId, hidden, open, paneIds, review, openRequest }: {
  root: string; cwd?: string; id: string; workspaceId: string; hidden: boolean; open: boolean;
  /** The tab's panes: the agents' panel lists their turns */
  paneIds: string[];
  /** Set when a pane's turn chip asked for the agents' changes */
  review?: { turnId?: string; nonce: number };
  /** Set when something asked to open a file here (a Ctrl+click on a path in the terminal) */
  openRequest?: { path: string; line?: number; column?: number; nonce: number };
}) {
  const active = open && !hidden;
  const [mounted, setMounted] = useState(active);
  useEffect(() => { if (active) setMounted(true); }, [active]);
  return <div id={`terminal-sidebar-${id}`} hidden={hidden} className="terminal-sidebar" aria-label={t("Explorador y editor")}>
    {mounted && <AppErrorBoundary showPanel panel={{ name: "editor", id, active }}>
      <Suspense fallback={<p className="terminal-turns-empty">{t("Cargando…")}</p>}>
        <Workbench id={id} root={root || cwd || ""} cwd={cwd} workspaceId={workspaceId} hidden={!active} paneIds={paneIds} review={review} openRequest={openRequest} />
      </Suspense>
    </AppErrorBoundary>}
  </div>;
}
