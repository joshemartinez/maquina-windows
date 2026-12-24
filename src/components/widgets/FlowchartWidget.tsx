import React, { useEffect, useRef, useState } from "react";
import {
  ArrowLeftRight,
  Copy,
  LayoutGrid,
  Link2,
  Maximize2,
  Plus,
  Sparkles,
  Trash2,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  FlowchartBox,
  FlowchartEdge,
  WorkspaceNode,
} from "../../types/workspace";
import { useWorkspaceStore } from "../../store/useWorkspaceStore";
import { toast } from "../../lib/toast";
import { Divider, MiniSelect, Segmented, Toolbar, ToolButton } from "../ui/kit";

// mermaid is heavy (~1 MB): load it the first time a diagram is actually rendered, not at app start
let mermaidPromise: Promise<typeof import("mermaid").default> | null = null;
function loadMermaid() {
  if (!mermaidPromise) {
    mermaidPromise = import("mermaid").then(({ default: mermaid }) => {
      mermaid.initialize({
        startOnLoad: false,
        theme: "dark",
        // "strict" encodes HTML in labels and disables click callbacks: diagram source is untrusted input
        securityLevel: "strict",
        fontFamily: "Inter, sans-serif",
      });
      return mermaid;
    });
  }
  return mermaidPromise;
}

interface Props {
  node: WorkspaceNode;
}

const KIND_STYLES: Record<
  FlowchartBox["kind"],
  { badge: string; color: string; shapeHint: string }
> = {
  start: { badge: "Inicio", color: "#34d399", shapeHint: "rounded-full" },
  process: { badge: "Proceso", color: "#e5e5e5", shapeHint: "rounded-md" },
  decision: { badge: "Decisión", color: "#f59e0b", shapeHint: "rounded-md border-dashed" },
  database: { badge: "Datos", color: "#38bdf8", shapeHint: "rounded-lg" },
  agent: { badge: "Agente", color: "#a78bfa", shapeHint: "rounded-md" },
  api: { badge: "API", color: "#f472b6", shapeHint: "rounded-md" },
};

const ALL_KINDS: FlowchartBox["kind"][] = [
  "start",
  "process",
  "decision",
  "database",
  "agent",
  "api",
];

const MERMAID_TEMPLATES: Record<string, { label: string; code: string }> = {
  arquitectura: {
    label: "Arquitectura",
    code: `flowchart LR
  U["Cliente Web / Tauri"] --> GW["API Gateway"]
  GW --> AUTH["Servicio Auth"]
  GW --> AG["Orquestador IA"]
  AG --> DB[("PostgreSQL")]
  AG --> Q[["Cola de eventos"]]`,
  },
  secuencia: {
    label: "Secuencia",
    code: `sequenceDiagram
  actor U as Usuario
  participant A as Agente IA
  participant T as Terminal PTY
  U->>A: Pide implementar feature
  A->>T: Ejecuta tests e inspecciona
  T-->>A: Salida de consola
  A-->>U: Resumen y cambios listos`,
  },
  estados: {
    label: "Estados",
    code: `stateDiagram-v2
  [*] --> Inactivo
  Inactivo --> Planificando: Nueva tarea
  Planificando --> Ejecutando: Plan aprobado
  Ejecutando --> Revisando: Tests pasan
  Revisando --> [*]: Merge completado
  Ejecutando --> Planificando: Error detectado`,
  },
  git: {
    label: "Flujo Git",
    code: `flowchart LR
  M1["main · init"] --> M2["main · v1.0"]
  M2 --> B1["feat/agentes · worktree 1"]
  M2 --> B2["feat/ui · worktree 2"]
  B1 --> M3["main · merge agentes"]
  B2 --> M3`,
  },
};

/** Name of a new box, with the right gender and number: "Nueva decisión", not "Nuevo Decisión" */
const NEW_BOX_LABEL: Record<FlowchartBox["kind"], string> = {
  start: "Nuevo inicio",
  process: "Nuevo proceso",
  decision: "Nueva decisión",
  database: "Nuevos datos",
  agent: "Nuevo agente",
  api: "Nueva API",
};

const BOX_W = 152;
const BOX_H = 52;

