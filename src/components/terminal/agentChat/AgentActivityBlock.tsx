/**
 * Collapsible activity strip for thinking + tool calls inside a turn, ending in one
 * "Searched the web 1 time, ran 4 commands, and edited 2 files · 1 failed" summary line.
 */
import React, { useState } from "react";
import {
  AlertCircle,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  FileEdit,
  FileText,
  Globe,
  Loader2,
  MessageSquare,
  Plug,
  Search,
  Terminal,
  Wrench,
} from "lucide-react";
import type { PermissionReceipt, TurnItem } from "../../../store/useAgentChatStore";
import { summarizeTurnActivity } from "../../../lib/agentChatCatalog";
import { DiffView } from "../../workbench/DiffView";
import { t } from "../../../lib/i18n";

function ToolIcon({ kind }: { kind: string }) {
  switch (kind) {
    case "command":
      return <Terminal size={12} />;
    case "edit":
      return <FileEdit size={12} />;
    case "read":
      return <FileText size={12} />;
    case "search":
      return <Search size={12} />;
    case "web":
      return <Globe size={12} />;
    case "mcp":
      return <Plug size={12} />;
    default:
      return <Wrench size={12} />;
  }
}

export const AgentActivityBlock: React.FC<{
  items: TurnItem[];
  receipts?: PermissionReceipt[];
  isTurnRunning: boolean;
}> = ({ items, receipts = [], isTurnRunning }) => {
  const [expanded, setExpanded] = useState(false);
  const [openTools, setOpenTools] = useState<Record<string, boolean>>({});

  if (items.length === 0 && receipts.length === 0) return null;

  const { summary, failedCount, runningCount } = summarizeTurnActivity(
    items.map((it) =>
      it.kind === "tool"
        ? { kind: "tool", toolKind: it.toolKind, status: it.status }
        : { kind: it.kind },
    ),
  );

  const live = isTurnRunning && runningCount > 0;
  const activeTool = live
    ? [...items].reverse().find((it) => it.kind === "tool" && it.status === "running")
    : undefined;

  return (
    <div className="ac-activity">
      {receipts.map((r) => (
        <div key={r.requestId} className="ac-receipt-line">
          <MessageSquare size={12} />
          <span className="ac-receipt-label">{t("Confirmado")}:</span>
          <span className="ac-receipt-title">{r.title}</span>
        </div>
      ))}

      {items.length > 0 && (
        <div className={`ac-activity-group${expanded ? " is-open" : ""}`}>
          <button
            type="button"
            className="ac-activity-summary"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            <span className="ac-activity-icon" aria-hidden="true">
              {live ? <span className="ac-spin"><Loader2 size={13} /></span> : <Wrench size={13} />}
            </span>
            <span className="ac-activity-text">
              {live && activeTool && activeTool.kind === "tool" ? activeTool.title : summary}
            </span>
            {failedCount > 0 && (
              <span className="ac-activity-failed">
                · {failedCount} {failedCount === 1 ? t("fallido") : t("fallidos")}
              </span>
            )}
            <span className="ac-activity-chev" aria-hidden="true">
              {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            </span>
          </button>

          {expanded && (
            <div className="ac-activity-details">
              {items.map((item) => {
                if (item.kind === "thinking") {
                  return (
                    <div key={item.id} className="ac-thinking-box">
                      <div className="ac-thinking-head">
                        <Brain size={12} />
                        <span>{t("Razonamiento")}</span>
                      </div>
                      <pre className="ac-thinking-body">{item.text.trim()}</pre>
                    </div>
                  );
                }
                if (item.kind !== "tool") return null;
                const toolOpen = Boolean(openTools[item.callId]);
                const hasBody = Boolean(item.output || item.diff || item.input);
                return (
                  <div key={item.callId} className={`ac-tool-row is-${item.status}`}>
                    <button
                      type="button"
                      className="ac-tool-head"
                      disabled={!hasBody}
                      onClick={() =>
                        setOpenTools((prev) => ({ ...prev, [item.callId]: !prev[item.callId] }))
                      }
                    >
                      <span className="ac-tool-status">
                        {item.status === "running" ? (
                          <span className="ac-spin"><Loader2 size={11} /></span>
                        ) : item.status === "failed" ? (
                          <AlertCircle size={11} />
                        ) : (
                          <Check size={11} />
                        )}
                      </span>
                      <span className="ac-tool-kind-icon">
                        <ToolIcon kind={item.toolKind} />
                      </span>
                      <span className="ac-tool-title">{item.title}</span>
                      {hasBody && (
                        <span className="ac-tool-chev">
                          {toolOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                        </span>
                      )}
                    </button>
                    {toolOpen && hasBody && (
                      <div className="ac-tool-body">
                        {item.diff && <DiffView diff={item.diff} />}
                        {item.output && <pre className="ac-tool-output">{item.output}</pre>}
                        {!item.output && !item.diff && item.input != null && (
                          <pre className="ac-tool-output">{JSON.stringify(item.input, null, 2)}</pre>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
