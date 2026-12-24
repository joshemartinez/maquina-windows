import { useId, useState } from "react";
import type { Workspace } from "../../types/workspace";
import { t } from "../../lib/i18n";
import { normalizeWorkspaceIconColor, workspaceIconColor, workspaceIconForeground, WORKSPACE_ICON_COLORS } from "../../lib/workspaceIconColor";
import { isCustomWorkspaceIcon } from "../../lib/customWorkspaceIcons";
import { AnchoredPopover, Button, TextInput } from "../ui/kit";
import { Choice } from "../settings/settingsUi";
import { renderWorkspaceIcon } from "../layout/workspaceIcons";

export function WorkspaceIconColorPopover({ workspace, anchor, onSave, onClose }: {
  workspace: Workspace;
  anchor: DOMRect;
  onSave: (color: string | null | undefined) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState(workspace.iconColor);
  const errorId = useId();
  const normalized = normalizeWorkspaceIconColor(draft);
  const invalid = typeof draft === "string" && normalized === undefined;
  const mode = draft === undefined ? "auto" : draft === null ? "none" : "custom";
  const color = workspaceIconColor(workspace.id, draft);
  const automatic = workspaceIconColor(workspace.id)!;
  return (
    <AnchoredPopover anchor={anchor} label={t("Color del icono")} onClose={onClose} onSubmit={event => {
      event.preventDefault();
      if (invalid) return;
      onSave(normalized);
      onClose();
    }}>
      <div className="flex items-center gap-3">
        <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-xl text-sm font-semibold" style={{ backgroundColor: color ?? "transparent", color: workspaceIconForeground(color) }}>
          {workspace.icon && workspace.icon !== "terminal"
            ? renderWorkspaceIcon(workspace.icon, isCustomWorkspaceIcon(workspace.icon) ? "h-full w-full" : "h-6 w-6", isCustomWorkspaceIcon(workspace.icon) ? "cover" : "contain")
            : workspace.name.trim().charAt(0).toLocaleUpperCase() || "T"}
        </span>
        <div className="min-w-0">
          <h4 className="text-[13px] font-medium text-white">{t("Color del icono")}</h4>
          <p className="truncate text-xs text-neutral-400">{workspace.name}</p>
        </div>
      </div>
      <Choice<"auto" | "none" | "custom"> value={mode} onChange={value => setDraft(value === "auto" ? undefined : value === "none" ? null : automatic)} options={[
        { value: "auto", label: t("Automático") },
        { value: "none", label: t("Sin color") },
        { value: "custom", label: t("Personalizado") },
      ]} />
      {mode === "custom" && <>
        <div className="flex items-center gap-2">
          {WORKSPACE_ICON_COLORS.map(preset => <button key={preset} type="button" aria-label={t("Elegir color {color}", { color: preset })} title={preset} aria-pressed={normalized === preset} onClick={() => setDraft(preset)} className="h-7 w-7 cursor-pointer rounded-full border-2" style={{ backgroundColor: preset, borderColor: normalized === preset ? "var(--foreground)" : "transparent" }} />)}
        </div>
        <div className="flex items-center gap-2">
          <input type="color" aria-label={t("Color personalizado")} value={color ?? automatic} onChange={event => setDraft(event.target.value)} className="h-8 w-10 shrink-0 cursor-pointer rounded-lg border border-neutral-800 bg-transparent p-0.5" />
          <TextInput aria-label={t("Color hexadecimal")} aria-invalid={invalid} aria-describedby={invalid ? errorId : undefined} value={draft ?? ""} onChange={event => setDraft(event.target.value)} placeholder="#7c3aed" spellCheck={false} autoComplete="off" maxLength={7} className="h-8 font-mono text-xs" />
        </div>
        {invalid && <p id={errorId} role="alert" className="text-xs text-red-400">{t("Usa un color hexadecimal como #7c3aed.")}</p>}
      </>}
      <div className="flex justify-end gap-1.5">
        <Button size="sm" variant="ghost" onClick={onClose}>{t("Cancelar")}</Button>
        <Button size="sm" type="submit" variant="primary" disabled={invalid}>{t("Guardar")}</Button>
      </div>
    </AnchoredPopover>
  );
}