/** Compute clean border attachment points between two boxes */
function computeEdgePoints(from: FlowchartBox, to: FlowchartBox) {
  const cx1 = from.x + BOX_W / 2;
  const cy1 = from.y + BOX_H / 2;
  const cx2 = to.x + BOX_W / 2;
  const cy2 = to.y + BOX_H / 2;
  const dx = cx2 - cx1;
  const dy = cy2 - cy1;

  let x1 = cx1;
  let y1 = cy1;
  let x2 = cx2;
  let y2 = cy2;
  let c1x = cx1;
  let c1y = cy1;
  let c2x = cx2;
  let c2y = cy2;

  if (Math.abs(dx) >= Math.abs(dy) * 0.9) {
    const sign = dx >= 0 ? 1 : -1;
    x1 = cx1 + sign * (BOX_W / 2);
    y1 = cy1;
    x2 = cx2 - sign * (BOX_W / 2 + 4);
    y2 = cy2;
    const bend = Math.max(36, Math.abs(x2 - x1) * 0.45);
    c1x = x1 + sign * bend;
    c1y = y1;
    c2x = x2 - sign * bend;
    c2y = y2;
  } else {
    const sign = dy >= 0 ? 1 : -1;
    x1 = cx1;
    y1 = cy1 + sign * (BOX_H / 2);
    x2 = cx2;
    y2 = cy2 - sign * (BOX_H / 2 + 4);
    const bend = Math.max(32, Math.abs(y2 - y1) * 0.45);
    c1x = x1;
    c1y = y1 + sign * bend;
    c2x = x2;
    c2y = y2 - sign * bend;
  }

  const mx = (x1 + x2) / 2;
  const my = (y1 + y2) / 2;
  return { x1, y1, x2, y2, c1x, c1y, c2x, c2y, mx, my };
}

