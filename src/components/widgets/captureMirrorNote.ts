import { noteImageMarkdown } from "../../lib/noteMedia";
import { toast } from "../../lib/toast";
import { t } from "../../lib/i18n";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";

export async function captureMirrorNote(capture: () => Promise<string>, title: string) {
  const { activeWorkspaceId } = useWorkspaceStore.getState();
  const id = await capture();
  const state = useWorkspaceStore.getState();
  const nodeId = state.saveNoteInWorkspace(activeWorkspaceId, noteImageMarkdown(id, title), title);
  if (!nodeId) throw new Error(t("El espacio ya no está disponible."));
  if (state.activeWorkspaceId === activeWorkspaceId) state.openWorkspaceNote(nodeId, nodeId);
  toast(t("Captura guardada en Notas"), "done");
}
