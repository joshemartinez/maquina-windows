import React, { useEffect, useRef, useState } from "react";
import { AlertCircle, ArrowRight, Check, CornerDownLeft, Loader2, Send, ShieldQuestion, Square, X } from "lucide-react";
import { CopyButton } from "../ui/CopyButton";
import { team, type TeamMessage, type TeamRequest } from "../../lib/team";
import { useTeamStore } from "../../store/useTeamStore";
import { useSettingsStore } from "../../store/useSettingsStore";
import { useViewStore } from "../../store/useViewStore";
import { toast } from "../../lib/toast";
import { PurchaseApprovalCard } from "../bots/PurchaseApprovalCard";
import { AttachmentList } from "../bots/Attachments";

const errText = (e: unknown) => String(e).replace(/^Error:\s*/, "");

/** A question or a permission request from an agent, answered right in the chat. */
export const RequestCard: React.FC<{ req: TeamRequest }> = ({ req }) => {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const reply = async (answer: { text?: string; allow?: boolean; always?: boolean }) => {
    setBusy(true);
    try {
      await team.answer(req.id, answer);
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setBusy(false);
    }
  };
  const input = req.input && typeof req.input === "object" ? JSON.stringify(req.input, null, 2) : "";
  // a bot changing its own MCP servers or skills: always asked, never "always"
  const setup = req.tool === "maquina_setup";
  const oneShot = setup || req.tool === "maquina_payment" || req.tool === "maquina_vault";

  if (req.kind === "approve" && (req.tool === "maquina_payment" || req.tool === "maquina_vault")) return <PurchaseApprovalCard key={req.id} req={req} />;

  return (
    <div className="rounded-lg border border-amber-400/50 bg-amber-400/5 px-2.5 py-2 text-[11px]">
      <div className="flex items-start gap-2">
        <ShieldQuestion className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300" />
        <p className="min-w-0 flex-1 select-text whitespace-pre-wrap break-words text-neutral-100">{req.question}</p>
      </div>
      {req.kind === "approve" ? (
        <>
          {input && input !== "{}" && (
            <pre className={`mt-1.5 ${setup ? "max-h-72" : "max-h-40"} select-text overflow-auto whitespace-pre-wrap break-words rounded-md bg-black/40 px-2 py-1.5 pl-2 font-mono text-[10.5px] text-neutral-300`}>
              {input}
            </pre>
          )}
          <div className="mt-2 flex flex-wrap items-center gap-2 pl-5">
            <button type="button" disabled={busy} onClick={() => void reply({ allow: true })} className="h-6 rounded-md bg-white px-2.5 text-[11px] font-medium text-black hover:bg-neutral-200 disabled:opacity-50 cursor-pointer">
              Permitir
            </button>
            {!oneShot && <button
              type="button"
              disabled={busy}
              onClick={() => void reply({ allow: true, always: true })}
              title={`Permite ${req.tool ?? "esta herramienta"} a este agente sin volver a preguntar, hasta que cierres Maquina`}
              className="h-6 rounded-md border border-neutral-600 px-2.5 text-[11px] text-neutral-100 hover:bg-neutral-800 disabled:opacity-50 cursor-pointer"
            >
              Permitir siempre
            </button>}
            <button type="button" disabled={busy} onClick={() => void reply({ allow: false })} className="h-6 rounded-md border border-neutral-700 px-2.5 text-[11px] text-neutral-300 hover:bg-neutral-800 disabled:opacity-50 cursor-pointer">
              Rechazar
            </button>
          </div>
        </>
      ) : (
        <div className="mt-2 space-y-1.5 pl-5">
          {req.options.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {req.options.map((o) => (
                <button key={o} type="button" disabled={busy} onClick={() => void reply({ text: o })} className="rounded-full border border-neutral-700 px-2.5 py-1 text-[11px] text-neutral-100 hover:bg-neutral-800 disabled:opacity-50 cursor-pointer">
                  {o}
                </button>
              ))}
            </div>
          )}
          <form
            className="flex items-center gap-1.5"
            onSubmit={(e) => {
              e.preventDefault();
              if (text.trim()) void reply({ text: text.trim() });
            }}
          >
            <input
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder={req.options.length ? "U otra respuesta…" : "Tu respuesta…"}
              className="h-7 min-w-0 flex-1 rounded-md border border-neutral-800 bg-neutral-950 px-2 text-[11px] text-white placeholder:text-neutral-600 focus:border-neutral-500 focus:outline-none"
            />
            <button type="submit" disabled={busy || !text.trim()} aria-label="Responder" className="flex h-7 w-7 items-center justify-center rounded-md bg-white text-black hover:bg-neutral-200 disabled:opacity-40 cursor-pointer">
              <CornerDownLeft className="h-3 w-3" />
            </button>
            <button type="button" disabled={busy} onClick={() => void reply({ text: "" })} title="Cerrar sin responder" aria-label="Cerrar sin responder" className="flex h-7 w-7 items-center justify-center rounded-md border border-neutral-700 text-neutral-400 hover:bg-neutral-800 cursor-pointer">
              <X className="h-3 w-3" />
            </button>
          </form>
        </div>
      )}
    </div>
  );
};

