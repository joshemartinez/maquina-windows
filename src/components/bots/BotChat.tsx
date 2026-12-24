import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChatTimeline } from "./ChatTimeline";
import { useFollowEnd } from "../../lib/useFollowEnd";
import { ContextRing } from "./ContextRing";
import { BotAvatar } from "../mascot/BotAvatar";
import {
  AlarmClock,
  AlertTriangle,
  AudioLines,
  Volume2,
  VolumeX,
  CornerDownRight,
  FileText,
  Reply,
  Smile,
  Trash2,
  ArrowRight,
  ArrowUp,
  ChevronRight,
  Clock,
  FolderPlus,
  GitBranch,
  Hash,
  Loader2,
  Mic,
  MoreHorizontal,
  Navigation,
  Paperclip,
  Minimize2,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Split,
  Square,
  Workflow as WorkflowIcon,
  X,
} from "lucide-react";
import { CopyButton } from "../ui/CopyButton";
import { DirectoryPickerModal } from "../layout/DirectoryPickerModal";
import { DockPopupMenu, type DockMenuItem } from "../dock/Dock";
import { RequestCard } from "../team/TeamChat";
import { RichText } from "./RichText";
import { DRAFT } from "./ThreadTabs";
import { AttachmentList, PendingFiles, usePendingFiles } from "./Attachments";
import { laneKey, REACTIONS, team, type TeamAgent, type TeamMessage } from "../../lib/team";
import { useTeamStore } from "../../store/useTeamStore";
import { useSettingsStore } from "../../store/useSettingsStore";
import { useViewStore } from "../../store/useViewStore";
import { playActionSound } from "../../lib/appSounds";
import { useVoiceStore } from "../../store/useVoiceStore";
import { voiceToggle } from "../../lib/voiceBridge";
import { setVoiceSink } from "../../lib/voiceSink";
import { insertVoiceText } from "../../lib/voiceText";
import { toast } from "../../lib/toast";
import { useBotSidePanelStore } from "../../store/useBotSidePanelStore";
import { isReadingMessage, speak, stopSpeaking, useSpeechStore } from "../../lib/speechReader";
import { cancelReplyAloud, readReplyAloud } from "../../lib/readReplies";
import { SpeakingBar } from "./SpeakingBar";

const errText = (e: unknown) => String(e).replace(/^Error:\s*/, "");
const NO_MESSAGES: TeamMessage[] = [];

