import React, { useEffect, useRef, useState } from "react";
import { ChevronRight, Copy, ExternalLink, Folder, FolderOpen, FolderPlus, Pencil, Pin, PinOff, Plus, Star, Trash2, X } from "lucide-react";
import { faviconOf, hostOf, inList, sameSite, type Site, type Zone } from "../../lib/browserLibrary";
import { SIDEBAR_MAX, SIDEBAR_MIN, useBrowserLibrary } from "../../store/useBrowserLibraryStore";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { AnchoredPopover, ToolButton } from "../ui/kit";
import { DownloadsTray } from "./DownloadsTray";

interface Props {
  /** The page being shown now (empty on a blank tab) */
  url: string;
  title: string;
  onOpen: (url: string) => void;
  /** Opens an address in another browser (default: a new browser window on the board) */
  onOpenElsewhere?: (url: string) => void;
}

const DRAG_TYPE = "application/x-maquina-site";
const FOLDER_DRAG = "application/x-maquina-folder";

/** The icon of a site, from the site itself; a coloured letter when it has none */
const Favicon: React.FC<{ url: string; size?: number }> = ({ url, size = 16 }) => {
  const src = faviconOf(url);
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [src]);
  const host = hostOf(url);
  if (!src || failed) {
    let hue = 0;
    for (const ch of host) hue = (hue * 31 + ch.charCodeAt(0)) % 360;
    return (
      <span
        aria-hidden="true"
        style={{ width: size, height: size, background: `hsl(${hue} 45% 32%)`, fontSize: Math.round(size * 0.62) }}
        className="inline-flex shrink-0 items-center justify-center rounded-[4px] font-medium uppercase leading-none text-white/90"
      >
        {(host[0] || "?").toUpperCase()}
      </span>
    );
  }
  return <img src={src} alt="" width={size} height={size} draggable={false} onError={() => setFailed(true)} style={{ width: size, height: size }} className="shrink-0 rounded-[4px] object-contain" />;
};