const Line: React.FC<{ m: TeamMessage; nameOf: (id: string) => string }> = ({ m, nameOf }) => {
  if (m.kind === "in" && m.from === "user") {
    return (
      <div className="ml-8 space-y-0.5">
        <div className="cursor-text select-text whitespace-pre-wrap break-words rounded-lg bg-neutral-800 px-3 py-2 text-xs text-white">{m.text}</div>
        <div className="flex justify-end">
          <CopyButton text={m.text} label="Copiar el mensaje" />
        </div>
      </div>
    );
  }
  if (m.kind === "in") {
    const label = m.replyTo ? `Respuesta de ${nameOf(m.from)}` : m.expectsReply ? `Encargo de ${nameOf(m.from)}` : `Aviso de ${nameOf(m.from)}`;
    return (
      <div className="mr-6 rounded-lg border border-neutral-800 bg-neutral-900/50 px-3 py-2">
        <p className="mb-1 text-[10.5px] font-medium uppercase tracking-wide text-neutral-500">{label}</p>
        <div className="max-h-60 cursor-text select-text overflow-y-auto whitespace-pre-wrap break-words text-xs leading-relaxed text-neutral-300">{m.text}</div>
      </div>
    );
  }
  if (m.kind === "sent") {
    return (
      <div className="mr-6 rounded-lg border border-[var(--tint)]/25 bg-[var(--tint)]/5 px-3 py-2">
        <p className="mb-1 flex items-center gap-1 text-[10.5px] font-medium uppercase tracking-wide text-[var(--tint)]/80">
          <ArrowRight className="h-3 w-3" /> {`Delegado a ${nameOf(m.to)}`}
          {m.expectsReply && <span className="normal-case tracking-normal text-neutral-500">· espera respuesta</span>}
        </p>
        <div className="max-h-40 cursor-text select-text overflow-y-auto whitespace-pre-wrap break-words text-xs leading-relaxed text-neutral-300">{m.text}</div>
      </div>
    );
  }
  if (m.kind === "error") {
    if (m.from === "maquina" && m.text.startsWith("—")) {
      return <p className="py-1 text-center text-[10.5px] text-neutral-600">{m.text}</p>;
    }
    return (
      <div className="space-y-0.5">
        <p className="flex cursor-text select-text items-start gap-2 whitespace-pre-wrap break-words rounded-lg border border-red-500/30 bg-red-500/5 px-3 py-2 text-xs text-red-300">
          <AlertCircle className="mt-0.5 h-3 w-3 shrink-0" />
          {m.text}
        </p>
        <CopyButton text={m.text} label="Copiar el error" />
      </div>
    );
  }
  return (
    <div className="mr-6 space-y-0.5">
      {m.to !== "user" && <p className="px-1 text-[10.5px] text-neutral-500">{`Respuesta para ${nameOf(m.to)}`}</p>}
      <div className="cursor-text select-text whitespace-pre-wrap break-words px-1 text-xs leading-relaxed text-neutral-200">{m.text}</div>
      <AttachmentList items={m.attachments} />
      <CopyButton text={m.text} label="Copiar la respuesta" />
    </div>
  );
};

interface Props {
  agentId: string;
  /** Shown when the conversation is empty */
  intro?: React.ReactNode;
  autoFocus?: boolean;
  composerAddon?: React.ReactNode;
  sendMessage?: (text: string) => Promise<unknown>;
  renderAfterMessage?: (message: TeamMessage) => React.ReactNode;
}

