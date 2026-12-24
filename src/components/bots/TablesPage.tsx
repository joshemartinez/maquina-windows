import React, { useCallback, useEffect, useMemo, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { Calendar, Download, Hash, Lock, MoreHorizontal, Plus, Search, Table2, ToggleLeft, Trash2, Type, X } from "lucide-react";
import { DockPopupMenu, type DockMenuItem } from "../dock/Dock";
import { Field, Select, TextInput } from "../ui/kit";
import { team, type DataTable, type DataTableSummary, type TableColumn, type TableColumnKind, type TableRow, type TableValue } from "../../lib/team";
import { useTeamStore } from "../../store/useTeamStore";
import { toast } from "../../lib/toast";
import { currentLocale, t } from "../../lib/i18n";
import { openInExplorer } from "../../lib/tauriBridge";

const errText = (e: unknown) => String(e).replace(/^Error:\s*/, "");
const btn = "flex h-7 items-center gap-1.5 rounded-md px-2 text-[12px] text-neutral-300 hover:bg-neutral-900 hover:text-white disabled:opacity-40 cursor-pointer";
const selectCls = "h-8 rounded-md border border-neutral-800 bg-neutral-950 px-2 text-xs text-white";
/** rows drawn at once; the search narrows the rest */
const SHOWN = 500;
const KIND_LABEL: Record<TableColumnKind, string> = { text: "Texto", number: "Número", bool: "Sí / no", date: "Fecha" };
const KIND_ICON: Record<TableColumnKind, React.ReactNode> = {
  text: <Type className="h-3 w-3" />,
  number: <Hash className="h-3 w-3" />,
  bool: <ToggleLeft className="h-3 w-3" />,
  date: <Calendar className="h-3 w-3" />,
};
const KIND_OPTIONS = (Object.keys(KIND_LABEL) as TableColumnKind[]).map((k) => ({ value: k, label: KIND_LABEL[k], text: KIND_LABEL[k] }));

const shown = (v: TableValue | undefined) => (v === undefined ? "" : typeof v === "boolean" ? (v ? "sí" : "no") : String(v));

/** One cell: a checkbox for sí/no, a click-to-edit field for the rest. */
const Cell: React.FC<{ column: TableColumn; value: TableValue | undefined; onSave: (v: TableValue | null) => void }> = ({ column, value, onSave }) => {
  const [draft, setDraft] = useState<string | null>(null);
  if (column.kind === "bool") {
    return (
      <div className="flex h-full items-center px-2">
        <input type="checkbox" checked={value === true} onChange={(e) => onSave(e.target.checked)} aria-label={column.name} />
      </div>
    );
  }
  if (draft === null) {
    return (
      <button type="button" onClick={() => setDraft(shown(value))} className={`block h-full w-full truncate px-2 py-1.5 text-left cursor-text ${column.kind === "number" ? "text-right tabular-nums" : ""}`} title={shown(value)}>
        {shown(value) || <span className="text-neutral-700">—</span>}
      </button>
    );
  }
  const commit = () => {
    const next = draft.trim();
    setDraft(null);
    if (next !== shown(value)) onSave(next === "" ? null : next);
  };
  return (
    <input
      autoFocus
      type={column.kind === "date" ? (draft.includes("T") ? "datetime-local" : "date") : "text"}
      inputMode={column.kind === "number" ? "decimal" : undefined}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") commit();
        if (e.key === "Escape") setDraft(null);
      }}
      aria-label={column.name}
      className="h-full w-full bg-neutral-900 px-2 py-1.5 text-[12px] text-white outline outline-1 outline-neutral-500"
    />
  );
};