export const BrowserSidebar: React.FC<Props> = ({ url, title, onOpen, onOpenElsewhere }) => {
  const lib = useBrowserLibrary();
  const [editing, setEditing] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [saveMenu, setSaveMenu] = useState(false);
  const [over, setOver] = useState<string | null>(null);
  const [drag, setDrag] = useState(false);
  /** The menu of a pinned site, a favorite, a saved site or a folder (right click) */
  const [menu, setMenu] = useState<{ anchor: DOMRect; site?: Site; zone?: Zone; folderId?: string } | null>(null);
  const openMenu = (e: React.MouseEvent, target: { site?: Site; zone?: Zone; folderId?: string }) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({ anchor: e.currentTarget.getBoundingClientRect(), ...target });
  };
  const dragging = useRef<{ kind: "site" | "folder"; id: string } | null>(null);

  const hasPage = Boolean(url);
  const isFav = hasPage && Boolean(inList(lib.favorites, url));
  const isPinned = hasPage && Boolean(inList(lib.pinned, url));
  const savedIn = hasPage ? [...lib.loose, ...lib.folders.flatMap((f) => f.items)].some((s) => sameSite(s.url, url)) : false;
  const empty = !lib.pinned.length && !lib.favorites.length && !lib.loose.length && !lib.folders.length;

  const startRename = (id: string, current: string) => {
    setRenaming(id);
    setDraft(current);
  };
  const commitRename = (isFolder: boolean) => {
    if (renaming) (isFolder ? lib.renameFolder : lib.rename)(renaming, draft);
    setRenaming(null);
  };
  const addFolder = () => {
    const id = lib.newFolder("Carpeta nueva");
    setEditing(true);
    startRename(id, "Carpeta nueva");
  };
  const saveTo = (zone: Zone) => {
    lib.save(zone, url, title);
    setSaveMenu(false);
  };
  const saveInNewFolder = () => {
    const id = lib.newFolder("Carpeta nueva");
    lib.save(id, url, title);
    setSaveMenu(false);
    setEditing(true);
    startRename(id, "Carpeta nueva");
  };

  // ---- drag and drop: sites go to a list or before another site; folders get reordered
  const dropOn = (zone: Zone, beforeId?: string) => (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setOver(null);
    setDrag(false);
    const d = dragging.current;
    dragging.current = null;
    if (!d) return;
    if (d.kind === "site") lib.move(d.id, zone, beforeId);
  };
  const allowDrop = (key: string, kind: "site" | "folder" = "site") => (e: React.DragEvent) => {
    if (!dragging.current || dragging.current.kind !== kind) return;
    e.preventDefault();
    e.stopPropagation();
    if (over !== key) setOver(key);
  };
  const dragSite = (id: string) => ({
    draggable: renaming !== id,
    onDragStart: (e: React.DragEvent) => {
      dragging.current = { kind: "site", id };
      setDrag(true);
      e.dataTransfer.setData(DRAG_TYPE, id);
      e.dataTransfer.effectAllowed = "move";
    },
    onDragEnd: () => {
      dragging.current = null;
      setDrag(false);
      setOver(null);
    },
  });

  const rowAction = (icon: React.ReactNode, label: string, run: () => void) => (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={(e) => {
        e.stopPropagation();
        run();
      }}
      className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-neutral-500 hover:bg-neutral-800 hover:text-white cursor-pointer"
    >
      {icon}
    </button>
  );

  const renameInput = (isFolder: boolean) => (
    <input
      autoFocus
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onFocus={(e) => e.currentTarget.select()}
      onBlur={() => commitRename(isFolder)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") commitRename(isFolder);
        else if (e.key === "Escape") setRenaming(null);
      }}
      onMouseDown={(e) => e.stopPropagation()}
      aria-label="Nombre"
      className="h-5 min-w-0 flex-1 rounded border border-neutral-600 bg-black px-1 text-[11px] text-white focus:outline-none select-text"
    />
  );

  const siteRow = (site: Site, zone: Zone) => {
    const current = hasPage && sameSite(site.url, url);
    return (
      <div
        key={site.id}
        {...dragSite(site.id)}
        onDragOver={allowDrop(`before:${site.id}`)}
        onDrop={dropOn(zone, site.id)}
        onClick={() => renaming !== site.id && onOpen(site.url)}
        onContextMenu={(e) => openMenu(e, { site, zone })}
        title={`${site.title}\n${site.url}`}
        role="link"
        className={`flex h-6 items-center gap-1.5 rounded-md px-1.5 cursor-pointer ${
          current ? "bg-neutral-800 text-white" : "text-neutral-300 hover:bg-neutral-900 hover:text-white"
        } ${over === `before:${site.id}` ? "shadow-[0_-2px_0_0_var(--tint)]" : ""}`}
      >
        <Favicon url={site.url} />
        {renaming === site.id ? renameInput(false) : <span className="min-w-0 flex-1 truncate text-[11px]">{site.title}</span>}
        {editing && renaming !== site.id && (
          <>
            {rowAction(<Pencil className="h-3 w-3" />, "Cambiar el nombre", () => startRename(site.id, site.title))}
            {rowAction(<X className="h-3 w-3" />, "Quitar de la barra", () => lib.remove(site.id))}
          </>
        )}
      </div>
    );
  };

  // (the number of sites in each section is not shown: it only added noise)
  const section = (label: string, _count: number, children: React.ReactNode, key?: string, drop?: Zone) => (
    <div
      className={`rounded-md ${drop && over === `zone:${drop}` ? "bg-[var(--tint)]/10" : ""}`}
      onDragOver={drop ? allowDrop(`zone:${drop}`) : undefined}
      onDrop={drop ? dropOn(drop) : undefined}
      key={key}
    >
      <div className="flex h-5 items-center justify-between px-1.5 text-[10px] uppercase tracking-wide text-neutral-600">
        <span>{label}</span>
      </div>
      {children}
    </div>
  );

  // ---- resize by dragging the right edge
  const startResize = (e: React.PointerEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = lib.width;
    const move = (ev: PointerEvent) => lib.setWidth(Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, startWidth + ev.clientX - startX)));
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const menuItem = (icon: React.ReactNode, label: string, run: () => void, danger = false) => (
    <button
      key={label}
      type="button"
      role="menuitem"
      onClick={() => {
        setMenu(null);
        run();
      }}
      className={`flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-xs cursor-pointer hover:bg-neutral-900 ${
        danger ? "text-red-400 hover:text-red-300" : "text-neutral-200 hover:text-white"
      }`}
    >
      <span className={`shrink-0 ${danger ? "" : "text-neutral-500"}`}>{icon}</span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
    </button>
  );
  const menuLabel = (text: string) => (
    <div key={text} className="px-2 pb-0.5 pt-1.5 text-[10px] uppercase tracking-wide text-neutral-600">
      {text}
    </div>
  );
  const menuLine = (k: string) => <div key={k} className="my-1 h-px bg-neutral-800" />;
  const openElsewhere = (target: string) => onOpenElsewhere ? onOpenElsewhere(target) : useWorkspaceStore.getState().addNode("browser", { config: { url: target } });

  const siteMenu = (site: Site, zone: Zone) => {
    const pinned = Boolean(inList(lib.pinned, site.url));
    const fav = Boolean(inList(lib.favorites, site.url));
    const places: { zone: Zone; name: string }[] = [
      ...(zone === "loose" ? [] : [{ zone: "loose" as Zone, name: "Sin carpeta" }]),
      ...lib.folders.filter((f) => f.id !== zone).map((f) => ({ zone: f.id as Zone, name: f.name })),
    ];
    return [
      menuItem(<ExternalLink className="h-3.5 w-3.5" />, "Abrir", () => onOpen(site.url)),
      menuItem(<ExternalLink className="h-3.5 w-3.5" />, "Abrir en otro navegador", () => openElsewhere(site.url)),
      menuItem(<Copy className="h-3.5 w-3.5" />, "Copiar la dirección", () => void navigator.clipboard?.writeText(site.url).catch(() => {})),
      menuLine("a"),
      menuItem(<Pencil className="h-3.5 w-3.5" />, "Cambiar el nombre", () => startRename(site.id, site.title)),
      menuItem(pinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />, pinned ? "Quitar de fijadas" : "Fijar", () => lib.toggle("pinned", site.url, site.title)),
      menuItem(<Star className={`h-3.5 w-3.5 ${fav ? "fill-amber-300 text-amber-300" : ""}`} />, fav ? "Quitar de favoritas" : "Añadir a favoritas", () => lib.toggle("favorites", site.url, site.title)),
      ...(places.length ? [menuLine("b"), menuLabel("Mover a"), ...places.map((p) => menuItem(<Folder className="h-3.5 w-3.5" />, p.name, () => lib.move(site.id, p.zone)))] : []),
      menuLine("c"),
      menuItem(<Trash2 className="h-3.5 w-3.5" />, "Quitar de la barra", () => lib.remove(site.id), true),
    ];
  };

  const folderMenu = (id: string) => {
    const f = lib.folders.find((x) => x.id === id);
    if (!f) return null;
    const index = lib.folders.indexOf(f);
    return [
      menuItem(<ChevronRight className={`h-3.5 w-3.5 ${f.open ? "rotate-90" : ""}`} />, f.open ? "Plegar" : "Desplegar", () => lib.toggleFolder(id)),
      menuItem(<Pencil className="h-3.5 w-3.5" />, "Cambiar el nombre", () => startRename(id, f.name)),
      menuItem(<FolderPlus className="h-3.5 w-3.5" />, "Nueva carpeta", addFolder),
      ...(url ? [menuItem(<Plus className="h-3.5 w-3.5" />, "Guardar esta página aquí", () => lib.save(id, url, title))] : []),
      ...(f.items.length ? [menuItem(<ExternalLink className="h-3.5 w-3.5" />, "Abrir todas en otros navegadores", () => f.items.forEach((x) => openElsewhere(x.url)))] : []),
      ...(index > 0 ? [menuItem(<ChevronRight className="h-3.5 w-3.5 -rotate-90" />, "Subir", () => lib.moveFolder(id, lib.folders[index - 1].id))] : []),
      ...(index < lib.folders.length - 1 ? [menuItem(<ChevronRight className="h-3.5 w-3.5 rotate-90" />, "Bajar", () => lib.moveFolder(id, lib.folders[index + 2]?.id))] : []),
      menuLine("d"),
      menuItem(<Trash2 className="h-3.5 w-3.5" />, "Borrar la carpeta (sus sitios se conservan)", () => lib.removeFolder(id), true),
    ];
  };

  const pageButton = (active: boolean, icon: React.ReactNode, label: string, run: () => void, on: string) => (
    <button
      type="button"
      disabled={!hasPage}
      onClick={run}
      aria-pressed={active}
      title={active ? on : label}
      className={`flex h-7 min-w-0 flex-1 items-center justify-center gap-1 rounded-md border px-1 text-[11px] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
        active ? "border-neutral-500 bg-neutral-800 text-white" : "border-neutral-800 text-neutral-300 hover:border-neutral-600 hover:bg-neutral-900 hover:text-white"
      }`}
    >
      {icon}
      <span className="truncate">{label}</span>
    </button>
  );

  return (
    <aside
      aria-label="Barra lateral del navegador"
      style={{ width: lib.width }}
      className="relative flex h-full shrink-0 flex-col border-r border-neutral-800 bg-neutral-950 text-xs"
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div onPointerDown={startResize} className="absolute inset-y-0 -right-1 z-10 w-2 cursor-col-resize" aria-hidden="true" />

      <div className="flex h-9 shrink-0 items-center justify-between border-b border-neutral-800 pl-3 pr-1.5">
        <span className="text-[11px] font-medium text-neutral-300">Mis sitios</span>
        <div className="flex items-center gap-0.5">
          <ToolButton onClick={addFolder} icon={<FolderPlus className="h-3.5 w-3.5" />} title="Nueva carpeta" />
          <ToolButton active={editing} onClick={() => setEditing(!editing)} icon={<Pencil className="h-3.5 w-3.5" />} title={editing ? "Terminar de editar" : "Editar: renombrar y quitar"} />
        </div>
      </div>

      <div className="shrink-0 space-y-1.5 border-b border-neutral-800 p-2">
        <div className="grid grid-cols-2 gap-1">
          {pageButton(isFav, <Star className={`h-3 w-3 shrink-0 ${isFav ? "fill-amber-300 text-amber-300" : ""}`} />, "Favorita", () => lib.toggle("favorites", url, title), "Quitar de favoritas")}
          {pageButton(isPinned, isPinned ? <PinOff className="h-3 w-3 shrink-0" /> : <Pin className="h-3 w-3 shrink-0" />, isPinned ? "Fijada" : "Fijar", () => lib.toggle("pinned", url, title), "Desfijar")}
          <div className="col-span-2 flex">
            {pageButton(saveMenu || savedIn, <Plus className="h-3 w-3 shrink-0" />, "Guardar en una carpeta…", () => setSaveMenu(!saveMenu), "Guardada: elige otra carpeta")}
          </div>
        </div>
        {saveMenu && hasPage && (
          <div className="space-y-0.5 rounded-md border border-neutral-800 bg-black p-1" role="menu" aria-label="Guardar en">
            <button type="button" role="menuitem" onClick={() => saveTo("loose")} className="flex h-6 w-full items-center gap-1.5 rounded px-1.5 text-left text-[11px] text-neutral-300 hover:bg-neutral-900 hover:text-white cursor-pointer">
              <Folder className="h-3 w-3 text-neutral-500" /> Sin carpeta
            </button>
            {lib.folders.map((f) => (
              <button key={f.id} type="button" role="menuitem" onClick={() => saveTo(f.id)} className="flex h-6 w-full items-center gap-1.5 rounded px-1.5 text-left text-[11px] text-neutral-300 hover:bg-neutral-900 hover:text-white cursor-pointer">
                <Folder className="h-3 w-3 text-neutral-500" /> <span className="truncate">{f.name}</span>
              </button>
            ))}
            <button type="button" role="menuitem" onClick={saveInNewFolder} className="flex h-6 w-full items-center gap-1.5 rounded px-1.5 text-left text-[11px] text-neutral-300 hover:bg-neutral-900 hover:text-white cursor-pointer">
              <FolderPlus className="h-3 w-3 text-neutral-500" /> Nueva carpeta…
            </button>
          </div>
        )}
      </div>

      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-2">
        {empty && (
          <p className="px-1 text-[11px] leading-relaxed text-neutral-600">
            Marca una página como favorita, fíjala o guárdala en una carpeta, y la tendrás aquí en todos tus navegadores.
          </p>
        )}

        {(lib.pinned.length > 0 || drag) &&
          section(
            "Fijadas",
            lib.pinned.length,
            <div className="grid grid-cols-4 gap-1 px-0.5 pb-0.5">
              {lib.pinned.map((s) => {
                const current = hasPage && sameSite(s.url, url);
                return (
                  <div
                    key={s.id}
                    {...dragSite(s.id)}
                    onDragOver={allowDrop(`before:${s.id}`)}
                    onDrop={dropOn("pinned", s.id)}
                    className={`relative flex aspect-square items-center justify-center rounded-lg border cursor-pointer ${
                      current ? "border-neutral-500 bg-neutral-800" : "border-neutral-800 bg-black hover:border-neutral-600 hover:bg-neutral-900"
                    } ${over === `before:${s.id}` ? "ring-2 ring-[var(--tint)]" : ""}`}
                    onClick={() => onOpen(s.url)}
                    onContextMenu={(e) => openMenu(e, { site: s, zone: "pinned" })}
                    title={`${s.title}\n${s.url}`}
                    role="link"
                    aria-label={s.title}
                  >
                    <Favicon url={s.url} size={20} />
                    {editing && (
                      <button
                        type="button"
                        aria-label="Desfijar"
                        title="Desfijar"
                        onClick={(e) => {
                          e.stopPropagation();
                          lib.remove(s.id);
                        }}
                        className="absolute -right-1 -top-1 flex h-4 w-4 items-center justify-center rounded-full border border-neutral-700 bg-neutral-900 text-neutral-300 hover:text-white cursor-pointer"
                      >
                        <X className="h-2.5 w-2.5" />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>,
            "pinned",
            "pinned"
          )}

        {(lib.favorites.length > 0 || drag) &&
          section(
            "Favoritas",
            lib.favorites.length,
            <div className="space-y-px">
              {lib.favorites.map((s) => siteRow(s, "favorites"))}
            </div>,
            "favorites",
            "favorites"
          )}

        {lib.folders.length > 0 &&
          section(
            "Carpetas",
            lib.folders.length,
            <div className="space-y-0.5">
              {lib.folders.map((f) => (
                <div key={f.id}>
                  <div
                    draggable={renaming !== f.id}
                    onDragStart={(e) => {
                      dragging.current = { kind: "folder", id: f.id };
                      setDrag(true);
                      e.dataTransfer.setData(FOLDER_DRAG, f.id);
                      e.dataTransfer.effectAllowed = "move";
                    }}
                    onDragEnd={() => {
                      dragging.current = null;
                      setDrag(false);
                      setOver(null);
                    }}
                    onDragOver={(e) => {
                      if (dragging.current?.kind === "folder") allowDrop(`folder-before:${f.id}`, "folder")(e);
                      else allowDrop(`folder:${f.id}`)(e);
                    }}
                    onDrop={(e) => {
                      if (dragging.current?.kind === "folder") {
                        e.preventDefault();
                        e.stopPropagation();
                        const id = dragging.current.id;
                        dragging.current = null;
                        setDrag(false);
                        setOver(null);
                        lib.moveFolder(id, f.id);
                      } else dropOn(f.id)(e);
                    }}
                    onClick={() => renaming !== f.id && lib.toggleFolder(f.id)}
                    onContextMenu={(e) => openMenu(e, { folderId: f.id })}
                    role="button"
                    aria-expanded={f.open}
                    aria-label={`Carpeta ${f.name}`}
                    className={`flex h-6 items-center gap-1 rounded-md px-1 text-neutral-200 cursor-pointer hover:bg-neutral-900 ${
                      over === `folder:${f.id}` ? "bg-[var(--tint-soft)]" : ""
                    } ${over === `folder-before:${f.id}` ? "shadow-[0_-2px_0_0_var(--tint)]" : ""}`}
                  >
                    <ChevronRight className={`h-3 w-3 shrink-0 text-neutral-500 transition-transform ${f.open ? "rotate-90" : ""}`} />
                    {f.open ? <FolderOpen className="h-3.5 w-3.5 shrink-0 text-neutral-400" /> : <Folder className="h-3.5 w-3.5 shrink-0 text-neutral-400" />}
                    {renaming === f.id ? renameInput(true) : <span className="min-w-0 flex-1 truncate text-[11px]">{f.name}</span>}
                    {editing && renaming !== f.id && (
                      <>
                        {rowAction(<Pencil className="h-3 w-3" />, "Cambiar el nombre", () => startRename(f.id, f.name))}
                        {rowAction(<X className="h-3 w-3" />, "Borrar la carpeta (sus sitios se conservan)", () => lib.removeFolder(f.id))}
                      </>
                    )}
                  </div>
                  {f.open && (
                    <div className="ml-3 space-y-px border-l border-neutral-900 pl-1">
                      {f.items.length === 0 && <div className="px-1.5 py-1 text-[10px] text-neutral-700">Vacía: arrastra sitios aquí</div>}
                      {f.items.map((s) => siteRow(s, f.id))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

        {(lib.loose.length > 0 || drag) &&
          section(
            "Guardadas",
            lib.loose.length,
            <div className="space-y-px">
              {lib.loose.map((s) => siteRow(s, "loose"))}
            </div>,
            "loose",
            "loose"
          )}
      </div>
      <DownloadsTray />
      {menu && (
        <AnchoredPopover anchor={menu.anchor} label="Menú del sitio" width={228} onClose={() => setMenu(null)}>
          <div className="-m-1.5 space-y-0.5" role="menu">
            {menu.site && menu.zone && siteMenu(menu.site, menu.zone)}
            {menu.folderId && folderMenu(menu.folderId)}
          </div>
        </AnchoredPopover>
      )}
    </aside>
  );
};