export const FlowchartWidget: React.FC<Props> = ({ node }) => {
  const [mode, setMode] = useState<"visual" | "mermaid">(
    node.config.diagramMode || "visual"
  );
  const [boxes, setBoxes] = useState<FlowchartBox[]>(
    node.config.flowBoxes || []
  );
  const [edges, setEdges] = useState<FlowchartEdge[]>(
    node.config.flowEdges || []
  );
  const [selectedBoxId, setSelectedBoxId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [connectingFromId, setConnectingFromId] = useState<string | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const dragOffset = useRef<{ dx: number; dy: number }>({ dx: 0, dy: 0 });
  const boardRef = useRef<HTMLDivElement>(null);

  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const panningRef = useRef<{ active: boolean; startX: number; startY: number; origX: number; origY: number }>({
    active: false,
    startX: 0,
    startY: 0,
    origX: 0,
    origY: 0,
  });

  const [mermaidCode, setMermaidCode] = useState(
    node.config.mermaidCode ||
      `flowchart LR\n  A["Cliente"] --> B["API Gateway"]\n  B --> C["Agente IA"]\n  B --> D[("Postgres")]`
  );
  const [svgHtml, setSvgHtml] = useState<string>("");
  const [mermaidError, setMermaidError] = useState<string | null>(null);

  const updateNodeConfig = useWorkspaceStore((s) => s.updateNodeConfig);

  const syncVisual = (
    nextBoxes: FlowchartBox[],
    nextEdges: FlowchartEdge[]
  ) => {
    setBoxes(nextBoxes);
    setEdges(nextEdges);
    updateNodeConfig(node.id, {
      flowBoxes: nextBoxes,
      flowEdges: nextEdges,
    });
  };

  useEffect(() => {
    if (mode !== "mermaid") return;
    let cancelled = false;
    const renderDiagram = async () => {
      const renderId = `mmd-${node.id.replace(/[^a-zA-Z0-9]/g, "")}-${Date.now()}`;
      try {
        setMermaidError(null);
        const mermaid = await loadMermaid();
        const { svg } = await mermaid.render(renderId, mermaidCode);
        if (!cancelled) setSvgHtml(svg);
      } catch (err) {
        // mermaid leaves its error placeholder attached to <body> when a render fails
        document.getElementById(`d${renderId}`)?.remove();
        if (!cancelled) setMermaidError(String(err));
      }
    };
    renderDiagram();
    return () => {
      cancelled = true;
    };
  }, [mermaidCode, mode, node.id]);

  const handleAddBox = (kind: FlowchartBox["kind"]) => {
    const id = `b-${Date.now().toString(36)}`;
    const style = KIND_STYLES[kind];
    // first free cell of a grid inside what is visible, so a new box never lands on another one
    const originX = Math.round((36 - pan.x) / zoom);
    const originY = Math.round((48 - pan.y) / zoom);
    const taken = (x: number, y: number) =>
      boxes.some((b) => x < b.x + BOX_W + 16 && b.x < x + BOX_W + 16 && y < b.y + BOX_H + 16 && b.y < y + BOX_H + 16);
    let spot = { x: originX, y: originY };
    search: for (let row = 0; row < 40; row++) {
      for (let col = 0; col < 4; col++) {
        const x = originX + col * (BOX_W + 40);
        const y = originY + row * (BOX_H + 30);
        if (!taken(x, y)) {
          spot = { x, y };
          break search;
        }
      }
    }
    const next: FlowchartBox = {
      id,
      label: NEW_BOX_LABEL[kind],
      kind,
      x: spot.x,
      y: spot.y,
      color: style.color,
    };
    syncVisual([...boxes, next], edges);
    setSelectedBoxId(id);
    setSelectedEdgeId(null);
  };

  const handleDuplicateBox = (box: FlowchartBox) => {
    const id = `b-${Date.now().toString(36)}`;
    const copy: FlowchartBox = {
      ...box,
      id,
      label: `${box.label} (copia)`,
      x: box.x + 28,
      y: box.y + 28,
    };
    syncVisual([...boxes, copy], edges);
    setSelectedBoxId(id);
    setSelectedEdgeId(null);
  };

  const handleAutoLayout = () => {
    if (boxes.length === 0) return;
    const indeg = new Map<string, number>();
    const adj = new Map<string, string[]>();
    boxes.forEach((b) => {
      indeg.set(b.id, 0);
      adj.set(b.id, []);
    });
    edges.forEach((e) => {
      if (adj.has(e.from) && indeg.has(e.to)) {
        adj.get(e.from)!.push(e.to);
        indeg.set(e.to, (indeg.get(e.to) || 0) + 1);
      }
    });

    const level = new Map<string, number>();
    const queue: string[] = [];
    boxes.forEach((b) => {
      if ((indeg.get(b.id) || 0) === 0) {
        level.set(b.id, 0);
        queue.push(b.id);
      }
    });

    while (queue.length > 0) {
      const u = queue.shift()!;
      const l = level.get(u) || 0;
      for (const v of adj.get(u) || []) {
        level.set(v, Math.max(level.get(v) || 0, l + 1));
        indeg.set(v, (indeg.get(v) || 1) - 1);
        if (indeg.get(v) === 0) queue.push(v);
      }
    }

    // Any nodes in cycles get assigned a level
    boxes.forEach((b) => {
      if (!level.has(b.id)) level.set(b.id, 0);
    });

    const columns = new Map<number, FlowchartBox[]>();
    boxes.forEach((b) => {
      const lv = level.get(b.id) || 0;
      if (!columns.has(lv)) columns.set(lv, []);
      columns.get(lv)!.push(b);
    });

    const updated = boxes.map((b) => {
      const lv = level.get(b.id) || 0;
      const col = columns.get(lv) || [b];
      const idx = col.indexOf(b);
      return {
        ...b,
        x: 32 + lv * 196,
        y: 36 + idx * 82,
      };
    });

    setPan({ x: 0, y: 0 });
    setZoom(1);
    syncVisual(updated, edges);
  };

  const handleBoxMouseDown = (e: React.MouseEvent, box: FlowchartBox) => {
    e.stopPropagation();
    if (connectingFromId) {
      if (connectingFromId !== box.id) {
        const existing = edges.find(
          (ed) => ed.from === connectingFromId && ed.to === box.id
        );
        if (!existing) {
          const newEdge: FlowchartEdge = {
            id: `e-${Date.now()}`,
            from: connectingFromId,
            to: box.id,
            label: "",
          };
          syncVisual(boxes, [...edges, newEdge]);
          setSelectedEdgeId(newEdge.id);
          setSelectedBoxId(null);
        } else {
          setSelectedEdgeId(existing.id);
          setSelectedBoxId(null);
        }
      }
      setConnectingFromId(null);
      return;
    }

    setSelectedBoxId(box.id);
    setSelectedEdgeId(null);
    setDraggingId(box.id);
    if (boardRef.current) {
      const rect = boardRef.current.getBoundingClientRect();
      const boardX = (e.clientX - rect.left - pan.x) / zoom;
      const boardY = (e.clientY - rect.top - pan.y) / zoom;
      dragOffset.current = {
        dx: boardX - box.x,
        dy: boardY - box.y,
      };
    }
  };

  const handleBoardMouseDown = (e: React.MouseEvent) => {
    e.stopPropagation();
    setSelectedBoxId(null);
    setSelectedEdgeId(null);
    setConnectingFromId(null);
    panningRef.current = {
      active: true,
      startX: e.clientX,
      startY: e.clientY,
      origX: pan.x,
      origY: pan.y,
    };
  };

  const handleBoardMouseMove = (e: React.MouseEvent) => {
    if (draggingId && boardRef.current) {
      const rect = boardRef.current.getBoundingClientRect();
      const boardX = (e.clientX - rect.left - pan.x) / zoom;
      const boardY = (e.clientY - rect.top - pan.y) / zoom;
      const nx = Math.max(8, Math.round(boardX - dragOffset.current.dx));
      const ny = Math.max(8, Math.round(boardY - dragOffset.current.dy));
      setBoxes((prev) =>
        prev.map((b) => (b.id === draggingId ? { ...b, x: nx, y: ny } : b))
      );
      return;
    }
    if (panningRef.current.active) {
      setPan({
        x: panningRef.current.origX + (e.clientX - panningRef.current.startX),
        y: panningRef.current.origY + (e.clientY - panningRef.current.startY),
      });
    }
  };

  const handleBoardMouseUp = () => {
    if (draggingId) {
      setDraggingId(null);
      updateNodeConfig(node.id, { flowBoxes: boxes });
    }
    panningRef.current.active = false;
  };

  const buildMermaidFromVisual = () => {
    const lines = ["flowchart LR"];
    boxes.forEach((b) => {
      const safeLabel = b.label.replace(/"/g, "'");
      if (b.kind === "database") lines.push(`  ${b.id}[("${safeLabel}")]`);
      else if (b.kind === "decision") lines.push(`  ${b.id}{"${safeLabel}"}`);
      else if (b.kind === "start") lines.push(`  ${b.id}(["${safeLabel}"])`);
      else lines.push(`  ${b.id}["${safeLabel}"]`);
    });
    edges.forEach((ed) => {
      if (ed.label && ed.label.trim()) {
        lines.push(`  ${ed.from} -->|"${ed.label.replace(/"/g, "'")}"| ${ed.to}`);
      } else {
        lines.push(`  ${ed.from} --> ${ed.to}`);
      }
    });
    return lines.join("\n");
  };

  const convertVisualToMermaid = () => {
    const code = buildMermaidFromVisual();
    setMermaidCode(code);
    setMode("mermaid");
    updateNodeConfig(node.id, { diagramMode: "mermaid", mermaidCode: code });
  };

  const copyDiagram = async () => {
    try {
      const text = mode === "visual" ? buildMermaidFromVisual() : svgHtml || mermaidCode;
      await navigator.clipboard.writeText(text);
      toast(mode === "visual" ? "Código Mermaid copiado" : "SVG / Mermaid copiado", "info", 1500);
    } catch {
      // clipboard unavailable
    }
  };

  const selectedBox = boxes.find((b) => b.id === selectedBoxId);
  const selectedEdge = edges.find((ed) => ed.id === selectedEdgeId);

  return (
    <div className="flex flex-col h-full w-full bg-black text-white text-xs">
      <Toolbar>
        <Segmented
          value={mode}
          onChange={(next) => {
            setMode(next);
            updateNodeConfig(node.id, { diagramMode: next });
          }}
          options={[
            { value: "visual", label: "Visual" },
            { value: "mermaid", label: "Mermaid" },
          ]}
        />

        {mode === "visual" && (
          <div className="flex items-center gap-0.5 overflow-x-auto no-scrollbar min-w-0">
            {ALL_KINDS.map((k) => (
              <ToolButton
                key={k}
                onClick={() => handleAddBox(k)}
                icon={<Plus className="w-3 h-3" />}
                title={`Añadir nodo de tipo ${KIND_STYLES[k].badge}`}
              >
                {KIND_STYLES[k].badge}
              </ToolButton>
            ))}
            <Divider className="mx-1" />
            <ToolButton
              onClick={handleAutoLayout}
              icon={<LayoutGrid className="w-3 h-3" />}
              title="Ordenar nodos automáticamente por niveles"
            >
              Auto-ordenar
            </ToolButton>
            <ToolButton
              onClick={convertVisualToMermaid}
              icon={<Sparkles className="w-3 h-3" />}
              title="Convertir este diagrama a código Mermaid"
            >
              A Mermaid
            </ToolButton>
          </div>
        )}

        {mode === "mermaid" && (
          <div className="flex items-center gap-1 overflow-x-auto no-scrollbar min-w-0">
            <span className="text-[11px] text-neutral-500 shrink-0">Plantilla:</span>
            {Object.entries(MERMAID_TEMPLATES).map(([id, tpl]) => (
              <ToolButton
                key={id}
                onClick={() => {
                  setMermaidCode(tpl.code);
                  updateNodeConfig(node.id, { mermaidCode: tpl.code });
                }}
              >
                {tpl.label}
              </ToolButton>
            ))}
            <Divider className="mx-1" />
            <ToolButton
              onClick={() => void copyDiagram()}
              icon={<Copy className="w-3 h-3" />}
              title="Copiar SVG o código Mermaid"
            >
              Copiar
            </ToolButton>
          </div>
        )}
      </Toolbar>

      {mode === "visual" && (
        <div className="relative flex-1 flex flex-col min-h-0">
          {/* Selected Node Inspector */}
          {selectedBox && (
            <div
              className="absolute top-0 inset-x-0 z-20 flex items-center justify-between gap-2 px-2.5 h-9 bg-neutral-950 border-b border-neutral-800"
              onMouseDown={(e) => e.stopPropagation()}
            >
              <div className="flex items-center gap-1.5 flex-1 min-w-0">
                <input
                  type="text"
                  value={selectedBox.label}
                  aria-label="Nombre del nodo"
                  onChange={(e) => {
                    const updated = boxes.map((b) =>
                      b.id === selectedBox.id ? { ...b, label: e.target.value } : b
                    );
                    syncVisual(updated, edges);
                  }}
                  className="h-6 w-full max-w-[160px] bg-black border border-neutral-800 rounded px-2 text-xs text-white focus:outline-none focus:border-neutral-600"
                />
                <MiniSelect
                  value={selectedBox.kind}
                  aria-label="Tipo de nodo"
                  onChange={(e) => {
                    const nextKind = e.target.value as FlowchartBox["kind"];
                    const updated = boxes.map((b) =>
                      b.id === selectedBox.id
                        ? { ...b, kind: nextKind, color: KIND_STYLES[nextKind].color }
                        : b
                    );
                    syncVisual(updated, edges);
                  }}
                >
                  {ALL_KINDS.map((k) => (
                    <option key={k} value={k}>
                      {KIND_STYLES[k].badge}
                    </option>
                  ))}
                </MiniSelect>
              </div>

              <div className="flex items-center gap-0.5 shrink-0">
                <ToolButton
                  active={connectingFromId === selectedBox.id}
                  onClick={() =>
                    setConnectingFromId(connectingFromId === selectedBox.id ? null : selectedBox.id)
                  }
                  icon={<Link2 className="w-3 h-3" />}
                >
                  {connectingFromId === selectedBox.id ? "Elige destino" : "Conectar"}
                </ToolButton>
                <ToolButton
                  onClick={() => handleDuplicateBox(selectedBox)}
                  icon={<Copy className="w-3.5 h-3.5" />}
                  title="Duplicar nodo"
                />
                <ToolButton
                  onClick={() => {
                    syncVisual(
                      boxes.filter((b) => b.id !== selectedBox.id),
                      edges.filter((e) => e.from !== selectedBox.id && e.to !== selectedBox.id)
                    );
                    setSelectedBoxId(null);
                  }}
                  icon={<Trash2 className="w-3.5 h-3.5" />}
                  title="Eliminar nodo"
                />
              </div>
            </div>
          )}

          {/* Selected Edge Inspector */}
          {selectedEdge && !selectedBox && (
            <div
              className="absolute top-0 inset-x-0 z-20 flex items-center justify-between gap-2 px-2.5 h-9 bg-neutral-950 border-b border-neutral-800"
              onMouseDown={(e) => e.stopPropagation()}
            >
              <div className="flex items-center gap-2 flex-1 min-w-0">
                <span className="text-[11px] text-neutral-500 shrink-0">Conexión</span>
                <input
                  type="text"
                  value={selectedEdge.label || ""}
                  placeholder="Etiqueta (opcional)"
                  aria-label="Etiqueta de la conexión"
                  onChange={(e) => {
                    const updated = edges.map((ed) =>
                      ed.id === selectedEdge.id ? { ...ed, label: e.target.value } : ed
                    );
                    syncVisual(boxes, updated);
                  }}
                  className="h-6 w-full max-w-[200px] bg-black border border-neutral-800 rounded px-2 text-xs text-white focus:outline-none focus:border-neutral-600 placeholder:text-neutral-600"
                />
              </div>
              <div className="flex items-center gap-0.5 shrink-0">
                <ToolButton
                  onClick={() => {
                    const updated = edges.map((ed) =>
                      ed.id === selectedEdge.id ? { ...ed, from: ed.to, to: ed.from } : ed
                    );
                    syncVisual(boxes, updated);
                  }}
                  icon={<ArrowLeftRight className="w-3 h-3" />}
                  title="Invertir dirección de la flecha"
                >
                  Invertir
                </ToolButton>
                <ToolButton
                  onClick={() => {
                    syncVisual(
                      boxes,
                      edges.filter((ed) => ed.id !== selectedEdge.id)
                    );
                    setSelectedEdgeId(null);
                  }}
                  icon={<Trash2 className="w-3.5 h-3.5" />}
                  title="Eliminar conexión"
                />
              </div>
            </div>
          )}

          <div
            ref={boardRef}
            onMouseMove={handleBoardMouseMove}
            onMouseUp={handleBoardMouseUp}
            onMouseLeave={handleBoardMouseUp}
            onMouseDown={handleBoardMouseDown}
            onWheel={(e) => {
              if (e.ctrlKey || e.metaKey) {
                e.preventDefault();
                setZoom((z) => Math.min(2, Math.max(0.5, Number((z + (e.deltaY < 0 ? 0.1 : -0.1)).toFixed(2)))));
              }
            }}
            className="flex-1 relative overflow-hidden canvas-grid"
            style={{ backgroundSize: `${20 * zoom}px ${20 * zoom}px` }}
          >
            <div
              style={{
                transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
                transformOrigin: "0 0",
              }}
              className="absolute inset-0"
            >
              <svg className="absolute inset-0 w-[3000px] h-[2000px] overflow-visible pointer-events-none">
                <defs>
                  <marker id={`arrow-${node.id}`} markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
                    <path d="M0,0 L8,4 L0,8 Z" fill="#8a8a8a" />
                  </marker>
                  <marker id={`arrow-active-${node.id}`} markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
                    <path d="M0,0 L8,4 L0,8 Z" fill="#ffffff" />
                  </marker>
                </defs>
                {edges.map((ed) => {
                  const from = boxes.find((b) => b.id === ed.from);
                  const to = boxes.find((b) => b.id === ed.to);
                  if (!from || !to) return null;
                  const pts = computeEdgePoints(from, to);
                  const isSel = selectedEdgeId === ed.id;
                  const pathD = `M ${pts.x1} ${pts.y1} C ${pts.c1x} ${pts.c1y}, ${pts.c2x} ${pts.c2y}, ${pts.x2} ${pts.y2}`;
                  return (
                    <g
                      key={ed.id}
                      className="pointer-events-auto cursor-pointer"
                      onMouseDown={(e) => {
                        e.stopPropagation();
                        setSelectedEdgeId(ed.id);
                        setSelectedBoxId(null);
                      }}
                    >
                      {/* Invisible wider hit area for easy clicking */}
                      <path d={pathD} fill="none" stroke="transparent" strokeWidth="12" />
                      <path
                        d={pathD}
                        fill="none"
                        stroke={isSel ? "#ffffff" : "#8a8a8a"}
                        strokeWidth={isSel ? "2" : "1.4"}
                        markerEnd={`url(#${isSel ? `arrow-active-${node.id}` : `arrow-${node.id}`})`}
                      />
                      <circle
                        cx={pts.mx}
                        cy={pts.my}
                        r={isSel ? 4 : 3}
                        fill={isSel ? "#ffffff" : "#404040"}
                        stroke="#0a0a0a"
                        strokeWidth="1"
                      />
                      {ed.label && (
                        <text
                          x={pts.mx}
                          y={pts.my - 8}
                          textAnchor="middle"
                          fill={isSel ? "#ffffff" : "#d4d4d4"}
                          fontSize="10"
                          fontFamily="Inter, sans-serif"
                        >
                          {ed.label}
                        </text>
                      )}
                    </g>
                  );
                })}
              </svg>

              {boxes.map((box) => {
                const style = KIND_STYLES[box.kind] || KIND_STYLES.process;
                const isSelected = selectedBoxId === box.id;
                const isConnectSource = connectingFromId === box.id;
                return (
                  <div
                    key={box.id}
                    onMouseDown={(e) => handleBoxMouseDown(e, box)}
                    style={{ left: box.x, top: box.y, width: BOX_W }}
                    className={`absolute px-3 py-2 border cursor-grab active:cursor-grabbing select-none transition-colors ${style.shapeHint} ${
                      isSelected || isConnectSource
                        ? "bg-neutral-900 text-white border-neutral-400"
                        : "bg-neutral-950 text-white border-neutral-800 hover:border-neutral-600"
                    }`}
                  >
                    <div className="text-[10px] text-neutral-500">{style.badge}</div>
                    <div className="text-xs font-medium truncate mt-0.5">{box.label}</div>
                  </div>
                );
              })}
            </div>

            {/* Zoom & Pan Floating Controls */}
            <div
              className="absolute bottom-2 right-2 flex items-center gap-0.5 rounded-md border border-neutral-800 bg-neutral-950/90 p-0.5"
              onMouseDown={(e) => e.stopPropagation()}
            >
              <ToolButton
                onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.15).toFixed(2))))}
                icon={<ZoomOut className="w-3 h-3" />}
                title="Alejar"
              />
              <button
                type="button"
                onClick={() => {
                  setZoom(1);
                  setPan({ x: 0, y: 0 });
                }}
                className="px-1.5 font-mono text-[10px] text-neutral-400 hover:text-white cursor-pointer"
                title="Restablecer vista"
              >
                {Math.round(zoom * 100)}%
              </button>
              <ToolButton
                onClick={() => setZoom((z) => Math.min(2, Number((z + 0.15).toFixed(2))))}
                icon={<ZoomIn className="w-3 h-3" />}
                title="Acercar"
              />
              <ToolButton
                onClick={() => {
                  setZoom(1);
                  setPan({ x: 0, y: 0 });
                }}
                icon={<Maximize2 className="w-3 h-3" />}
                title="Centrar lienzo"
              />
            </div>
          </div>
        </div>
      )}

      {mode === "mermaid" && (
        <div className="flex-1 flex min-h-0 overflow-hidden" onMouseDown={(e) => e.stopPropagation()}>
          <textarea
            value={mermaidCode}
            onChange={(e) => {
              setMermaidCode(e.target.value);
              updateNodeConfig(node.id, { mermaidCode: e.target.value });
            }}
            spellCheck={false}
            aria-label="Código Mermaid"
            className="w-[44%] h-full p-3 bg-black border-r border-neutral-800 font-mono text-[11px] leading-relaxed text-neutral-100 resize-none focus:outline-none"
          />
          <div className="flex-1 h-full relative overflow-auto p-3 flex items-center justify-center bg-neutral-950">
            {mermaidError ? (
              <div className="text-red-300 font-mono text-[11px] p-2.5 bg-red-500/10 border border-red-500/20 rounded max-w-full whitespace-pre-wrap">
                {mermaidError}
              </div>
            ) : (
              <div
                style={{ transform: `scale(${zoom})`, transformOrigin: "center center" }}
                className="w-full h-full flex items-center justify-center [&>svg]:max-w-full [&>svg]:max-h-full transition-transform"
                dangerouslySetInnerHTML={{ __html: svgHtml }}
              />
            )}

            <div className="absolute bottom-2 right-2 flex items-center gap-0.5 rounded-md border border-neutral-800 bg-neutral-950/90 p-0.5">
              <ToolButton
                onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.15).toFixed(2))))}
                icon={<ZoomOut className="w-3 h-3" />}
                title="Alejar"
              />
              <button
                type="button"
                onClick={() => setZoom(1)}
                className="px-1.5 font-mono text-[10px] text-neutral-400 hover:text-white cursor-pointer"
              >
                {Math.round(zoom * 100)}%
              </button>
              <ToolButton
                onClick={() => setZoom((z) => Math.min(2, Number((z + 0.15).toFixed(2))))}
                icon={<ZoomIn className="w-3 h-3" />}
                title="Acercar"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
