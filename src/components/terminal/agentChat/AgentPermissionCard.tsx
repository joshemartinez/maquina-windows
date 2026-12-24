/**
 * Interactive approval and AskUserQuestion cards shown inline above the composer
 * whenever Claude Code, Codex, Antigravity, or OpenCode pauses for user confirmation.
 */
import React, { useState } from "react";
import { Check, HelpCircle, ShieldAlert, Terminal, X } from "lucide-react";
import type { AgentPermissionRequest } from "../../../lib/agentChatBridge";
import { t } from "../../../lib/i18n";

export const AgentPermissionCard: React.FC<{
  request: AgentPermissionRequest;
  onRespond: (requestId: string, optionId: string, answers?: Record<string, string>) => void;
}> = ({ request, onRespond }) => {
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [customInputs, setCustomInputs] = useState<Record<string, string>>({});
  const [showRaw, setShowRaw] = useState(false);

  if (request.kind === "question" && request.questions.length > 0) {
    const submitAnswers = (e: React.FormEvent) => {
      e.preventDefault();
      const finalAnswers: Record<string, string> = {};
      request.questions.forEach((q, idx) => {
        const key = q.header || q.question || `q${idx}`;
        const picked = answers[key]?.trim() || customInputs[key]?.trim() || q.options[0]?.label || "";
        finalAnswers[q.question] = picked;
        if (q.header) finalAnswers[q.header] = picked;
      });
      onRespond(request.requestId, "submit", finalAnswers);
    };

    return (
      <form className="ac-perm-card ac-perm-card--question" onSubmit={submitAnswers}>
        <div className="ac-perm-head">
          <HelpCircle size={15} />
          <span className="ac-perm-title">{request.title}</span>
        </div>
        <div className="ac-question-list">
          {request.questions.map((q, idx) => {
            const key = q.header || q.question || `q${idx}`;
            const selected = answers[key] ?? "";
            return (
              <div key={key} className="ac-question-block">
                <p className="ac-question-text">{q.question}</p>
                {q.options.length > 0 && (
                  <div className="ac-question-opts">
                    {q.options.map((opt, oi) => {
                      const isSel = selected === opt.label;
                      return (
                        <button
                          key={opt.label}
                          type="button"
                          className={`ac-question-opt${isSel ? " is-selected" : ""}`}
                          onClick={() => setAnswers((prev) => ({ ...prev, [key]: opt.label }))}
                        >
                          <span className="ac-question-num">{oi + 1}</span>
                          <span className="ac-question-opt-body">
                            <strong>{opt.label}</strong>
                            {opt.description && <small>{opt.description}</small>}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
                <input
                  type="text"
                  className="ac-question-input"
                  value={customInputs[key] ?? ""}
                  onChange={(e) => {
                    const val = e.target.value;
                    setCustomInputs((prev) => ({ ...prev, [key]: val }));
                    if (val.trim()) setAnswers((prev) => ({ ...prev, [key]: val }));
                  }}
                  placeholder={t("O escribe una respuesta personalizada…")}
                />
              </div>
            );
          })}
        </div>
        <div className="ac-perm-actions">
          <button type="submit" className="ac-perm-action is-allow">
            <Check size={13} />
            <span>{t("Enviar respuesta")}</span>
          </button>
          <button
            type="button"
            className="ac-perm-action is-reject"
            onClick={() => onRespond(request.requestId, "reject_once")}
          >
            <X size={13} />
            <span>{t("Cancelar")}</span>
          </button>
        </div>
      </form>
    );
  }

  return (
    <div className="ac-perm-card">
      <div className="ac-perm-head">
        <ShieldAlert size={15} />
        <div className="ac-perm-head-copy">
          <span className="ac-perm-title">{request.title}</span>
          {request.description && <span className="ac-perm-desc">{request.description}</span>}
        </div>
        {request.input != null && (
          <button type="button" className="ac-perm-raw-toggle" onClick={() => setShowRaw((v) => !v)}>
            {showRaw ? t("Ocultar detalles") : t("Detalles")}
          </button>
        )}
      </div>

      {request.command && (
        <div className="ac-perm-command">
          <Terminal size={12} />
          <code>{request.command}</code>
        </div>
      )}

      {showRaw && request.input != null && (
        <pre className="ac-perm-raw">{JSON.stringify(request.input, null, 2)}</pre>
      )}

      <div className="ac-perm-actions">
        {request.options.map((opt) => {
          const isReject = opt.kind.includes("reject") || opt.kind.includes("deny") || opt.kind === "cancel";
          const isPrimary = opt.kind === "allow_once" || opt.kind === "accept";
          return (
            <button
              key={opt.id}
              type="button"
              className={`ac-perm-action${isPrimary ? " is-allow" : isReject ? " is-reject" : ""}`}
              onClick={() => onRespond(request.requestId, opt.id)}
            >
              {isPrimary ? <Check size={13} /> : isReject ? <X size={13} /> : null}
              <span>{opt.label}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
};
