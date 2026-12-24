import React, { useState } from "react";
import { FolderOpen, Globe, Pencil, Plus, SquareTerminal, X } from "lucide-react";
import type { WorkspaceNode } from "../../../types/workspace";
import { uid, useProductivityStore, type LauncherItem, type LauncherKind } from "../../../store/useProductivityStore";
import { useWorkspaceStore } from "../../../store/useWorkspaceStore";
import { Btn, Empty, Field, Shell } from "./ui";

const KINDS: { id: LauncherKind; name: string; hint: string; icon: React.ElementType }[] = [
  { id: "url", name: "Web", hint: "https://… o localhost:3000", icon: Globe },
  { id: "command", name: "Comando", hint: "npm run dev", icon: SquareTerminal },
  { id: "folder", name: "Carpeta", hint: "D:\\proyectos\\mi-app", icon: FolderOpen },
];

/** One-click buttons for what you open every day: a site, a command in a new terminal, a folder. */
export const LauncherWidget: React.FC<{ node: WorkspaceNode }> = () => {
  const items = useProductivityStore((s) => s.launcher);
  const patch = useProductivityStore((s) => s.patch);
  const addNode = useWorkspaceStore((s) => s.addNode);
  const [editing, setEditing] = useState(false);
  const [adding, setAdding] = useState(false);
  const [label, setLabel] = useState("");
  const [kind, setKind] = useState<LauncherKind>("url");
  const [value, setValue] = useState("");

  const run = (item: LauncherItem) => {
    if (item.kind === "url") {
      const v = item.value.trim();
      addNode("browser", { title: item.label, config: { url: /^[a-z]+:\/\//i.test(v) ? v : `http://${v}` } });
    } else if (item.kind === "command") {
      addNode("terminal", { title: item.label, config: { initCommand: item.value } });
    } else {
      addNode("files", { title: item.label, config: { currentPath: item.value } });
    }
  };

  const save = () => {
    const v = value.trim();
    if (!v) return;
    const name = label.trim() || v.slice(0, 24);
    patch((d) => ({ launcher: [...d.launcher, { id: uid(), label: name, kind, value: v }] }));
    setLabel("");
    setValue("");
    setAdding(false);
  };

  const meta = KINDS.find((k) => k.id === kind) ?? KINDS[0];

  return (
    <Shell>
      <div className="flex shrink-0 items-center gap-1.5 border-b border-neutral-900 p-2">
        <Btn tone={adding ? "solid" : "ghost"} onClick={() => setAdding((v) => !v)}>
          <Plus className="mr-1 inline h-3 w-3" />
          Añadir
        </Btn>
        <Btn aria-pressed={editing} onClick={() => setEditing((v) => !v)}>
          <Pencil className="mr-1 inline h-3 w-3" />
          {editing ? "Listo" : "Editar"}
        </Btn>
      </div>
      {adding && (
        <div className="shrink-0 space-y-1.5 border-b border-neutral-900 p-2.5">
          <div className="flex gap-1">
            {KINDS.map((k) => (
              <button key={k.id} type="button" aria-pressed={kind === k.id} onClick={() => setKind(k.id)} className={`flex h-6 items-center gap-1 rounded-md px-2 cursor-pointer ${kind === k.id ? "bg-neutral-800 text-white" : "text-neutral-500 hover:text-white"}`}>
                <k.icon className="h-3 w-3" />
                {k.name}
              </button>
            ))}
          </div>
          <Field value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Nombre del botón" className="w-full" />
          <div className="flex gap-1.5">
            <Field value={value} onChange={(e) => setValue(e.target.value)} onKeyDown={(e) => e.key === "Enter" && save()} placeholder={meta.hint} className="flex-1 font-mono" />
            <Btn tone="solid" disabled={!value.trim()} onClick={save}>
              Guardar
            </Btn>
          </div>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto p-2.5">
        {!items.length && <Empty>Sin botones todavía. Añade tu web de siempre, el comando que lanzas cada mañana o la carpeta del proyecto.</Empty>}
        <div className="grid grid-cols-2 gap-2">
          {items.map((item) => {
            const Icon = KINDS.find((k) => k.id === item.kind)?.icon ?? Globe;
            return (
              <div key={item.id} className="relative">
                <button type="button" onClick={() => run(item)} title={item.value} className="flex h-14 w-full flex-col items-start justify-center gap-0.5 rounded-lg border border-neutral-800 px-3 text-left hover:border-neutral-600 hover:bg-neutral-950 cursor-pointer">
                  <Icon className="h-3.5 w-3.5 text-neutral-500" />
                  <span className="w-full truncate">{item.label}</span>
                </button>
                {editing && (
                  <button type="button" aria-label={`Quitar ${item.label}`} onClick={() => patch((d) => ({ launcher: d.launcher.filter((x) => x.id !== item.id) }))} className="absolute -right-1 -top-1 flex h-4 w-4 items-center justify-center rounded-full bg-red-500 text-white cursor-pointer">
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </Shell>
  );
};