/** The live steps of a turn: a quiet "3 pasos · 12 s" line that opens into the list. */
/** The bot at work: its face thinking (its own thinking animation), «Pensando» or the steps so far, and the time */
const Steps: React.FC<{ notes: string[]; since: number; agent?: TeamAgent }> = ({ notes, since, agent }) => {
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);
  const secs = since ? Math.max(0, Math.round((now - since) / 1000)) : 0;
  return (
    <div className="space-y-1">
      <button type="button" onClick={() => setOpen((v) => !v)} className="flex items-center gap-2 text-[12px] text-neutral-400 hover:text-white cursor-pointer">
        {agent ? (
          <BotAvatar source={agent.avatar} size={28} label={agent.name} agentId={agent.id} status="working" className="-my-1.5" />
        ) : (
          <Loader2 className="h-3 w-3 animate-spin" />
        )}
        <span className="text-neutral-200">{notes.length ? `${notes.length} ${notes.length === 1 ? "paso" : "pasos"}` : "Pensando"}</span>
        {secs > 0 && <span className="text-neutral-500">{secs < 60 ? `${secs} s` : `${Math.floor(secs / 60)} min`}</span>}
        {notes.length > 0 && <ChevronRight className={`h-3 w-3 transition-transform ${open ? "rotate-90" : ""}`} />}
      </button>
      {open && (
        <ol className="space-y-0.5 border-l border-neutral-800 pl-3">
          {notes.map((n, i) => (
            <li key={i} className="truncate font-mono text-[11px] text-neutral-500" title={n}>
              {n}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
};

/** A routine run with nothing to report: one quiet line that opens into the answer */
const QuietAnswer: React.FC<{ m: TeamMessage }> = ({ m }) => {
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-1">
      <button type="button" onClick={() => setOpen((v) => !v)} className="flex items-center gap-1.5 text-[11.5px] text-neutral-500 hover:text-white cursor-pointer">
        <ChevronRight className={`h-3 w-3 transition-transform ${open ? "rotate-90" : ""}`} />
        Sin novedades
      </button>
      {open && (
        <div className="max-w-[85%] cursor-text select-text rounded-2xl bg-neutral-900/60 px-4 py-2 text-[12.5px] leading-relaxed text-neutral-400">
          <RichText text={m.text} />
        </div>
      )}
    </div>
  );
};

export interface BubbleActions {
  menu: (m: TeamMessage, anchor: DOMRect) => void;
  reply: (m: TeamMessage) => void;
  react: (m: TeamMessage, emoji: string, on: boolean) => void;
  remove: (m: TeamMessage) => void;
  undo: (m: TeamMessage) => void;
}

const iconBtn = "flex h-6 w-6 items-center justify-center rounded-md text-neutral-500 hover:bg-neutral-800 hover:text-white cursor-pointer";

/** The user's reactions under an answer; a click on one takes it away */
const ReactionRow: React.FC<{ m: TeamMessage; mine: string[]; act?: BubbleActions }> = ({ m, mine, act }) =>
  mine.length ? (
    <span className="flex gap-1">
      {mine.map((e) => (
        <button key={e} type="button" onClick={() => act?.react(m, e, false)} title="Quitar la reacción" className="rounded-full border border-neutral-700 bg-neutral-900 px-1.5 text-[12px] leading-5 hover:border-neutral-500 cursor-pointer">
          {e}
        </button>
      ))}
    </span>
  ) : null;

/** The six reactions, in a small row that opens from the smile button */
const ReactPicker: React.FC<{ m: TeamMessage; mine: string[]; act: BubbleActions }> = ({ m, mine, act }) => {
  const [open, setOpen] = useState(false);
  return (
    <span className="relative">
      <button type="button" onClick={() => setOpen((v) => !v)} aria-label="Reaccionar" title="Reaccionar" className={iconBtn}>
        <Smile className="h-3.5 w-3.5" />
      </button>
      {open && (
        <span onMouseLeave={() => setOpen(false)} className="absolute bottom-full left-0 z-10 mb-1 flex gap-0.5 rounded-full border border-neutral-700 bg-neutral-950 p-1 shadow-xl">
          {REACTIONS.map((e) => (
            <button
              key={e}
              type="button"
              onClick={() => {
                act.react(m, e, !mine.includes(e));
                setOpen(false);
              }}
              className={`h-7 w-7 rounded-full text-[15px] hover:bg-neutral-800 cursor-pointer ${mine.includes(e) ? "bg-neutral-800" : ""}`}
            >
              {e}
            </button>
          ))}
        </span>
      )}
    </span>
  );
};

/** "Actualizó sus instrucciones": a line that opens into the before and after, with Undo */
const InstructionsNote: React.FC<{ m: TeamMessage; name: string; act?: BubbleActions }> = ({ m, name, act }) => {
  const [open, setOpen] = useState(false);
  if (!m.change) return <p className="py-1 text-center text-[11px] text-neutral-500">{m.text}</p>;
  return (
    <div className="space-y-2 py-1">
      <p className="flex items-center justify-center gap-2 text-[11px] text-neutral-500">
        <FileText className="h-3 w-3" />
        {`${name} actualizó sus instrucciones`}
        <button type="button" onClick={() => setOpen((v) => !v)} className="text-neutral-300 hover:text-white cursor-pointer">
          {open ? "Ocultar" : "Ver"}
        </button>
        {act && (
          <button type="button" onClick={() => act.undo(m)} className="text-neutral-300 hover:text-white cursor-pointer">
            Deshacer
          </button>
        )}
      </p>
      {open && (
        <div className="grid grid-cols-2 gap-2 text-[11px]">
          {[
            ["Antes", m.change.before],
            ["Ahora", m.change.after],
          ].map(([label, text]) => (
            <div key={label} className="min-w-0 rounded-lg border border-neutral-800 p-2">
              <p className="mb-1 text-neutral-500">{label}</p>
              <pre className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words font-mono text-neutral-300">{text || "(vacío)"}</pre>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

// memo: cada tick de progreso del bot re-renderiza el chat completo; con la burbuja memoizada y
// props estables (nameOf/act/byId/reacciones precalculadas) solo cambian las que de verdad cambian.
const Bubble: React.FC<{ m: TeamMessage; nameOf: (id: string) => string; act?: BubbleActions; mine?: string[]; quoted?: TeamMessage }> = React.memo(({ m, nameOf, act, mine = [], quoted }) => {
  if (m.kind === "note") return <InstructionsNote m={m} name={nameOf(m.agentId)} act={act} />;
  if (m.kind === "in" && m.from === "user" && !m.workflow) {
    return (
      <div className="group flex flex-col items-end gap-0.5">
        {quoted && (
          <p className="flex max-w-[70%] items-center gap-1 truncate text-[11px] text-neutral-500">
            <CornerDownRight className="h-3 w-3 shrink-0" />
            {`${nameOf(quoted.from)}: ${quoted.text.split(/\s+/).join(" ")}`}
          </p>
        )}
        {m.steer && (
          <p className="flex items-center gap-1 text-[11px] text-neutral-500">
            <Navigation className="h-3 w-3" />
            {m.steer === "now" ? "Interrumpió el turno" : "Mientras trabajaba"}
          </p>
        )}
        <AttachmentList items={m.attachments} align="end" />
        {m.text !== "(archivos adjuntos)" && (
          <div className="chat-bubble chat-bubble--user max-w-[78%] cursor-text select-text whitespace-pre-wrap break-words rounded-2xl bg-neutral-800 px-4 py-2.5 text-[13px] leading-relaxed text-white">{m.text}</div>
        )}
        <span className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100">
          <CopyButton text={m.text} label="Copiar el mensaje" />
          {act && (
            <button type="button" onClick={() => act.remove(m)} aria-label="Borrar el mensaje" title="Borrar el mensaje" className={iconBtn}>
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          )}
        </span>
      </div>
    );
  }
  if (m.kind === "error") {
    if (m.from === "maquina" && m.text.startsWith("—")) {
      return <p className="py-1 text-center text-[11px] text-neutral-500">{m.text.replace(/—/g, "").trim()}</p>;
    }
    return (
      <div className="flex items-start gap-3 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="text-[12.5px] font-medium text-red-300">No pudo terminar</p>
          <p className="cursor-text select-text whitespace-pre-wrap break-words text-[12px] text-neutral-300">{m.text}</p>
        </div>
        <CopyButton text={m.text} label="Copiar el error" />
      </div>
    );
  }
  // a teammate's message, a delegation or a side thread's own brief: a quiet card with who it is from or for
  if (m.kind === "in" || m.kind === "sent") {
    const label =
      m.workflow
        ? `Paso del workflow «${m.workflow.name || "Workflows"}»`
        : m.kind === "sent"
        ? `Delegado a ${nameOf(m.to)}${m.expectsReply ? " · espera respuesta" : ""}`
        : m.from === m.agentId
        ? "Encargo que se dio a sí mismo"
        : m.from.startsWith("routine:")
        ? `Rutina «${nameOf(m.from)}»`
        : m.replyTo
        ? `Respuesta de ${nameOf(m.from)}`
        : m.expectsReply
        ? `Encargo de ${nameOf(m.from)}`
        : `Aviso de ${nameOf(m.from)}`;
    return (
      <div className="max-w-[85%] rounded-xl border border-neutral-800 px-4 py-2.5">
        <p className="mb-1 flex items-center gap-1.5 text-[11px] text-neutral-500">
          {m.workflow ? <WorkflowIcon className="h-3 w-3" /> : <>
            {m.kind === "sent" && <ArrowRight className="h-3 w-3" />}
            {m.from.startsWith("routine:") && <AlarmClock className="h-3 w-3" />}
          </>}
          {label}
        </p>
        <div className="max-h-60 cursor-text select-text overflow-y-auto whitespace-pre-wrap break-words text-[12.5px] leading-relaxed text-neutral-300">{m.text}</div>
        {m.attachments?.length ? <div className="mt-2"><AttachmentList items={m.attachments} /></div> : null}
      </div>
    );
  }
  if (m.quiet) return <QuietAnswer m={m} />;
  return (
    <div className="group flex flex-col items-start gap-0.5">
      {m.to !== "user" && <p className="px-1 text-[11px] text-neutral-500">{`Respuesta para ${nameOf(m.to)}`}</p>}
      <div className="chat-bubble chat-bubble--bot max-w-[85%] cursor-text select-text rounded-2xl bg-neutral-900 px-4 py-2.5 text-[13px] leading-relaxed text-neutral-100">
        <RichText text={m.text} />
      </div>
      <AttachmentList items={m.attachments} />
      <span className="flex items-center gap-1">
        <ReactionRow m={m} mine={mine} act={act} />
        <span className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100">
          <CopyButton text={m.text} label="Copiar la respuesta" />
          <ReadAloudButton m={m} />
          {act && (
            <>
              <ReactPicker m={m} mine={mine} act={act} />
              <button type="button" onClick={() => act.reply(m)} aria-label="Responder a este mensaje" title="Responder a este mensaje" className={iconBtn}>
                <Reply className="h-3.5 w-3.5" />
              </button>
              <button type="button" onClick={(e) => act.menu(m, e.currentTarget.getBoundingClientRect())} aria-label="Más acciones" title="Más acciones" className={iconBtn}>
                <MoreHorizontal className="h-3.5 w-3.5" />
              </button>
            </>
          )}
        </span>
      </span>
    </div>
  );
});

/** The messages that wait for this thread's turn, with the queue's own controls. */
const QueueBlock: React.FC<{ agentId: string; thread: string; waiting: TeamMessage[]; paused: boolean; nameOf: (id: string) => string }> = ({ agentId, thread, waiting, paused, nameOf }) => {
  if (!waiting.length && !paused) return null;
  const act = (m: TeamMessage, action: "cancel" | "thread") =>
    void team
      .queueAction(agentId, m.id, action)
      .then((t) => t && toast(`Pasó al hilo «${t.title}»`))
      .catch((e) => toast(errText(e), "error"));
  return (
    <div className="mb-2 rounded-xl border border-neutral-800 bg-neutral-950/80">
      <div className="flex h-8 items-center gap-2 px-3 text-[11.5px] text-neutral-400">
        <Clock className="h-3.5 w-3.5" />
        <span className="flex-1">{paused ? (waiting.length ? `Cola en pausa · ${waiting.length} esperando` : "Cola en pausa") : `${waiting.length} en cola`}</span>
        <button
          type="button"
          onClick={() => void team.setPaused(agentId, !paused).catch((e) => toast(errText(e), "error"))}
          title={paused ? "Reanudar la cola" : "Pausar la cola: lo que espera no empieza; el turno actual sigue"}
          className="flex h-6 items-center gap-1 rounded-md px-1.5 text-neutral-300 hover:bg-neutral-800 hover:text-white cursor-pointer"
        >
          {paused ? <Play className="h-3 w-3" /> : <Pause className="h-3 w-3" />}
          {paused ? "Reanudar" : "Pausar"}
        </button>
      </div>
      {waiting.length > 0 && (
        <ul className="max-h-40 overflow-y-auto border-t border-neutral-800">
          {waiting.map((m) => (
            <li key={m.id} className="group flex items-start gap-2 px-3 py-1.5 text-[12px]">
              <span className="line-clamp-2 min-w-0 flex-1 whitespace-pre-wrap break-words text-neutral-300">
                {m.from !== "user" && <span className="mr-1 text-neutral-500">{`${nameOf(m.from)}:`}</span>}
                {m.text}
              </span>
              {!thread && !m.channelTask && (
                <button type="button" onClick={() => act(m, "thread")} title="Ejecutar en un hilo nuevo, en paralelo" aria-label="Ejecutar en un hilo nuevo" className="flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] text-neutral-400 opacity-0 hover:bg-neutral-800 hover:text-white group-hover:opacity-100 cursor-pointer">
                  <Split className="h-3 w-3" /> Hilo nuevo
                </button>
              )}
              <button type="button" onClick={() => act(m, "cancel")} title="Quitar de la cola" aria-label="Quitar de la cola" className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-neutral-500 hover:bg-neutral-800 hover:text-white cursor-pointer">
                <X className="h-3.5 w-3.5" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};

/** A message as one plain line for the chat rail's preview: no Markdown marks, spaces collapsed, cut at `max` */
const plainExcerpt = (text: string, max: number) =>
  text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[*_`#>~]+/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

/** The start of the first answer to the user's message at `i` (before the user writes again) */
/** Reads a bot's answer aloud with its selected voice; pressed again, it stops. */
function ReadAloudButton({ m }: { m: TeamMessage }) {
  const reading = useSpeechStore((s) => s.reading?.messageId === m.id);
  if (!m.text.trim()) return null;
  return (
    <button
      type="button"
      onClick={() => {
        stopSpeaking(m.agentId);
        if (!reading) void speak(m.agentId, m.text, { messageId: m.id });
      }}
      aria-label={reading ? "Dejar de leer" : "Leer en voz alta"}
      aria-pressed={reading}
      title={reading ? "Dejar de leer" : "Leer en voz alta"}
      className={`flex h-6 w-6 items-center justify-center rounded-md hover:bg-neutral-800 cursor-pointer ${reading ? "text-[var(--tint)]" : "text-neutral-500 hover:text-white"}`}
    >
      {reading ? <VolumeX className="h-3.5 w-3.5" /> : <Volume2 className="h-3.5 w-3.5" />}
    </button>
  );
}

const firstReply = (messages: TeamMessage[], i: number) => {
  for (let j = i + 1; j < messages.length; j++) {
    const m = messages[j];
    if (m.kind === "in" && m.from === "user") break;
    if (m.kind === "out" && m.text.trim()) return plainExcerpt(m.text, 200);
  }
  return undefined;
};

/**
 * One conversation of a bot: its own chat (thread ""), one of its side threads, or the draft of a new thread. Bubbles,
 * live steps, open questions, the messages that wait, and the message box.
 */
export const BotChat: React.FC<{ agentId: string; thread?: string; intro?: React.ReactNode; voice?: boolean }> = ({ agentId, thread = "", intro, voice: voiceConversations = false }) => {
  const typingSound = useSettingsStore((s) => s.chatTypingSound && s.keyboardSound === "maquina");
  const inBots = useViewStore((s) => s.view === "bots");
  const draft_ = thread === DRAFT;
  const real = draft_ ? "" : thread;
  const key = laneKey(agentId, real);
  const agent = useTeamStore((s) => s.agents.find((a) => a.id === agentId));
  const agents = useTeamStore((s) => s.agents);
  const stored = useTeamStore((s) => s.messages[key]);
  const progress = useTeamStore((s) => s.progress[key]);
  const since = useTeamStore((s) => s.since[key] ?? 0);
  const requests = useTeamStore((s) => s.requests);
  const queue = useTeamStore((s) => s.queues[agentId]);
  const threads = useTeamStore((s) => s.threads[agentId]);
  const channels = useTeamStore((s) => s.channels);
  const load = useTeamStore((s) => s.load);
  const send = useTeamStore((s) => s.send);
  const openThread = useTeamStore((s) => s.openThread);
  const selectChannel = useTeamStore((s) => s.selectChannel);
  const setChannelDraft = useTeamStore((s) => s.setChannelDraft);
  const voice = useVoiceStore((s) => s.status);
  const readReplies = useVoiceStore((s) => s.settings.read_replies);
  const voiceTab = useBotSidePanelStore((s) => !!s.byBot[agentId]?.panes.includes("voice"));
  const openPane = useBotSidePanelStore((s) => s.openPane);
  const closePane = useBotSidePanelStore((s) => s.closePane);
  const reading = useSpeechStore((s) => s.reading);
  // the draft holds dictated words: its reply is read aloud when "Leer las respuestas en voz alta" is on
  const dictated = useRef(false);
  const [draft, setDraft] = useState("");
  const [replyTo, setReplyTo] = useState<TeamMessage | null>(null);
  const pending = usePendingFiles("agent", agentId);
  const fileRef = useRef<HTMLInputElement>(null);
  const reactions = useTeamStore((s) => s.reactions[agentId]);
  const loadReactions = useTeamStore((s) => s.loadReactions);
  const [menu, setMenu] = useState(false);
  const [msgMenu, setMsgMenu] = useState<{ rows: DockMenuItem[]; anchor: DOMRect } | null>(null);
  const [picker, setPicker] = useState<DOMRect | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const insertFile = (event: Event) => {
      const d = (event as CustomEvent<{ agentId: string; thread: string; text: string }>).detail;
      if (d?.agentId === agentId && (d.thread ?? "") === thread) { setDraft((s) => `${s}${s && !s.endsWith(" ") ? " " : ""}${d.text} `); inputRef.current?.focus(); }
    };
    window.addEventListener("maquina:bot-insert-text", insertFile);
    return () => window.removeEventListener("maquina:bot-insert-text", insertFile);
  }, [agentId, thread]);
  const plusRef = useRef<HTMLButtonElement>(null);
  const submitRef = useRef<(text?: string) => void>(() => {});

  const messages = draft_ ? NO_MESSAGES : stored;
  const info = real ? threads?.find((t) => t.id === real) : undefined;
  const mine = useMemo(() => requests.filter((r) => r.agentId === agentId && (r.thread ?? "") === real && !draft_), [requests, agentId, real, draft_]);
  const waiting = useMemo(() => (draft_ ? [] : (queue ?? []).filter((m) => (m.thread ?? "") === real)), [queue, real, draft_]);
  const working = !draft_ && !!agent?.running.includes(real);

  useEffect(() => {
    if (!draft_ && !messages) void load(agentId, real || undefined);
  }, [agentId, real, draft_, messages, load]);

  useEffect(() => {
    inputRef.current?.focus();
    setReplyTo(null);
  }, [agentId, thread]);

  useEffect(() => {
    if (!reactions) void loadReactions(agentId);
  }, [agentId, reactions, loadReactions]);

  // the end of the chat stays in view: new messages, the steps, and the bot starting to think after you send
  // (the steps only while the end is what is being looked at: they come every few seconds)
  const { toEnd } = useFollowEnd(scrollRef);
  useEffect(() => {
    toEnd(false);
  }, [messages, mine.length, waiting.length, toEnd]);
  useEffect(() => {
    // the thinking line appears a moment after the message: follow it down so the bot's animation is seen
    if (!working) return;
    const t = window.setTimeout(() => toEnd(true), 30);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [working]);

  // an answer that arrives while the thread is open is read
  useEffect(() => {
    if (info && info.lastReplyAt > info.readAt) void team.threadAction(agentId, info.id, "read").catch(() => {});
  }, [agentId, info]);

  // dictating again stops the reading of the last answer (the voice pane has its own conversation)
  useEffect(() => {
    if (voice === "recording" && !voiceTab) stopSpeaking(agentId);
  }, [voice, voiceTab, agentId]);

  // while this chat is open, dictation writes into its box
  useEffect(() => {
    setVoiceSink({
      field: () => inputRef.current,
      deliver: (text, submit, focusedField) => {
        dictated.current = true;
        if (submit) submitRef.current(text);
        else if (focusedField) insertVoiceText(focusedField, text);
        else setDraft((d) => (d.trim() ? `${d.replace(/\s+$/, "")} ${text}` : text));
        inputRef.current?.focus();
      },
    });
    return () => setVoiceSink(null);
  }, []);

  const routines = useTeamStore((s) => s.routines);
  const nameOf = useCallback(
    (id: string) =>
      id === "user" ? "ti" : id.startsWith("routine:") ? routines.find((r) => `routine:${r.id}` === id)?.name ?? "rutina" : agents.find((a) => a.id === id)?.name ?? id,
    [routines, agents]
  );

  const submit = async (text = draft) => {
    const body = text.trim();
    if (!body && !pending.files.length) return;
    setDraft("");
    const quoted = replyTo;
    setReplyTo(null);
    const spoken = dictated.current;
    dictated.current = false;
    // a new message stops the reading of the previous answer
    stopSpeaking(agentId);
    try {
      const files = await pending.uploadAll();
      const m = await send(agentId, body, draft_ ? DRAFT : real, quoted?.id, files);
      if (spoken && readReplies) readReplyAloud(agentId, m);
      else cancelReplyAloud();
      requestAnimationFrame(() => toEnd(true));
      // the draft became a thread with its first message
      if (draft_ && m.thread) openThread(agentId, m.thread);
    } catch (e) {
      setDraft(body);
      setReplyTo(quoted);
      dictated.current = spoken;
      toast(errText(e), "error");
    }
  };
  submitRef.current = (t) => void submit(t);

  /** a message into the running turn; if the turn just ended it goes as a normal message */
  const guide = async (now: boolean) => {
    const body = draft.trim();
    if (!body) return;
    setDraft("");
    try {
      await team.steer(agentId, real, body, now);
      playActionSound("tap");
    } catch (e) {
      const why = errText(e);
      if (why.startsWith("Ya no está trabajando")) {
        void submit(body);
        return;
      }
      setDraft(body);
      toast(why, "error");
    }
  };
  const [guideMenu, setGuideMenu] = useState<DOMRect | null>(null);
  const canGuide = working && !!draft.trim() && !pending.files.length && !replyTo;

  const insert = (piece: string) => {
    setDraft((d) => (d && !/\s$/.test(d) ? `${d} ${piece}` : `${d}${piece}`));
    inputRef.current?.focus();
  };

  // props estables para las burbujas memoizadas: sin esto, cada tick de progreso re-creaba
  // act/byId/las reacciones y re-renderizaba todo el historial
  const act: BubbleActions = useMemo(() => ({
    menu: (m, anchor) => messageMenu(m, anchor),
    reply: (m) => {
      setReplyTo(m);
      inputRef.current?.focus();
    },
    react: (m, emoji, on) => void team.react(agentId, real, m.id, emoji, on).catch((e) => toast(errText(e), "error")),
    remove: (m) => void team.deleteMessage(agentId, real, m.id).catch((e) => toast(errText(e), "error")),
    undo: (m) =>
      void team
        .undoInstructions(agentId, real, m.id)
        .then(() => toast("Instrucciones restauradas"))
        .catch((e) => toast(errText(e), "error")),
  // messageMenu lee channels/working/openThread/setChannelDraft/selectChannel; con ellas en las
  // dependidades el objeto se renueva solo cuando algo que el menú muestra de verdad cambia
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [agentId, real, channels, working, openThread, setChannelDraft, selectChannel]);
  const byId = useMemo(() => new Map((messages ?? []).map((m) => [m.id, m])), [messages]);
  const mineByMessage = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const r of reactions ?? []) {
      const list = map.get(r.message);
      if (list) list.push(r.emoji);
      else map.set(r.message, [r.emoji]);
    }
    return map;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reactions]);
  // las marcas de la línea de tiempo (data-chat-user / data-chat-reply) solo dependen de los
  // mensajes: calcularlas aquí evita una pasada O(n²) de regex por render
  const chatMarks = useMemo(() => {
    const marks = new Map<string, { user?: string; reply?: string }>();
    for (let i = 0; i < (messages?.length ?? 0); i++) {
      const m = messages![i];
      if (m.kind === "in" && m.from === "user" && !m.workflow) {
        marks.set(m.id, { user: plainExcerpt(m.text, 160), reply: firstReply(messages!, i) });
      }
    }
    return marks;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages]);

  const messageMenu = (m: TeamMessage, anchor: DOMRect) => {
    const open = channels.filter((c) => !c.archived);
    const readable = (m.kind === "out" || m.kind === "in") && !!m.text.trim();
    const beingRead = isReadingMessage(m.id);
    const rows: DockMenuItem[] = [
      ...(readable
        ? [
            {
              label: beingRead ? "Dejar de leer" : "Leer en voz alta",
              icon: beingRead ? <VolumeX className="h-3.5 w-3.5" /> : <Volume2 className="h-3.5 w-3.5" />,
              onClick: () => {
                if (beingRead) stopSpeaking(agentId);
                else {
                  stopSpeaking(agentId);
                  void speak(agentId, m.text, { messageId: m.id });
                }
              },
            } as DockMenuItem,
          ]
        : []),
      {
        label: "Ramificar desde aquí",
        icon: <GitBranch className="h-3.5 w-3.5" />,
        disabled: working,
        onClick: () =>
          void team
            .branch(agentId, real, m.id)
            .then((t) => openThread(agentId, t.id))
            .catch((e) => toast(errText(e), "error")),
      },
      {
        label: "Enviar a un canal",
        icon: <Hash className="h-3.5 w-3.5" />,
        disabled: open.length === 0,
        items: open.map((c) => ({
          label: c.name,
          onClick: () => {
            setChannelDraft(c.id, m.text);
            selectChannel(c.id);
          },
        })),
      },
    ];
    rows.push({ separator: true }, { label: "Borrar mensaje", icon: <Trash2 className="h-3.5 w-3.5" />, disabled: working, onClick: () => act.remove(m) });
    setMsgMenu({ rows, anchor });
  };

  const sourceTitle = info?.branch ? (info.branch.sourceThread ? threads?.find((t) => t.id === info.branch!.sourceThread)?.title ?? "un hilo borrado" : "el chat principal") : null;
  const round = "flex h-8 w-8 shrink-0 items-center justify-center rounded-full cursor-pointer";

  return (
    <div className="flex min-h-0 flex-1 flex-col" {...pending.dropProps}>
      <div className="relative flex min-h-0 flex-1 flex-col">
      {/* its scrollbar is the timeline line on the right (ChatTimeline), so the native one is hidden */}
      <div ref={scrollRef} className="no-scrollbar min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-3xl space-y-4 px-6 py-6">
          {draft_ && (
            <div className="mx-auto max-w-md space-y-2 py-10 text-center">
              <Split className="mx-auto h-6 w-6 text-neutral-500" />
              <p className="text-[15px] font-medium text-white">Hilo nuevo</p>
              <p className="text-[13px] text-neutral-500">{`${agent?.name ?? "El bot"} trabajará en él aparte, con su propio contexto y en paralelo a su chat. Comparte su carpeta.`}</p>
            </div>
          )}
          {!draft_ && !messages && (
            <p className="flex items-center gap-2 text-[12px] text-neutral-500">
              <Loader2 className="h-3 w-3 animate-spin" /> Cargando la conversación…
            </p>
          )}
          {!draft_ && messages && messages.length === 0 && !real && intro}
          {messages?.map((m, i) => (
            <React.Fragment key={m.id}>
              {/* marked for the timeline rail on the right: every message, and the user's own with their text */}
              <div
                data-chat-msg={m.id}
                data-chat-user={chatMarks.get(m.id)?.user}
                data-chat-reply={chatMarks.get(m.id)?.reply}
                className="rounded-2xl"
              >
                <Bubble
                  m={m}
                  nameOf={nameOf}
                  act={draft_ ? undefined : act}
                  mine={mineByMessage.get(m.id) ?? []}
                  quoted={m.replyTo && m.from === "user" ? byId.get(m.replyTo) : undefined}
                />
              </div>
              {/* the copied conversation ends here; what follows is the branch's own */}
              {sourceTitle && i === Math.min(info!.branch!.copied || messages.length, messages.length) - 1 && (
                <button
                  type="button"
                  onClick={() => openThread(agentId, info!.branch!.sourceThread)}
                  className="flex w-full items-center gap-2 text-[11px] text-neutral-500 hover:text-white cursor-pointer"
                >
                  <span className="h-px flex-1 bg-neutral-800" />
                  <GitBranch className="h-3 w-3" />
                  {`Rama de ${sourceTitle}`}
                  <span className="h-px flex-1 bg-neutral-800" />
                </button>
              )}
            </React.Fragment>
          ))}
          {mine.map((r) => (
            <RequestCard key={r.id} req={r} />
          ))}
          {working && mine.length === 0 && <Steps notes={progress ?? []} since={since} agent={agent} />}
        </div>
      </div>
      <ChatTimeline scrollRef={scrollRef} version={messages} />
      </div>

      <div className="mx-auto w-full max-w-3xl px-6 pb-5">
        {agent && !draft_ && <QueueBlock agentId={agentId} thread={real} waiting={waiting} paused={agent.queuePaused} nameOf={nameOf} />}
        {replyTo && (
          <div className="mb-1 flex items-center gap-2 rounded-lg bg-neutral-900 px-2.5 py-1 text-[11px] text-neutral-400">
            <Reply className="h-3 w-3 shrink-0" />
            <span className="min-w-0 flex-1 truncate">{`Respondiendo a ${nameOf(replyTo.from)}: ${replyTo.text.split(/\s+/).join(" ")}`}</span>
            <button type="button" onClick={() => setReplyTo(null)} aria-label="Quitar la respuesta" className="text-neutral-500 hover:text-white cursor-pointer">
              <X className="h-3 w-3" />
            </button>
          </div>
        )}
        {agent && reading?.agentId === agentId && !voiceTab && <SpeakingBar agent={agent} />}
        <PendingFiles files={pending.files} onRemove={pending.remove} uploading={pending.uploading} />
        <input
          ref={fileRef}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            pending.add(e.target.files);
            e.target.value = "";
          }}
        />
        <div className="chat-composer relative flex items-end gap-1 rounded-2xl border border-neutral-800 bg-neutral-950 p-1.5 focus-within:border-neutral-600">
          <button ref={plusRef} type="button" onClick={() => setMenu((v) => !v)} aria-label="Más opciones" aria-expanded={menu} className={`${round} text-neutral-400 hover:bg-neutral-800 hover:text-white`}>
            <Plus className="h-4 w-4" />
          </button>
          {menu && (
            <div onMouseLeave={() => setMenu(false)} className="surface-enter absolute bottom-full left-1 mb-2 w-60 rounded-lg border border-neutral-800 bg-neutral-950 p-1 text-xs shadow-2xl">
              <button
                type="button"
                onClick={() => {
                  setMenu(false);
                  setPicker(plusRef.current?.getBoundingClientRect() ?? null);
                }}
                className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-neutral-200 hover:bg-neutral-900 cursor-pointer"
              >
                <FolderPlus className="h-3.5 w-3.5 text-neutral-500" /> Mencionar una carpeta
              </button>
              <button
                type="button"
                onClick={() => {
                  setMenu(false);
                  fileRef.current?.click();
                }}
                className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-neutral-200 hover:bg-neutral-900 cursor-pointer"
              >
                <Paperclip className="h-3.5 w-3.5 text-neutral-500" /> Adjuntar archivos
              </button>
              {!draft_ && (
                <button
                  type="button"
                  disabled={working || !(real ? info?.sessionId : agent?.sessionId)}
                  onClick={() => {
                    setMenu(false);
                    void team
                      .newSession(agentId, real)
                      .then(() => toast(`${agent?.name ?? "El bot"} empezará una conversación nueva`))
                      .catch((e) => toast(errText(e), "error"));
                  }}
                  className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-neutral-200 hover:bg-neutral-900 disabled:opacity-40 cursor-pointer"
                >
                  <RotateCcw className="h-3.5 w-3.5 text-neutral-500" /> Conversación nueva
                </button>
              )}
              {!draft_ && (
                <button
                  type="button"
                  disabled={working || !(real ? info?.sessionId : agent?.sessionId)}
                  title="La próxima sesión empieza de cero pero lee la conversación reciente: para conversaciones muy largas"
                  onClick={() => {
                    setMenu(false);
                    void team.compact(agentId, real).catch((e) => toast(errText(e), "error"));
                  }}
                  className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-neutral-200 hover:bg-neutral-900 disabled:opacity-40 cursor-pointer"
                >
                  <Minimize2 className="h-3.5 w-3.5 text-neutral-500" /> Compactar conversación
                </button>
              )}
              {agent && (
                <button
                  type="button"
                  onClick={() => {
                    setMenu(false);
                    void team.setPaused(agentId, !agent.queuePaused).catch((e) => toast(errText(e), "error"));
                  }}
                  className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-neutral-200 hover:bg-neutral-900 cursor-pointer"
                >
                  {agent.queuePaused ? <Play className="h-3.5 w-3.5 text-neutral-500" /> : <Pause className="h-3.5 w-3.5 text-neutral-500" />}
                  {agent.queuePaused ? "Reanudar la cola" : "Pausar la cola"}
                </button>
              )}
              {voiceConversations && agent && (
                <>
                  <div className="my-1 h-px bg-neutral-800" />
                  <button
                    type="button"
                    onClick={() => {
                      setMenu(false);
                      openPane(agentId, "voice");
                    }}
                    className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-neutral-200 hover:bg-neutral-900 cursor-pointer"
                  >
                    <AudioLines className="h-3.5 w-3.5 text-neutral-500" /> Voz
                  </button>
                </>
              )}
            </div>
          )}
          <textarea
            ref={inputRef}
            data-cuelume-type={typingSound && inBots ? "" : undefined}
            value={draft}
            rows={Math.min(8, Math.max(1, draft.split("\n").length))}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                // Ctrl+Enter while it works: guide the running turn instead of queueing
                if ((e.ctrlKey || e.metaKey) && canGuide) void guide(false);
                else void submit();
              }
            }}
            placeholder={draft_ ? "Describe el trabajo de este hilo" : agent ? `Enviar mensaje a ${agent.name}` : "Escribe…"}
            className="min-w-0 flex-1 resize-none bg-transparent px-1.5 py-1.5 text-[13px] leading-relaxed text-white placeholder:text-neutral-500 focus:outline-none"
          />
          {/* how full its context is, next to the microphone */}
          {!draft_ && <ContextRing agentId={agentId} thread={real} agent={agent} working={working} canCompact={!!(real ? info?.sessionId : agent?.sessionId)} />}
          <button
            type="button"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              if (voice === "idle") inputRef.current?.focus();
              void voiceToggle().catch((e) => toast(errText(e), "error"));
            }}
            aria-label={voice === "recording" ? "Terminar el dictado" : "Dictar"}
            title={voice === "recording" ? "Terminar el dictado" : "Dictar (voz sin conexión)"}
            className={`${round} ${voice === "recording" ? "bg-red-500/90 text-white" : "text-neutral-400 hover:bg-neutral-800 hover:text-white"}`}
          >
            {voice === "transcribing" || voice === "loading" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Mic className="h-4 w-4" />}
          </button>
          {voiceConversations && !draft_ && !working && !draft.trim() && !pending.files.length && !pending.uploading && voice === "idle" ? (
            // an empty box offers a voice conversation instead of Send (and ends it while its Voice tab is open)
            voiceTab ? (
              <button
                type="button"
                onClick={() => closePane(agentId, "voice")}
                title="Terminar la conversación de voz"
                aria-label="Terminar conversación de voz"
                className={`${round} bg-white text-black hover:bg-neutral-200`}
              >
                <X className="h-4 w-4" />
              </button>
            ) : (
              <button
                type="button"
                onClick={() => openPane(agentId, "voice")}
                title="Hablar con el bot por voz"
                aria-label="Iniciar conversación de voz"
                className={`${round} bg-white text-black hover:bg-neutral-200`}
              >
                <AudioLines className="h-4 w-4" />
              </button>
            )
          ) : working && !draft.trim() && !pending.files.length ? (
            <button
              type="button"
              onClick={() => void team.stop(agentId, real).catch((e) => toast(errText(e), "error"))}
              title="Detener: corta el turno de este hilo y vacía su cola"
              aria-label="Detener"
              className={`${round} bg-white text-black hover:bg-neutral-200`}
            >
              <Square className="h-3 w-3 fill-current" />
            </button>
          ) : (
            <>
            {canGuide && (
              <button
                type="button"
                onClick={() => void guide(false)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setGuideMenu(e.currentTarget.getBoundingClientRect());
                }}
                title="Guiar (Ctrl+Enter): lo lee mientras trabaja, sin detenerse. Clic derecho para interrumpir"
                aria-label="Guiar"
                data-app-sound="none"
                className={`${round} border border-neutral-600 text-white hover:bg-neutral-800`}
              >
                <Navigation className="h-3.5 w-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={() => void submit()}
              disabled={(!draft.trim() && !pending.files.length) || pending.uploading}
              title={working ? "Enviar (se pone en cola)" : "Enviar (Enter)"}
              aria-label="Enviar"
              data-app-sound="none"
              className={`${round} bg-white text-black hover:bg-neutral-200 disabled:opacity-30`}
            >
              <ArrowUp className="h-4 w-4" />
            </button>
            </>
          )}
        </div>
      </div>

      {msgMenu && <DockPopupMenu rows={msgMenu.rows} anchor={msgMenu.anchor} onClose={() => setMsgMenu(null)} />}
      {guideMenu && (
        <DockPopupMenu
          anchor={guideMenu}
          onClose={() => setGuideMenu(null)}
          label="Guiar"
          rows={[
            { label: "Guiar sin interrumpir", onClick: () => void guide(false) },
            { label: "Interrumpir y guiar", onClick: () => void guide(true) },
          ]}
        />
      )}
      <DirectoryPickerModal
        open={!!picker}
        anchor={picker}
        initialPath={agent?.projectDirs[0] ?? "D:\\"}
        ignoreEl={plusRef.current}
        onClose={() => setPicker(null)}
        onSelect={(path) => {
          if (path) insert(`«${path}»`);
          setPicker(null);
        }}
      />
    </div>
  );
};