/** One agent's conversation: its log, what it is doing now, open questions, and the box to write to it. */
export const TeamChat: React.FC<Props> = ({ agentId, intro, autoFocus, composerAddon, sendMessage, renderAfterMessage }) => {
  const typingSound = useSettingsStore((s) => s.chatTypingSound && s.keyboardSound === "maquina");
  const inBots = useViewStore((s) => s.view === "bots");
  const agent = useTeamStore((s) => s.agents.find((a) => a.id === agentId));
  const agents = useTeamStore((s) => s.agents);
  const messages = useTeamStore((s) => s.messages[agentId]);
  const progress = useTeamStore((s) => s.progress[agentId]);
  const requests = useTeamStore((s) => s.requests);
  const load = useTeamStore((s) => s.load);
  const send = useTeamStore((s) => s.send);
  const init = useTeamStore((s) => s.init);
  const [draft, setDraft] = useState("");
  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const mine = requests.filter((r) => r.agentId === agentId);
  const working = agent?.status === "working" || agent?.status === "waiting";

  useEffect(() => {
    void init();
  }, [init]);

  useEffect(() => {
    if (!messages) void load(agentId);
  }, [agentId, messages, load]);

  useEffect(() => {
    if (autoFocus) inputRef.current?.focus();
  }, [autoFocus, agentId]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [messages, progress, mine.length]);

  const nameOf = (id: string) => (id === "user" ? "ti" : agents.find((a) => a.id === id)?.name ?? id);

  const submit = async () => {
    const text = draft.trim();
    if (!text) return;
    setDraft("");
    try {
      await (sendMessage ? sendMessage(text) : send(agentId, text));
    } catch (e) {
      setDraft(text);
      toast(errText(e), "error");
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-3 py-3">
        {!messages && (
          <p className="flex items-center gap-2 text-[11px] text-neutral-500">
            <Loader2 className="h-3 w-3 animate-spin" /> Cargando la conversación…
          </p>
        )}
        {messages && messages.length === 0 && intro}
        {messages?.map((m) => (
          <React.Fragment key={m.id}>
            <Line m={m} nameOf={nameOf} />
            {renderAfterMessage?.(m)}
          </React.Fragment>
        ))}
        {mine.map((r) => (
          <RequestCard key={r.id} req={r} />
        ))}
        {working && mine.length === 0 && (
          <div className="space-y-0.5 px-1 text-[11px] text-neutral-500">
            <p className="flex items-center gap-2">
              <Loader2 className="h-3 w-3 animate-spin" /> {agent?.queued ? `Trabajando… (${agent.queued} en cola)` : "Trabajando…"}
            </p>
            {(progress ?? []).slice(-3).map((p, i) => (
              <p key={i} className="truncate pl-5 font-mono text-[10.5px] text-neutral-600" title={p}>
                {p}
              </p>
            ))}
          </div>
        )}
        <div ref={endRef} />
      </div>
      <div className="border-t border-neutral-800 p-2.5">
        {composerAddon}
        <div className="flex items-end gap-2">
          <textarea
            ref={inputRef}
            data-cuelume-type={typingSound && inBots ? "" : undefined}
            value={draft}
            rows={Math.min(5, Math.max(1, draft.split("\n").length))}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void submit();
              }
            }}
            placeholder={agent ? `Escribe a ${agent.name}…` : "Escribe…"}
            className="min-w-0 flex-1 resize-none rounded-lg border border-neutral-800 bg-neutral-900 px-3 py-2 text-xs text-white placeholder:text-neutral-600 focus:border-neutral-500 focus:outline-none"
          />
          {working && (
            <button
              type="button"
              onClick={() => void team.stop(agentId).catch((e) => toast(errText(e), "error"))}
              title="Detener: corta el turno actual y vacía su cola"
              aria-label="Detener"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-neutral-700 text-neutral-200 hover:bg-neutral-800 cursor-pointer"
            >
              <Square className="h-3 w-3 fill-current" />
            </button>
          )}
          <button
            type="button"
            onClick={() => void submit()}
            disabled={!draft.trim()}
            title={working ? "Enviar (se pone en cola)" : "Enviar (Enter)"}
            aria-label="Enviar"
            data-app-sound="none"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white text-black hover:bg-neutral-200 disabled:opacity-40 cursor-pointer"
          >
            <Send className="h-3.5 w-3.5" />
          </button>
        </div>
        {agent && (
          <p className="mt-1.5 flex items-center gap-1.5 text-[10.5px] text-neutral-600">
            <Check className={`h-3 w-3 ${agent.sessionId ? "text-emerald-500/70" : "opacity-0"}`} />
            {agent.sessionId ? "Recuerda esta conversación entre turnos" : "Conversación nueva"}
            <span className="ml-auto">{agent.permission === "full" ? "Sin pedir permiso" : agent.permission === "edits" ? "Edita sin preguntar" : "Pide permiso"}</span>
          </p>
        )}
      </div>
    </div>
  );
};
