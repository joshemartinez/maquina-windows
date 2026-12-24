import { useEffect, useState } from "react";
import { Power, RotateCcw } from "lucide-react";
import { Button, Modal } from "../../ui/kit";
import { t } from "../../../lib/i18n";
import { portsList, processKill, type PortInfo } from "../../../lib/tauriBridge";
import { extrasFor } from "../../../lib/terminalExtras/controller";
import { pushAppToast } from "../../../lib/toast";
import "./pilot.css";

/** A command failed because a port was taken: who holds it, close it, and run the command again. */
export function PortBusyDialog({ paneId, port, command, onClose }: { paneId: string; port: number; command: string; onClose: () => void }) {
  const [holders, setHolders] = useState<PortInfo[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    void portsList().then((list) => { if (alive) setHolders(list.filter((p) => p.port === port)); }).catch(() => { if (alive) setHolders([]); });
    return () => { alive = false; };
  }, [port]);
  const free = async (rerun: boolean) => {
    if (!holders?.length) return;
    setBusy(true); setError("");
    try {
      for (const pid of new Set(holders.map((h) => h.pid))) await processKill(pid);
      pushAppToast({ title: t("Puerto {port} liberado", { port }), body: holders.map((h) => h.name).join(", "), tone: "done" });
      if (rerun) { await new Promise((r) => setTimeout(r, 600)); extrasFor(paneId)?.run(command); }
      onClose();
    } catch (err) {
      setError(String(err).replace(/^Error:\s*/, ""));
    } finally { setBusy(false); }
  };
  return <Modal title={t("El puerto {port} está ocupado", { port })} onClose={onClose}
    footer={<><Button onClick={onClose}>{t("Dejarlo")}</Button>
      <Button disabled={busy || !holders?.length} onClick={() => void free(false)}><Power size={13} />{t("Cerrarlo")}</Button>
      <Button variant="primary" disabled={busy || !holders?.length || !extrasFor(paneId)} onClick={() => void free(true)}><RotateCcw size={13} />{t("Cerrarlo y volver a ejecutar")}</Button></>}>
    <div className="pilot">
      <p className="pilot-muted">{t("«{command}» no pudo arrancar porque otro programa ya escucha en ese puerto.", { command: command.slice(0, 80) })}</p>
      {holders === null ? <p className="pilot-muted">{t("Buscando quién lo usa…")}</p>
        : holders.length ? <table className="pilot-table"><thead><tr><th>{t("Programa")}</th><th className="num">PID</th><th>{t("Dirección")}</th></tr></thead>
          <tbody>{holders.map((h) => <tr key={`${h.pid}-${h.address}`}><td>{h.name || "?"}</td><td className="num">{h.pid}</td><td>{h.address}:{h.port}</td></tr>)}</tbody></table>
        : <p className="pilot-muted">{t("Ya no lo usa nadie: puedes volver a ejecutarlo.")}</p>}
      {error && <p className="pilot-error">{error}</p>}
    </div>
  </Modal>;
}
