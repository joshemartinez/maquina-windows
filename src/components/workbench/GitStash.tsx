import { useEffect, useState } from "react";
import { Archive, ArchiveRestore, Eye, PackageOpen, Trash2, X } from "lucide-react";
import { t } from "../../lib/i18n";
import { errorText, gitAction, gitStashDiff, gitStashList, type StashItem } from "../../lib/workbench/api";
import { useWorkbench } from "./WorkbenchContext";
import { DiffView } from "./DiffView";
import { relativeTime } from "./format";
import { useDialogs, WbButton } from "./ui";

/** Changes put aside (git stash): save them, look at them, bring them back. */
export function GitStash() {
  const wb = useWorkbench();
  const git = wb.git!;
  const repo = git.root;
  const [items, setItems] = useState<StashItem[]>([]);
  const [message, setMessage] = useState("");
  const [untracked, setUntracked] = useState(true);
  const [shown, setShown] = useState<{ index: number; diff: string } | null>(null);
  const dialogs = useDialogs();

  const load = () => gitStashList(repo).then(setItems).catch(() => setItems([]));
  useEffect(() => { void load(); }, [repo, git.stashCount]);

  const run = async (action: Parameters<typeof gitAction>[1], done: string) => {
    try { await gitAction(repo, action); wb.notify(done, "done"); setShown(null); }
    catch (err) { wb.notify(errorText(err), "error"); }
    finally { wb.refreshGit(); void load(); }
  };

  return <div className="wb-stash">
    <div className="wb-stash-new">
      <input value={message} onChange={(e) => setMessage(e.target.value)} placeholder={t("Nota para recordar qué guardas (opcional)")} aria-label={t("Nota del stash")}
        onKeyDown={(e) => { if (e.key === "Enter" && git.files.length) void run({ op: "stashPush", message: message || null, includeUntracked: untracked, paths: null }, t("Cambios guardados aparte")).then(() => setMessage("")); }} />
      <label className="wb-check"><input type="checkbox" checked={untracked} onChange={(e) => setUntracked(e.target.checked)} />{t("Incluir archivos nuevos")}</label>
      <button type="button" className="wb-commit-btn" disabled={!git.files.length} onClick={() => void run({ op: "stashPush", message: message || null, includeUntracked: untracked, paths: null }, t("Cambios guardados aparte")).then(() => setMessage(""))}>
        <Archive size={14} />{t("Guardar cambios aparte")}
      </button>
    </div>
    {!items.length && <div className="wb-empty-state"><PackageOpen size={22} strokeWidth={1.4} /><p>{t("No hay cambios guardados aparte")}</p><small>{t("Úsalo para apartar lo que estás haciendo, cambiar de rama y recuperarlo después.")}</small></div>}
    {items.map((item) => <div key={item.index} className="wb-stash-item">
      <div className="wb-stash-row">
        <span className="wb-branch-name">{item.message}<small>stash@{`{${item.index}}`} · {relativeTime(item.timestamp * 1000)}</small></span>
        <WbButton label={t("Ver cambios")} active={shown?.index === item.index} onClick={async () => {
          if (shown?.index === item.index) { setShown(null); return; }
          try { setShown({ index: item.index, diff: await gitStashDiff(repo, item.index) }); } catch (err) { wb.notify(errorText(err), "error"); }
        }}><Eye size={13} /></WbButton>
        <WbButton label={t("Recuperar y borrarlo (pop)")} onClick={() => void run({ op: "stashApply", index: item.index, pop: true }, t("Cambios recuperados"))}><ArchiveRestore size={13} /></WbButton>
        <button type="button" className="wb-mini" onClick={() => void run({ op: "stashApply", index: item.index, pop: false }, t("Cambios aplicados; el stash se conserva"))}>{t("Aplicar")}</button>
        <WbButton label={t("Borrar")} onClick={() => dialogs.confirm({ title: t("¿Borrar este stash?"), body: item.message, confirm: t("Borrar"), danger: true, run: () => run({ op: "stashDrop", index: item.index }, t("Stash borrado")) })}><Trash2 size={13} /></WbButton>
      </div>
      {shown?.index === item.index && <div className="wb-inline-diff">
        <div className="wb-diff-title"><span>stash@{`{${item.index}}`}</span><span className="wb-grow" /><WbButton label={t("Cerrar")} onClick={() => setShown(null)}><X size={13} /></WbButton></div>
        <DiffView diff={shown.diff} showFiles />
      </div>}
    </div>)}
    {dialogs.element}
  </div>;
}
