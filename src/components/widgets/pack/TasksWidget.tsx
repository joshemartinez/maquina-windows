import React, { useState } from "react";
import { ArrowLeft, ArrowRight, Flame, Trash2 } from "lucide-react";
import type { WorkspaceNode } from "../../../types/workspace";
import { uid, useProductivityStore, type Task, type TaskColumn } from "../../../store/useProductivityStore";
import { Btn, Field, Shell } from "./ui";

const COLUMNS: { id: TaskColumn; name: string }[] = [
  { id: "todo", name: "Por hacer" },
  { id: "doing", name: "En curso" },
  { id: "done", name: "Hecho" },
];

const PRIORITY = [
  { name: "Normal", dot: "bg-neutral-600" },
  { name: "Alta", dot: "bg-amber-400" },
  { name: "Urgente", dot: "bg-red-500" },
] as const;

type PriorityFilter = "all" | "urgent" | "high";

/** A three column board. Cards move with the arrows or by dragging them to another column. */
export const TasksWidget: React.FC<{ node: WorkspaceNode }> = () => {
  const tasks = useProductivityStore((s) => s.tasks);
  const patch = useProductivityStore((s) => s.patch);
  const [title, setTitle] = useState("");
  const [over, setOver] = useState<TaskColumn | null>(null);
  const [priorityFilter, setPriorityFilter] = useState<PriorityFilter>("all");

  const move = (id: string, column: TaskColumn) =>
    patch((d) => ({ tasks: d.tasks.map((t) => (t.id === id ? { ...t, column, doneAt: column === "done" ? Date.now() : undefined } : t)) }));
  const add = () => {
    const t = title.trim();
    if (!t) return;
    patch((d) => ({ tasks: [...d.tasks, { id: uid(), title: t, column: "todo", priority: 0, createdAt: Date.now() }] }));
    setTitle("");
  };

  const doneToday = tasks.filter((t) => t.column === "done" && t.doneAt && new Date(t.doneAt).toDateString() === new Date().toDateString()).length;
  const open = tasks.filter((t) => t.column !== "done").length;

  const filteredTasks = tasks.filter((t) => {
    if (priorityFilter === "urgent") return t.priority === 2;
    if (priorityFilter === "high") return t.priority >= 1;
    return true;
  });

  return (
    <Shell>
      <div className="flex shrink-0 items-center gap-2 border-b border-neutral-900 p-2">
        <Field value={title} onChange={(e) => setTitle(e.target.value)} onKeyDown={(e) => e.key === "Enter" && add()} placeholder="Nueva tarea… (Enter)" className="flex-1" />
        <Btn tone="solid" disabled={!title.trim()} onClick={add}>
          Añadir
        </Btn>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2 px-3 py-1.5 text-[11px] text-neutral-500">
        <span>{open === 1 ? "1 pendiente" : `${open} pendientes`}</span>
        <span>·</span>
        <span>{doneToday === 1 ? "1 hecha hoy" : `${doneToday} hechas hoy`}</span>
        <div className="inline-flex items-center gap-0.5 rounded border border-neutral-900 bg-neutral-950 p-0.5 ml-1">
          {(
            [
              ["all", "Todas"],
              ["urgent", "Urgente"],
              ["high", "Alta"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setPriorityFilter(id)}
              className={`h-4 rounded px-1.5 text-[10px] cursor-pointer ${
                priorityFilter === id ? "bg-neutral-800 text-white" : "text-neutral-500 hover:text-white"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        {tasks.some((t) => t.column === "done") && (
          <button type="button" onClick={() => patch((d) => ({ tasks: d.tasks.filter((t) => t.column !== "done") }))} className="ml-auto hover:text-white cursor-pointer">
            Limpiar hechas
          </button>
        )}
      </div>
      <div className="grid min-h-0 flex-1 grid-cols-3 gap-2 overflow-hidden px-2 pb-2">
        {COLUMNS.map((col, ci) => {
          const list = filteredTasks.filter((t) => t.column === col.id).sort((a, b) => b.priority - a.priority || a.createdAt - b.createdAt);
          return (
            <div
              key={col.id}
              onDragOver={(e) => {
                e.preventDefault();
                setOver(col.id);
              }}
              onDragLeave={() => setOver((cur) => (cur === col.id ? null : cur))}
              onDrop={(e) => {
                e.preventDefault();
                setOver(null);
                const id = e.dataTransfer.getData("text/plain");
                if (id) move(id, col.id);
              }}
              className={`flex min-h-0 flex-col rounded-lg border ${over === col.id ? "border-neutral-500 bg-neutral-950" : "border-neutral-900"}`}
            >
              <p className="shrink-0 flex items-center justify-between px-2.5 py-1.5 text-[11px] font-medium text-neutral-400">
                <span>{col.name}</span>
                <span className="rounded bg-neutral-900 px-1.5 py-0.5 font-mono text-[10px] text-neutral-500">{list.length}</span>
              </p>
              <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto px-1.5 pb-1.5">
                {list.map((t) => (
                  <Card key={t.id} task={t} first={ci === 0} last={ci === COLUMNS.length - 1} onMove={(dir) => move(t.id, COLUMNS[ci + dir].id)} />
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </Shell>
  );
};

const Card: React.FC<{ task: Task; first: boolean; last: boolean; onMove: (dir: -1 | 1) => void }> = ({ task, first, last, onMove }) => {
  const patch = useProductivityStore((s) => s.patch);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(task.title);

  const commitEdit = () => {
    const clean = draft.trim();
    if (clean && clean !== task.title) {
      patch((d) => ({ tasks: d.tasks.map((t) => (t.id === task.id ? { ...t, title: clean } : t)) }));
    } else {
      setDraft(task.title);
    }
    setEditing(false);
  };

  return (
    <div
      draggable={!editing}
      onDragStart={(e) => e.dataTransfer.setData("text/plain", task.id)}
      onDoubleClick={() => {
        setDraft(task.title);
        setEditing(true);
      }}
      title="Doble clic para editar título"
      className="group rounded-md border border-neutral-800 bg-neutral-950 p-2 cursor-grab active:cursor-grabbing"
    >
      {editing ? (
        <Field
          autoFocus
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commitEdit}
          onKeyDown={(e) => {
            if (e.key === "Enter") commitEdit();
            else if (e.key === "Escape") {
              setDraft(task.title);
              setEditing(false);
            }
          }}
          className="w-full h-6 px-1.5 text-xs"
        />
      ) : (
        <p className={`break-words leading-snug ${task.column === "done" ? "text-neutral-600 line-through" : ""}`}>{task.title}</p>
      )}
      <div className="mt-1.5 flex items-center gap-1">
        <button
          type="button"
          title={`Prioridad: ${PRIORITY[task.priority].name} (clic para cambiar)`}
          aria-label={`Prioridad ${PRIORITY[task.priority].name}`}
          onClick={() => patch((d) => ({ tasks: d.tasks.map((t) => (t.id === task.id ? { ...t, priority: ((t.priority + 1) % 3) as 0 | 1 | 2 } : t)) }))}
          className="flex h-5 items-center gap-1 rounded px-1 text-[10px] text-neutral-500 hover:bg-neutral-900 cursor-pointer"
        >
          {task.priority === 2 ? <Flame className="h-3 w-3 text-red-500" /> : <span className={`h-2 w-2 rounded-full ${PRIORITY[task.priority].dot}`} />}
          {task.priority ? PRIORITY[task.priority].name : ""}
        </button>
        <span className="ml-auto flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
          {!first && (
            <button type="button" aria-label="Mover a la izquierda" onClick={() => onMove(-1)} className="rounded p-0.5 text-neutral-500 hover:text-white cursor-pointer">
              <ArrowLeft className="h-3 w-3" />
            </button>
          )}
          {!last && (
            <button type="button" aria-label="Mover a la derecha" onClick={() => onMove(1)} className="rounded p-0.5 text-neutral-500 hover:text-white cursor-pointer">
              <ArrowRight className="h-3 w-3" />
            </button>
          )}
          <button type="button" aria-label="Borrar tarea" onClick={() => patch((d) => ({ tasks: d.tasks.filter((t) => t.id !== task.id) }))} className="rounded p-0.5 text-neutral-500 hover:text-red-400 cursor-pointer">
            <Trash2 className="h-3 w-3" />
          </button>
        </span>
      </div>
    </div>
  );
};
