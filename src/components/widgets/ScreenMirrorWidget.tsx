import { Cast, Smartphone } from "lucide-react";
import { t } from "../../lib/i18n";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import type { WorkspaceNode } from "../../types/workspace";
import { AirPlayWidget } from "./AirPlayWidget";
import { AndroidMirrorWidget } from "./AndroidMirrorWidget";

const options = [
  { id: "ios", label: "iPhone y iPad", Icon: Cast },
  { id: "android", label: "Android", Icon: Smartphone },
] as const;

export function ScreenMirrorWidget({ node }: { node: WorkspaceNode }) {
  const update = useWorkspaceStore((state) => state.updateNodeConfig);
  const platform = node.config.mirrorPlatform ?? "ios";
  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-black">
      <div role="group" aria-label={t("Elegir tipo de teléfono")} className="flex shrink-0 gap-1 border-b border-neutral-800 bg-neutral-950 p-1.5">
        {options.map(({ id, label, Icon }) => <button key={id} type="button" aria-pressed={platform === id}
          className="flex h-7 flex-1 items-center justify-center gap-1.5 rounded-md px-2 text-xs text-neutral-400 hover:text-white aria-pressed:bg-[var(--tint-soft)] aria-pressed:text-[var(--foreground)] focus-visible:outline focus-visible:outline-[var(--tint)] cursor-pointer"
          onClick={() => update(node.id, { mirrorPlatform: id })}>
          <Icon size={13} />{t(label)}
        </button>)}
      </div>
      <div className="min-h-0 flex-1">
        {platform === "android" ? <AndroidMirrorWidget node={node} /> : <AirPlayWidget node={node} />}
      </div>
    </div>
  );
}