const NewTable: React.FC<{ onDone: (id?: string) => void }> = ({ onDone }) => {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [columns, setColumns] = useState<TableColumn[]>([{ name: "Nombre", kind: "text" }]);
  const [busy, setBusy] = useState(false);
  const create = async () => {
    setBusy(true);
    try {
      const tb = await team.tableCreate(name, description, columns.filter((c) => c.name.trim()));
      onDone(tb.id);
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mx-auto w-full max-w-lg space-y-4 p-6">
      <h2 className="text-[14px] font-medium">Nueva tabla</h2>
      <Field label="Nombre">
        <TextInput value={name} onChange={(e) => setName(e.target.value)} placeholder="Clientes" autoFocus />
      </Field>
      <Field label="Descripción" hint="Para qué es: los bots la leen antes de usarla">
        <TextInput value={description} onChange={(e) => setDescription(e.target.value)} />
      </Field>
      <Field label="Columnas">
        <div className="space-y-1.5">
          {columns.map((c, i) => (
            <div key={i} className="flex items-center gap-2">
              <TextInput value={c.name} onChange={(e) => setColumns(columns.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} aria-label="Nombre de la columna" className="flex-1" />
              <Select className={selectCls} value={c.kind} onChange={(e) => setColumns(columns.map((x, j) => (j === i ? { ...x, kind: e.target.value as TableColumnKind } : x)))} aria-label="Tipo" options={KIND_OPTIONS} />
              <button type="button" disabled={columns.length === 1} onClick={() => setColumns(columns.filter((_, j) => j !== i))} aria-label="Quitar columna" className="text-neutral-500 hover:text-white disabled:opacity-30 cursor-pointer">
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
          <button type="button" onClick={() => setColumns([...columns, { name: "", kind: "text" }])} className="flex h-7 items-center gap-1.5 rounded-md border border-dashed border-neutral-700 px-2.5 text-[11px] text-neutral-400 hover:text-white cursor-pointer">
            <Plus className="h-3 w-3" /> Columna
          </button>
        </div>
      </Field>
      <div className="flex gap-2">
        <button type="button" disabled={busy || !name.trim() || !columns.some((c) => c.name.trim())} onClick={() => void create()} className="h-8 rounded-md bg-white px-3 text-xs font-medium text-black hover:bg-neutral-200 disabled:opacity-40 cursor-pointer">
          Crear tabla
        </button>
        <button type="button" onClick={() => onDone()} className="h-8 rounded-md px-3 text-xs text-neutral-400 hover:text-white cursor-pointer">
          Cancelar
        </button>
      </div>
    </div>
  );
};

const TableView: React.FC<{ id: string; onGone: () => void }> = ({ id, onGone }) => {
  const agents = useTeamStore((s) => s.agents);
  const [table, setTable] = useState<DataTable | null>(null);
  const [search, setSearch] = useState("");
  const [menu, setMenu] = useState<{ anchor: DOMRect; rows: DockMenuItem[]; label: string } | null>(null);
  const [newColumn, setNewColumn] = useState<TableColumn | null>(null);
  const [meta, setMeta] = useState<{ name: string; description: string } | null>(null);

  const load = useCallback(() => void team.table(id).then(setTable).catch(onGone), [id, onGone]);
  useEffect(() => {
    load();
    let off: (() => void) | undefined;
    let alive = true;
    void listen<{ id: string }>("team-tables-changed", (e) => e.payload.id === id && load())
      .then((f) => (alive ? (off = f) : f()))
      .catch(() => {});
    return () => {
      alive = false;
      off?.();
    };
  }, [id, load]);

  const rows = useMemo(() => {
    if (!table) return [];
    const q = search.trim().toLowerCase();
    return q ? table.rows.filter((r) => Object.values(r.values).some((v) => shown(v).toLowerCase().includes(q))) : table.rows;
  }, [table, search]);

  if (!table) return null;
  const run = (p: Promise<unknown>) => void p.then(load).catch((e) => toast(errText(e), "error"));
  const who = (by: string) => (by === "user" ? t("ti") : agents.find((a) => a.id === by)?.name ?? by);
  const columnMenu = (c: TableColumn, anchor: DOMRect) =>
    setMenu({
      anchor,
      label: c.name,
      rows: [{ label: "Quitar columna", icon: <Trash2 className="h-3 w-3" />, disabled: table.columns.length === 1, onClick: () => run(team.tableRemoveColumn(table.id, c.name)) }],
    });
  const tableMenu = (anchor: DOMRect) =>
    setMenu({
      anchor,
      label: table.name,
      rows: [
        { label: "Los bots pueden editarla", checked: table.botsWrite, onClick: () => run(team.tableSaveMeta(table.id, table.name, table.description, !table.botsWrite)) },
        { label: "Nombre y descripción", onClick: () => setMeta({ name: table.name, description: table.description }) },
        {
          label: "Exportar a CSV",
          icon: <Download className="h-3 w-3" />,
          onClick: () =>
            void team
              .tableExport(table.id)
              .then((path) => {
                toast(t("Guardado en {path}", { path }));
                void openInExplorer(path).catch(() => {});
              })
              .catch((e) => toast(errText(e), "error")),
        },
        { separator: true },
        // deleting asks once more: the rows cannot be recovered
        {
          label: "Borrar tabla",
          icon: <Trash2 className="h-3 w-3" />,
          items: [{ label: t("Sí, borrar «{name}» y sus {n} filas", { name: table.name, n: table.rows.length }), onClick: () => run(team.tableDelete(table.id).then(onGone)) }],
        },
      ],
    });

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-neutral-800 px-4">
        <Table2 className="h-4 w-4 shrink-0 text-neutral-400" />
        <span className="min-w-0 truncate text-[13px] font-medium">{table.name}</span>
        {!table.botsWrite && (
          <span title="Solo lectura para los bots" className="text-neutral-500">
            <Lock className="h-3 w-3" />
          </span>
        )}
        <span className="hidden min-w-0 truncate text-[12px] text-neutral-500 md:inline">{table.description}</span>
        <span className="flex-1" />
        <label className="flex h-7 items-center gap-1.5 rounded-md border border-neutral-800 px-2 text-[12px]">
          <Search className="h-3 w-3 text-neutral-500" />
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Buscar" aria-label="Buscar en la tabla" className="w-32 bg-transparent text-white placeholder:text-neutral-600 focus:outline-none" />
        </label>
        <button type="button" onClick={() => run(team.tableInsert(table.id, [{}]))} className={btn}>
          <Plus className="h-3.5 w-3.5" /> Fila
        </button>
        <button type="button" onClick={(e) => tableMenu(e.currentTarget.getBoundingClientRect())} aria-label="Opciones de la tabla" title="Opciones de la tabla" className={btn}>
          <MoreHorizontal className="h-3.5 w-3.5" />
        </button>
      </header>
      {meta && (
        <div className="flex flex-wrap items-center gap-2 border-b border-neutral-800 px-4 py-2">
          <TextInput value={meta.name} onChange={(e) => setMeta({ ...meta, name: e.target.value })} aria-label="Nombre" className="w-48" />
          <TextInput value={meta.description} onChange={(e) => setMeta({ ...meta, description: e.target.value })} aria-label="Descripción" placeholder="Descripción" className="min-w-48 flex-1" />
          <button type="button" onClick={() => { run(team.tableSaveMeta(table.id, meta.name, meta.description, table.botsWrite)); setMeta(null); }} className="h-8 rounded-md bg-white px-3 text-xs font-medium text-black hover:bg-neutral-200 cursor-pointer">
            Guardar
          </button>
          <button type="button" onClick={() => setMeta(null)} className="h-8 rounded-md px-2 text-xs text-neutral-400 hover:text-white cursor-pointer">
            Cancelar
          </button>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-auto">
        <table className="min-w-full border-collapse text-[12px]">
          <thead className="sticky top-0 z-10 bg-neutral-950">
            <tr>
              {table.columns.map((c) => (
                <th key={c.name} className="min-w-36 border-b border-r border-neutral-800 p-0 text-left font-normal">
                  <button type="button" onClick={(e) => columnMenu(c, e.currentTarget.getBoundingClientRect())} title={KIND_LABEL[c.kind]} className="flex w-full items-center gap-1.5 px-2 py-1.5 text-neutral-400 hover:text-white cursor-pointer">
                    {KIND_ICON[c.kind]}
                    <span className="truncate">{c.name}</span>
                  </button>
                </th>
              ))}
              <th className="w-full border-b border-neutral-800 p-0 text-left font-normal">
                {newColumn ? (
                  <div className="flex items-center gap-1.5 px-1.5 py-1">
                    <input
                      autoFocus
                      value={newColumn.name}
                      onChange={(e) => setNewColumn({ ...newColumn, name: e.target.value })}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && newColumn.name.trim()) { run(team.tableAddColumn(table.id, newColumn)); setNewColumn(null); }
                        if (e.key === "Escape") setNewColumn(null);
                      }}
                      placeholder="Nombre"
                      aria-label="Nombre de la columna"
                      className="h-6 w-28 rounded border border-neutral-700 bg-neutral-950 px-1.5 text-[12px] text-white focus:outline-none"
                    />
                    <Select className="h-6 rounded border border-neutral-700 bg-neutral-950 px-1 text-[11px] text-white" value={newColumn.kind} onChange={(e) => setNewColumn({ ...newColumn, kind: e.target.value as TableColumnKind })} aria-label="Tipo" options={KIND_OPTIONS} />
                    <button type="button" disabled={!newColumn.name.trim()} onClick={() => { run(team.tableAddColumn(table.id, newColumn)); setNewColumn(null); }} className="text-[11px] text-white disabled:opacity-40 cursor-pointer">
                      Añadir
                    </button>
                  </div>
                ) : (
                  <button type="button" onClick={() => setNewColumn({ name: "", kind: "text" })} aria-label="Añadir columna" title="Añadir columna" className="px-2 py-1.5 text-neutral-500 hover:text-white cursor-pointer">
                    <Plus className="h-3.5 w-3.5" />
                  </button>
                )}
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, SHOWN).map((r: TableRow) => (
              <tr key={r.id} className="group hover:bg-neutral-900/50">
                {table.columns.map((c) => (
                  <td key={c.name} className="h-8 max-w-72 border-b border-r border-neutral-900 p-0 text-neutral-200">
                    <Cell column={c} value={r.values[c.name]} onSave={(v) => run(team.tableUpdateRow(table.id, r.id, { [c.name]: v }))} />
                  </td>
                ))}
                <td className="border-b border-neutral-900 px-2 text-[10.5px] text-neutral-600">
                  <span className="flex items-center gap-2 whitespace-nowrap">
                    <span className="opacity-0 group-hover:opacity-100">{`${who(r.updatedBy)} · ${new Date(r.updatedAt).toLocaleString(currentLocale(), { dateStyle: "short", timeStyle: "short" })}`}</span>
                    <button type="button" onClick={() => run(team.tableDeleteRows(table.id, [r.id]))} aria-label="Borrar fila" title="Borrar fila" className="text-neutral-600 opacity-0 hover:text-red-300 group-hover:opacity-100 cursor-pointer">
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {rows.length === 0 && <p className="p-6 text-center text-[12px] text-neutral-500">{search ? "Nada coincide con la búsqueda" : "Sin filas todavía. Añade una o pídeselo a un bot."}</p>}
        {rows.length > SHOWN && <p className="p-3 text-center text-[11px] text-neutral-500">{t("Se muestran {shown} de {total} filas: busca para encontrar el resto", { shown: SHOWN, total: rows.length })}</p>}
      </div>
      <footer className="shrink-0 border-t border-neutral-800 px-4 py-1.5 text-[11px] text-neutral-500">{t("{n} filas · creada por {who}", { n: table.rows.length, who: who(table.createdBy) })}</footer>
      {menu && <DockPopupMenu anchor={menu.anchor} onClose={() => setMenu(null)} label={menu.label} rows={menu.rows} />}
    </div>
  );
};

/** Bots → Tablas: the team's shared data tables, which bots read and write with their table tools */
export const TablesPage: React.FC = () => {
  const [list, setList] = useState<DataTableSummary[]>([]);
  const [open, setOpen] = useState<string | "new" | null>(null);

  const load = useCallback(() => void team.tables().then(setList).catch(() => {}), []);
  useEffect(() => {
    load();
    let off: (() => void) | undefined;
    let alive = true;
    void listen("team-tables-changed", () => load())
      .then((f) => (alive ? (off = f) : f()))
      .catch(() => {});
    return () => {
      alive = false;
      off?.();
    };
  }, [load]);

  const current = open && open !== "new" && list.some((x) => x.id === open) ? open : open === "new" ? "new" : list[0]?.id ?? null;
  const gone = useCallback(() => setOpen(null), []);

  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <aside className="flex w-56 shrink-0 flex-col border-r border-neutral-800">
        <header className="flex h-12 shrink-0 items-center gap-2 border-b border-neutral-800 px-4">
          <Table2 className="h-4 w-4 text-neutral-400" />
          <span className="text-[13px] font-medium">Tablas</span>
          <span className="text-[12px] text-neutral-500">{list.length}</span>
          <span className="flex-1" />
          <button type="button" onClick={() => setOpen("new")} aria-label="Nueva tabla" title="Nueva tabla" className="flex h-7 w-7 items-center justify-center rounded-md text-neutral-400 hover:bg-neutral-900 hover:text-white cursor-pointer">
            <Plus className="h-3.5 w-3.5" />
          </button>
        </header>
        <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto p-2">
          {list.length === 0 && <p className="p-2 text-[12px] leading-relaxed text-neutral-500">Listas que comparten tus bots: clientes, inventario, seguimiento… Crea una o pídesela a un bot.</p>}
          {list.map((x) => (
            <button key={x.id} type="button" onClick={() => setOpen(x.id)} className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-neutral-900 cursor-pointer ${current === x.id ? "bg-neutral-900" : ""}`}>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[12.5px] text-neutral-200">{x.name}</span>
                <span className="block text-[11px] text-neutral-500">{t("{n} filas", { n: x.rows })}</span>
              </span>
              {!x.botsWrite && <Lock className="h-3 w-3 shrink-0 text-neutral-600" />}
            </button>
          ))}
        </div>
      </aside>
      {current === "new" ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <NewTable onDone={(id) => { load(); setOpen(id ?? null); }} />
        </div>
      ) : current ? (
        <TableView key={current} id={current} onGone={gone} />
      ) : (
        <div className="flex flex-1 items-center justify-center text-[12px] text-neutral-500">Crea tu primera tabla</div>
      )}
    </div>
  );
};
