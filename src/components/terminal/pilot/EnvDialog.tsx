import { useEffect, useState } from "react";
import { KeyRound, Plus, X } from "lucide-react";
import { Button, Modal } from "../../ui/kit";
import { t } from "../../../lib/i18n";
import { envNameProblem, type EnvVar } from "../../../lib/agentPilot/env";
import { envSecretDelete, envSecretGetMany, envSecretSet } from "../../../lib/agentPilot/api";
import { forgetSecret, rememberSecrets } from "../../../lib/agentPilot/envRuntime";
import { NO_ENV, useAgentPilotStore } from "../../../store/useAgentPilotStore";
import "./pilot.css";

interface Row extends EnvVar {
  key: string;
  /** typed secret value; empty keeps the saved one */
  draft: string;
  /** a secret already saved in the credential store */
  saved: boolean;
}

let rowSeq = 0;
const newRow = (v?: Partial<Row>): Row => ({ key: `r${++rowSeq}`, name: "", value: "", secret: false, draft: "", saved: false, ...v });

/** The space's environment variables: every new terminal of the space gets them. Secrets stay in Windows' store. */
export function EnvDialog({ workspaceId, workspaceName, onClose }: { workspaceId: string; workspaceName: string; onClose: () => void }) {
  const saved = useAgentPilotStore((s) => s.env[workspaceId]) ?? NO_ENV;
  const [rows, setRows] = useState<Row[]>(() => saved.length ? saved.map((v) => newRow({ ...v, value: v.secret ? "" : v.value ?? "", saved: v.secret })) : [newRow()]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const patch = (key: string, p: Partial<Row>) => { setError(""); setRows((list) => list.map((r) => (r.key === key ? { ...r, ...p } : r))); };

  // knowing the saved values lets Maquina notice them in a terminal's output; they are never shown here
  useEffect(() => {
    const names = saved.filter((v) => v.secret).map((v) => v.name);
    void envSecretGetMany(workspaceId, names).then((values) => rememberSecrets(workspaceId, values)).catch(() => {});
  }, [workspaceId]);

  const save = async () => {
    const used = rows.filter((r) => r.name.trim());
    for (const [i, r] of used.entries()) {
      const problem = envNameProblem(r.name.trim(), used.filter((_, j) => j !== i).map((o) => o.name.trim()));
      if (problem) { setError(`${r.name || "?"}: ${t(problem)}`); return; }
      if (r.secret && !r.saved && !r.draft) { setError(t("{name}: escribe el valor del secreto", { name: r.name })); return; }
    }
    setBusy(true);
    try {
      for (const r of used) {
        const name = r.name.trim();
        if (r.secret && r.draft) { await envSecretSet(workspaceId, name, r.draft); rememberSecrets(workspaceId, { [name]: r.draft }); }
      }
      // secrets that were removed or became plain values leave the credential store
      const keptSecrets = new Set(used.filter((r) => r.secret).map((r) => r.name.trim()));
      for (const old of saved.filter((v) => v.secret && !keptSecrets.has(v.name))) { await envSecretDelete(workspaceId, old.name).catch(() => {}); forgetSecret(workspaceId, old.name); }
      useAgentPilotStore.getState().setEnv(workspaceId, used.map((r) => r.secret ? { name: r.name.trim(), secret: true } : { name: r.name.trim(), value: r.value ?? "", secret: false }));
      onClose();
    } catch (err) {
      setError(String(err).replace(/^Error:\s*/, ""));
    } finally { setBusy(false); }
  };

  return <Modal title={<><KeyRound size={16} />{t("Variables de entorno · {space}", { space: workspaceName })}</>} onClose={onClose} width="max-w-2xl"
    footer={<><Button onClick={onClose}>{t("Cancelar")}</Button><Button variant="primary" disabled={busy} onClick={() => void save()}>{t("Guardar")}</Button></>}>
    <div className="pilot pilot-env">
      <p className="pilot-muted">{t("Las terminales nuevas de este espacio (y los agentes que abras en ellas) las reciben. Los secretos se guardan en el Administrador de credenciales de Windows, no en un archivo, y Maquina avisa si un comando va a mostrarlos o si aparecen en pantalla. Las terminales ya abiertas no cambian: ábrelas de nuevo.")}</p>
      {rows.map((r) => <div key={r.key} className="pilot-env-row">
        <input className="pilot-input" value={r.name} spellCheck={false} placeholder="API_KEY" aria-label={t("Nombre")}
          onChange={(e) => patch(r.key, { name: e.target.value.replace(/[^A-Za-z0-9_]/g, "_").toUpperCase() })} />
        {r.secret
          ? <input className="pilot-input" type="password" autoComplete="new-password" value={r.draft} aria-label={t("Valor")}
            placeholder={r.saved ? t("guardado · vacío = conservar") : t("valor secreto")} onChange={(e) => patch(r.key, { draft: e.target.value })} />
          : <input className="pilot-input" value={r.value ?? ""} spellCheck={false} aria-label={t("Valor")} placeholder={t("valor")} onChange={(e) => patch(r.key, { value: e.target.value })} />}
        <label className="pilot-switch"><input type="checkbox" checked={r.secret} onChange={(e) => patch(r.key, { secret: e.target.checked, draft: e.target.checked ? r.value ?? "" : "", value: e.target.checked ? "" : r.value })} />{t("Secreto")}</label>
        <button type="button" className="pilot-x" aria-label={t("Quitar")} onClick={() => setRows((list) => list.length > 1 ? list.filter((x) => x.key !== r.key) : [newRow()])}><X size={13} /></button>
      </div>)}
      <div className="pilot-actions"><button type="button" onClick={() => setRows((list) => [...list, newRow()])}><Plus size={12} />{t("Añadir variable")}</button></div>
      {error && <p className="pilot-error">{error}</p>}
    </div>
  </Modal>;
}
