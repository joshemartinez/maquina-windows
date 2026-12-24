import { useState } from "react";
import { ChevronRight } from "lucide-react";

/** JSON as a tree that folds, with values coloured by type. */
export function JsonTree({ value, name, depth = 0 }: { value: unknown; name?: string; depth?: number }) {
  const [open, setOpen] = useState(depth < 2);
  const isArray = Array.isArray(value);
  const isObject = value !== null && typeof value === "object";
  const label = name !== undefined ? <span className="tx-json-key">{name}</span> : null;
  if (!isObject) {
    const kind = value === null ? "null" : typeof value;
    return <div className="tx-json-row" style={{ paddingLeft: depth * 14 + 16 }}>
      {label}{label && <span className="tx-json-colon">: </span>}
      <span className={`tx-json-${kind}`}>{kind === "string" ? JSON.stringify(value) : String(value)}</span>
    </div>;
  }
  const entries = isArray ? (value as unknown[]).map((v, i) => [String(i), v] as const) : Object.entries(value as Record<string, unknown>);
  return <div>
    <button type="button" className="tx-json-row is-branch" style={{ paddingLeft: depth * 14 }} onClick={() => setOpen(!open)} aria-expanded={open}>
      <ChevronRight size={12} className={open ? "is-open" : ""} />
      {label}{label && <span className="tx-json-colon">: </span>}
      <span className="tx-json-brace">{isArray ? `[${open ? "" : `… ${entries.length}`}` : `{${open ? "" : `… ${entries.length}`}`}</span>
      {!open && <span className="tx-json-brace">{isArray ? "]" : "}"}</span>}
    </button>
    {open && entries.slice(0, 500).map(([key, child]) => <JsonTree key={key} name={key} value={child} depth={depth + 1} />)}
    {open && entries.length > 500 && <div className="tx-json-row" style={{ paddingLeft: (depth + 1) * 14 + 16 }}>… {entries.length - 500}</div>}
    {open && <div className="tx-json-row tx-json-brace" style={{ paddingLeft: depth * 14 + 16 }}>{isArray ? "]" : "}"}</div>}
  </div>;
}
