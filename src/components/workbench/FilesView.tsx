import { useEffect, useRef, useState } from "react";
import { t } from "../../lib/i18n";
import { useWorkbenchStore } from "../../store/useWorkbenchStore";
import { useWorkbench } from "./WorkbenchContext";
import { FileTree } from "./FileTree";
import { EditorPane } from "./EditorPane";
import { AgentActivityBar } from "./AgentActivityBar";

const SPLIT_KEY = "maquina_workbench_split";
const SPLIT_X_KEY = "maquina_workbench_split_x";
/** From this width the tree and the editor sit side by side */
const SIDE_BY_SIDE = 720;

/** The Files tab: what agents are touching, the folder tree and, below it, the open files. */
export function FilesView({ active }: { active: boolean }) {
  const { id, root } = useWorkbench();
  const bench = useWorkbenchStore((s) => s.benches[id]);
  const hasDocs = !!bench?.docs.length;
  const maximized = !!bench?.maximized;
  const [split, setSplit] = useState(() => {
    try { return Math.min(0.8, Math.max(0.15, Number(localStorage.getItem(SPLIT_KEY)) || 0.38)); } catch { return 0.38; }
  });
  const [splitX, setSplitX] = useState(() => {
    try { return Math.min(0.6, Math.max(0.15, Number(localStorage.getItem(SPLIT_X_KEY)) || 0.3)); } catch { return 0.3; }
  });
  const [row, setRow] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  useEffect(() => { try { localStorage.setItem(SPLIT_KEY, String(split)); localStorage.setItem(SPLIT_X_KEY, String(splitX)); } catch { /* ignore */ } }, [split, splitX]);
  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const measure = () => {
      setRow(box.clientWidth >= SIDE_BY_SIDE);
      const bar = box.querySelector<HTMLElement>(".wb-activity");
      box.style.setProperty("--wb-activity-h", `${bar?.offsetHeight ?? 0}px`);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    const bar = box.querySelector(".wb-activity");
    if (bar) observer.observe(bar);
    measure();
    return () => observer.disconnect();
  });

  const startDrag = (event: React.PointerEvent) => {
    event.preventDefault();
    const box = boxRef.current?.getBoundingClientRect();
    if (!box) return;
    const target = event.currentTarget as HTMLElement;
    target.setPointerCapture(event.pointerId);
    const move = (e: PointerEvent) => row
      ? setSplitX(Math.min(0.6, Math.max(0.12, (e.clientX - box.left) / box.width)))
      : setSplit(Math.min(0.8, Math.max(0.12, (e.clientY - box.top) / box.height)));
    const up = () => { target.removeEventListener("pointermove", move); target.removeEventListener("pointerup", up); };
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", up);
  };

  const treeStyle = !hasDocs ? (row ? { flex: "1 1 auto" } : undefined) : row ? { flexBasis: `${splitX * 100}%` } : { flexBasis: `${split * 100}%` };
  return <div className={`wb-files${row ? " is-row" : ""}`} ref={boxRef}>
    <AgentActivityBar />
    {!maximized && <div className="wb-files-tree" style={treeStyle}>
      <FileTree key={root} active={active} />
    </div>}
    {hasDocs && !maximized && <div className="wb-split" role="separator" aria-orientation={row ? "vertical" : "horizontal"} aria-label={t("Cambiar el tamaño del árbol")} onPointerDown={startDrag}
      onKeyDown={(e) => {
        const less = row ? "ArrowLeft" : "ArrowUp", more = row ? "ArrowRight" : "ArrowDown";
        const set = row ? setSplitX : setSplit;
        if (e.key === less) set((v) => Math.max(0.12, v - 0.05));
        if (e.key === more) set((v) => Math.min(row ? 0.6 : 0.8, v + 0.05));
      }} tabIndex={0} />}
    {hasDocs && <div className="wb-files-editor"><EditorPane /></div>}
  </div>;
}
