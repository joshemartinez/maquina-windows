import React, { useEffect, useMemo, useRef, useState } from "react";
import { Paperclip, AlertTriangle, ArchiveRestore, ArrowUp, Check, CornerDownRight, Hash, Loader2, Play, Reply, Settings2, Square, Trash2, UserRoundCog, X, Archive, Crown, Search } from "lucide-react";
import { BotAvatar } from "../mascot/BotAvatar";
import { CopyButton } from "../ui/CopyButton";
import { DockPopupMenu, type DockMenuItem } from "../dock/Dock";
import { RequestCard } from "../team/TeamChat";
import { RichText } from "./RichText";
import { AttachmentList, PendingFiles, usePendingFiles } from "./Attachments";
import { laneKey, team, type ChannelDraft, type ChannelMessage, type ChannelTask, type TeamAgent, type TeamChannel } from "../../lib/team";
import { useTeamStore } from "../../store/useTeamStore";
import { useSettingsStore } from "../../store/useSettingsStore";
import { useViewStore } from "../../store/useViewStore";
import { playActionSound } from "../../lib/appSounds";
import { toast } from "../../lib/toast";
import { useFollowEnd } from "../../lib/useFollowEnd";

const errText = (e: unknown) => String(e).replace(/^Error:\s*/, "");
const HUES = [210, 260, 300, 340, 20, 45, 140, 175];
const NO_TASKS: ChannelTask[] = [];

export const ChannelIcon: React.FC<{ channel: Pick<TeamChannel, "name" | "hue">; size?: number }> = ({ channel, size = 28 }) => (
  <span
    className="flex shrink-0 items-center justify-center rounded-lg text-white"
    style={{ width: size, height: size, background: `hsl(${channel.hue} 55% 38%)` }}
    aria-hidden
  >
    <Hash style={{ width: size * 0.5, height: size * 0.5 }} />
  </span>
);

function when(at: number): string {
  const d = new Date(at);
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString("es", { hour: "2-digit", minute: "2-digit", hour12: false })
    : d.toLocaleDateString("es", { day: "numeric", month: "short" });
}

const area =
  "w-full resize-y rounded-md border border-neutral-800 bg-neutral-950 px-2.5 py-2 text-xs text-white placeholder:text-neutral-600 focus:border-neutral-500 focus:outline-none";

/** Creates a channel (no `channel`) or edits one: name, purpose, members, lead and colour. */
export const ChannelForm: React.FC<{ channel: TeamChannel | null; onDone: (id?: string) => void; compact?: boolean }> = ({ channel, onDone, compact }) => {
  const agents = useTeamStore((s) => s.agents);
  const [form, setForm] = useState<ChannelDraft>(() =>
    channel
      ? { id: channel.id, name: channel.name, purpose: channel.purpose, members: channel.members, lead: channel.lead, hue: channel.hue }
      : { name: "", purpose: "", members: [], lead: null, hue: HUES[Math.floor(Math.random() * HUES.length)] },
  );
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const toggle = (id: string) =>
    setForm((f) => {
      const members = f.members.includes(id) ? f.members.filter((m) => m !== id) : [...f.members, id];
      return { ...f, members, lead: f.lead && members.includes(f.lead) ? f.lead : null };
    });
  const shown = agents.filter((a) => !query.trim() || `${a.name} ${a.title}`.toLowerCase().includes(query.trim().toLowerCase()));

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const saved = await team.saveChannel(form);
      onDone(saved.id);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const act = (action: "archive" | "restore" | "delete") =>
    void team
      .channelAction(channel!.id, action)
      .then(() => action === "delete" && onDone())
      .catch((e) => setError(errText(e)));

  return (
    <form
      className={`min-h-0 flex-1 space-y-3 overflow-y-auto ${compact ? "p-3" : "p-4"}`}
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <div className="flex items-end gap-3">
        <ChannelIcon channel={form} size={36} />
        <label className="min-w-0 flex-1 space-y-1">
          <span className="text-[11px] text-neutral-400">Nombre</span>
          <input
            value={form.name}
            onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
            maxLength={60}
            autoFocus={!channel}
            placeholder="Ej.: lanzamiento-web"
            className="h-8 w-full rounded-md border border-neutral-800 bg-neutral-950 px-2.5 text-xs text-white placeholder:text-neutral-600 focus:border-neutral-500 focus:outline-none"
          />
        </label>
      </div>
      <div className="flex gap-1.5" role="radiogroup" aria-label="Color">
        {HUES.map((h) => (
          <button
            key={h}
            type="button"
            role="radio"
            aria-checked={form.hue === h}
            aria-label={`Color ${h}`}
            onClick={() => setForm((f) => ({ ...f, hue: h }))}
            className={`h-5 w-5 rounded-full cursor-pointer ${form.hue === h ? "ring-2 ring-white ring-offset-2 ring-offset-black" : ""}`}
            style={{ background: `hsl(${h} 55% 45%)` }}
          />
        ))}
      </div>
      <label className="block space-y-1">
        <span className="text-[11px] text-neutral-400">Propósito</span>
        <textarea
          value={form.purpose}
          onChange={(e) => setForm((f) => ({ ...f, purpose: e.target.value }))}
          rows={3}
          maxLength={4000}
          className={area}
          placeholder="Para qué es el canal y cómo trabajan juntos sus bots. Cada bot lo lee en cada tarea."
        />
      </label>
      <div className="space-y-1.5">
        <div className="flex items-center justify-between">
          <span className="text-[11px] text-neutral-400">{`Miembros (${form.members.length})`}</span>
          <label className="flex h-7 w-40 items-center gap-1.5 rounded-md border border-neutral-800 px-2">
            <Search className="h-3 w-3 text-neutral-500" />
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Buscar" aria-label="Buscar bots" className="min-w-0 flex-1 bg-transparent text-[11px] text-white focus:outline-none" />
          </label>
        </div>
        <div className="max-h-56 space-y-0.5 overflow-y-auto rounded-md border border-neutral-800 p-1">
          {shown.map((a) => {
            const on = form.members.includes(a.id);
            return (
              <div key={a.id} className={`flex items-center gap-2 rounded-md px-2 py-1 ${on ? "bg-neutral-900" : "hover:bg-neutral-900/60"}`}>
                <button type="button" onClick={() => toggle(a.id)} className="flex min-w-0 flex-1 items-center gap-2 text-left cursor-pointer" aria-pressed={on}>
                  <span className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${on ? "border-white bg-white text-black" : "border-neutral-600"}`}>{on && <Check className="h-3 w-3" />}</span>
                  <BotAvatar source={a.avatar} size={22} label={a.name} />
                  <span className="min-w-0 flex-1 truncate text-[12px] text-white">{a.name}</span>
                  {a.title && <span className="hidden min-w-0 max-w-[45%] truncate text-[11px] text-neutral-500 sm:inline">{a.title}</span>}
                </button>
                {on && (
                  <button
                    type="button"
                    onClick={() => setForm((f) => ({ ...f, lead: f.lead === a.id ? null : a.id }))}
                    title={form.lead === a.id ? "Es el líder: reparte los mensajes que no nombran a nadie" : "Hacerlo líder"}
                    aria-label="Líder"
                    aria-pressed={form.lead === a.id}
                    className={`flex h-6 items-center gap-1 rounded px-1.5 text-[10.5px] cursor-pointer ${form.lead === a.id ? "bg-amber-400/15 text-amber-300" : "text-neutral-500 hover:text-white"}`}
                  >
                    <Crown className="h-3 w-3" />
                    {form.lead === a.id && "Líder"}
                  </button>
                )}
              </div>
            );
          })}
        </div>
        <p className="text-[10.5px] leading-snug text-neutral-500">
          {form.lead
            ? "El líder decide quién responde cuando un mensaje no nombra a nadie. Empieza con @Nombre o @todos para elegir tú."
            : "Sin líder, empieza cada mensaje con @Nombre o @todos para decir quién responde."}
        </p>
      </div>

      {error && <p className="text-xs leading-relaxed text-red-400 break-words">{error}</p>}

      <div className="flex flex-wrap items-center gap-2 border-t border-neutral-800 pt-3">
        {channel &&
          (channel.archived ? (
            <>
              <button type="button" onClick={() => act("restore")} className="flex h-8 items-center gap-1.5 rounded-md border border-neutral-800 px-2.5 text-[11px] text-neutral-300 hover:bg-neutral-900 cursor-pointer">
                <ArchiveRestore className="h-3.5 w-3.5" /> Restaurar
              </button>
              {confirmDelete ? (
                <button type="button" onClick={() => act("delete")} className="flex h-8 items-center gap-1.5 rounded-md bg-red-500/90 px-2.5 text-[11px] font-medium text-white hover:bg-red-500 cursor-pointer">
                  <Trash2 className="h-3.5 w-3.5" /> Borrar el canal y su historial
                </button>
              ) : (
                <button type="button" onClick={() => setConfirmDelete(true)} className="flex h-8 items-center gap-1.5 rounded-md border border-neutral-800 px-2.5 text-[11px] text-red-300 hover:bg-red-500/10 cursor-pointer">
                  <Trash2 className="h-3.5 w-3.5" /> Borrar
                </button>
              )}
            </>
          ) : (
            <button type="button" onClick={() => act("archive")} title="Detiene su trabajo y lo guarda; se puede restaurar" className="flex h-8 items-center gap-1.5 rounded-md border border-neutral-800 px-2.5 text-[11px] text-neutral-300 hover:bg-neutral-900 cursor-pointer">
              <Archive className="h-3.5 w-3.5" /> Archivar
            </button>
          ))}
        <span className="flex-1" />
        <button type="button" onClick={() => onDone()} className="h-8 rounded-md border border-neutral-800 px-3 text-xs text-neutral-300 hover:bg-neutral-900 cursor-pointer">
          {channel ? "Cerrar" : "Cancelar"}
        </button>
        <button type="submit" disabled={busy || !form.name.trim() || form.members.length === 0} className="flex h-8 items-center gap-2 rounded-md bg-white px-3 text-xs font-medium text-black hover:bg-neutral-200 disabled:opacity-50 cursor-pointer">
          {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          {channel ? "Guardar" : "Crear canal"}
        </button>
      </div>
    </form>
  );
};

const STATUS_LABEL: Record<string, string> = { queued: "en cola", running: "trabajando", stopped: "detenida", failed: "falló" };

/** The work of the channel above its message box: what runs, what waits, and what stopped. */
const WorkPanel: React.FC<{ channel: TeamChannel; tasks: ChannelTask[]; members: TeamAgent[] }> = ({ channel, tasks, members }) => {
  const progress = useTeamStore((s) => s.progress);
  const [menu, setMenu] = useState<{ rows: DockMenuItem[]; anchor: DOMRect } | null>(null);
  const open = tasks.filter((t) => t.status === "queued" || t.status === "running");
  const halted = tasks.filter((t) => t.status === "stopped" || t.status === "failed");
  if (!open.length && !halted.length && !channel.routing) return null;
  const nameOf = (id: string) => members.find((a) => a.id === id)?.name ?? id;
  const act = (t: ChannelTask, action: "stop" | "continue" | "cancel" | "reassign", agent?: string) =>
    void team.channelTask(channel.id, t.id, action, agent).catch((e) => toast(errText(e), "error"));
  const btn = "flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] text-neutral-300 hover:bg-neutral-800 hover:text-white cursor-pointer";
  return (
    <div className="mb-2 space-y-1 rounded-xl border border-neutral-800 bg-neutral-950/80 p-1.5">
      {channel.routing && (
        <p className="flex items-center gap-2 px-1.5 py-1 text-[11.5px] text-neutral-400">
          <span className="flex animate-spin"><Loader2 className="h-3 w-3" /></span>
          {`${nameOf(channel.lead ?? "")} está decidiendo quién responde…`}
        </p>
      )}
      {open.map((t) => {
        const notes = progress[laneKey(t.owner, `c-${channel.id}`)] ?? [];
        const a = members.find((m) => m.id === t.owner);
        return (
          <div key={t.id} className="flex items-center gap-2 px-1.5 py-0.5 text-[11.5px]">
            <BotAvatar source={a?.avatar ?? null} size={18} label={nameOf(t.owner)} />
            <span className="shrink-0 text-neutral-200">{nameOf(t.owner)}</span>
            <span className="shrink-0 text-neutral-500">{STATUS_LABEL[t.status]}</span>
            {t.status === "running" ? <span className="flex shrink-0 animate-spin text-neutral-500"><Loader2 className="h-3 w-3" /></span> : null}
            <span className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-neutral-500" title={notes[notes.length - 1] ?? t.instruction}>
              {notes[notes.length - 1] ?? t.instruction.replace(/\s+/g, " ")}
            </span>
            <button type="button" onClick={() => act(t, "stop")} className={btn} title="Detener esta tarea">
              <Square className="h-2.5 w-2.5 fill-current" /> Detener
            </button>
          </div>
        );
      })}
      {halted.map((t) => (
        <div key={t.id} className="rounded-lg border border-neutral-800 px-2 py-1.5 text-[11.5px]">
          <div className="flex items-center gap-2">
            <AlertTriangle className={`h-3.5 w-3.5 shrink-0 ${t.status === "failed" ? "text-red-400" : "text-amber-400"}`} />
            <span className="text-neutral-200">{`${nameOf(t.owner)} · ${STATUS_LABEL[t.status]}`}</span>
            <span className="min-w-0 flex-1 truncate text-neutral-500" title={t.reason ?? ""}>
              {t.reason}
            </span>
            <button type="button" onClick={() => act(t, "continue")} className={btn}>
              <Play className="h-3 w-3" /> Continuar
            </button>
            <button
              type="button"
              onClick={(e) =>
                setMenu({
                  anchor: e.currentTarget.getBoundingClientRect(),
                  rows: members.filter((m) => m.id !== t.owner).map((m) => ({ label: m.name, onClick: () => act(t, "reassign", m.id) })),
                })
              }
              disabled={members.length < 2}
              className={`${btn} disabled:opacity-40`}
            >
              <UserRoundCog className="h-3 w-3" /> Reasignar
            </button>
            <button type="button" onClick={() => act(t, "cancel")} className={btn}>
              <X className="h-3 w-3" /> Cancelar
            </button>
          </div>
          <p className="mt-0.5 truncate pl-5 text-[10.5px] text-neutral-500">{t.instruction.replace(/\s+/g, " ")}</p>
        </div>
      ))}
      {menu && <DockPopupMenu rows={menu.rows} anchor={menu.anchor} label="Reasignar a" onClose={() => setMenu(null)} />}
    </div>
  );
};

/** What the channel remembers and its summary of older messages, in the settings panel */
const ChannelMemory: React.FC<{ channelId: string }> = ({ channelId }) => {
  const channels = useTeamStore((s) => s.channels);
  const [data, setData] = useState<{ memories: { id: string; text: string }[]; summary: { text: string } | null } | null>(null);
  useEffect(() => {
    void team.channelMemories(channelId).then(setData).catch(() => setData({ memories: [], summary: null }));
  }, [channelId, channels]);
  if (!data) return null;
  return (
    <div className="max-h-[45%] space-y-2 overflow-y-auto border-t border-neutral-800 p-3 text-[11.5px]">
      <p className="text-neutral-400">{`Memoria del canal (${data.memories.length})`}</p>
      {data.memories.length === 0 ? (
        <p className="text-neutral-600">Los miembros guardan aquí lo que es del canal.</p>
      ) : (
        data.memories.map((m) => (
          <div key={m.id} className="flex items-start gap-2 rounded-md border border-neutral-800 px-2 py-1 text-neutral-300">
            <span className="min-w-0 flex-1 select-text whitespace-pre-wrap break-words">{m.text}</span>
            <button type="button" onClick={() => void team.channelForget(channelId, m.id).then(() => setData((d) => d && { ...d, memories: d.memories.filter((x) => x.id !== m.id) })).catch((e) => toast(errText(e), "error"))} aria-label="Olvidar" title="Olvidar" className="mt-0.5 text-neutral-500 hover:text-red-300 cursor-pointer">
              <Trash2 className="h-3 w-3" />
            </button>
          </div>
        ))
      )}
      {data.summary && (
        <>
          <p className="pt-1 text-neutral-400">Resumen de la conversación antigua</p>
          <p className="select-text whitespace-pre-wrap rounded-md bg-neutral-900 px-2 py-1.5 text-neutral-400">{data.summary.text}</p>
        </>
      )}
    </div>
  );
};

/** The start of a "@Name" being typed just before the caret */
function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  const m = /(^|\s)@([\p{L}\p{N}_-]*)$/u.exec(text.slice(0, caret));
  return m ? { start: caret - m[2].length - 1, query: m[2].toLowerCase() } : null;
}

/** A shared chat of the user and several bots. */
export const ChannelView: React.FC<{ channelId: string }> = ({ channelId }) => {
  const typingSound = useSettingsStore((s) => s.chatTypingSound && s.keyboardSound === "maquina");
  const inBots = useViewStore((s) => s.view === "bots");
  const channel = useTeamStore((s) => s.channels.find((c) => c.id === channelId));
  const agents = useTeamStore((s) => s.agents);
  const messages = useTeamStore((s) => s.channelMessages[channelId]);
  const tasks = useTeamStore((s) => s.channelTasks[channelId]) ?? NO_TASKS;
  const requests = useTeamStore((s) => s.requests);
  const loadChannel = useTeamStore((s) => s.loadChannel);
  const pending = useTeamStore((s) => s.channelDraft[channelId]);
  const setChannelDraft = useTeamStore((s) => s.setChannelDraft);
  const select = useTeamStore((s) => s.select);
  const [draft, setDraft] = useState("");
  const [replyTo, setReplyTo] = useState<ChannelMessage | null>(null);
  const upload = usePendingFiles("channel", channelId);
  const fileRef = useRef<HTMLInputElement>(null);
  const [settings, setSettings] = useState(false);
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null);
  const [pick, setPick] = useState(0);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const { toEnd } = useFollowEnd(scrollRef, { ready: !!channel });

  const members = useMemo(() => (channel?.members ?? []).map((id) => agents.find((a) => a.id === id)).filter((a): a is TeamAgent => !!a), [channel, agents]);
  const asks = useMemo(() => requests.filter((r) => r.thread === `c-${channelId}`), [requests, channelId]);
  const routines = useTeamStore((s) => s.routines);
  const nameOf = (id: string) =>
    id === "user"
      ? "Tú"
      : id === "maquina"
      ? "Maquina"
      : id.startsWith("routine:")
      ? `Rutina «${routines.find((r) => `routine:${r.id}` === id)?.name ?? "borrada"}»`
      : agents.find((a) => a.id === id)?.name ?? id;
  const options = useMemo(() => {
    if (!mention) return [];
    const list = [{ id: "@todos", name: "todos", hint: "Todos los miembros" }, ...members.map((m) => ({ id: m.id, name: m.name, hint: m.title }))];
    return list.filter((o) => o.name.toLowerCase().startsWith(mention.query) || o.name.toLowerCase().includes(mention.query)).slice(0, 8);
  }, [mention, members]);

  useEffect(() => {
    void loadChannel(channelId);
  }, [channelId, loadChannel]);

  // "Enviar a un canal" from an agent's chat
  useEffect(() => {
    if (pending === undefined) return;
    setDraft(pending);
    setChannelDraft(channelId, null);
    inputRef.current?.focus();
  }, [pending, channelId, setChannelDraft]);

  useEffect(() => {
    toEnd();
  }, [messages, tasks, asks.length, toEnd]);

  useEffect(() => {
    inputRef.current?.focus();
    setReplyTo(null);
    setSettings(false);
  }, [channelId]);

  if (!channel) return null;

  const choose = (o: { name: string }) => {
    if (!mention) return;
    const caret = inputRef.current?.selectionStart ?? draft.length;
    const next = `${draft.slice(0, mention.start)}@${o.name} ${draft.slice(caret)}`;
    setDraft(next);
    setMention(null);
    requestAnimationFrame(() => {
      const pos = mention.start + o.name.length + 2;
      inputRef.current?.setSelectionRange(pos, pos);
      inputRef.current?.focus();
    });
  };

  const submit = async () => {
    const body = draft.trim();
    if (!body && !upload.files.length) return;
    setDraft("");
    const reply = replyTo;
    setReplyTo(null);
    try {
      const files = await upload.uploadAll();
      await team.channelSend(channelId, body, undefined, reply?.id, files);
      playActionSound("tap");
    } catch (e) {
      playActionSound("error");
      setDraft(body);
      setReplyTo(reply);
      toast(errText(e), "error");
    }
  };

  const byId = new Map((messages ?? []).map((m) => [m.id, m]));

  return (
    <div className="flex min-h-0 flex-1" {...upload.dropProps}>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-12 shrink-0 items-center gap-3 border-b border-neutral-800 px-4">
          <ChannelIcon channel={channel} size={26} />
          <span className="min-w-0 truncate text-[13px] font-medium">{channel.name}</span>
          {channel.purpose && <span className="hidden min-w-0 flex-1 truncate text-[12px] text-neutral-500 md:inline" title={channel.purpose}>{channel.purpose}</span>}
          <span className="flex-1 md:hidden" />
          <span className="flex -space-x-1.5" title={members.map((m) => m.name).join(", ")}>
            {members.slice(0, 5).map((m) => (
              <span key={m.id} className="rounded-full ring-2 ring-black">
                <BotAvatar source={m.avatar} size={22} label={m.name} />
              </span>
            ))}
            {members.length > 5 && <span className="flex h-[22px] min-w-[22px] items-center justify-center rounded-full bg-neutral-800 px-1 text-[10px] text-neutral-300 ring-2 ring-black">{`+${members.length - 5}`}</span>}
          </span>
          <button
            type="button"
            onClick={() => setSettings((v) => !v)}
            aria-pressed={settings}
            title="Ajustes del canal"
            aria-label="Ajustes del canal"
            className={`flex h-7 w-7 items-center justify-center rounded-md cursor-pointer ${settings ? "bg-neutral-800 text-white" : "text-neutral-400 hover:bg-neutral-900 hover:text-white"}`}
          >
            <Settings2 className="h-3.5 w-3.5" />
          </button>
        </header>

        <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-3xl space-y-4 px-6 py-6">
            {!messages && (
              <p className="flex items-center gap-2 text-[12px] text-neutral-500">
                <Loader2 className="h-3 w-3 animate-spin" /> Cargando el canal…
              </p>
            )}
            {messages && messages.length === 0 && (
              <div className="mx-auto max-w-md space-y-2 py-10 text-center">
                <ChannelIcon channel={channel} size={48} />
                <p className="text-[15px] font-medium text-white">{channel.name}</p>
                <p className="text-[13px] text-neutral-500">
                  {channel.lead
                    ? `Escribe a todo el canal: ${nameOf(channel.lead)} decide quién responde. Empieza con @Nombre o @todos para elegir tú.`
                    : "Empieza cada mensaje con @Nombre o @todos para decir quién responde."}
                </p>
              </div>
            )}
            {messages?.map((m) => {
              const quoted = m.replyTo ? byId.get(m.replyTo) : undefined;
              if (m.kind === "note") {
                return (
                  <p key={m.id} className="text-center text-[11px] text-neutral-500">
                    {m.author !== "maquina" && <span className="text-neutral-400">{`${nameOf(m.author)} · `}</span>}
                    {m.text}
                  </p>
                );
              }
              if (m.author === "user") {
                return (
                  <div key={m.id} data-channel-msg="" className="group flex flex-col items-end gap-0.5">
                    {quoted && <p className="flex max-w-[70%] items-center gap-1 truncate text-[11px] text-neutral-500"><CornerDownRight className="h-3 w-3 shrink-0" />{`${nameOf(quoted.author)}: ${quoted.text.replace(/\s+/g, " ")}`}</p>}
                    <AttachmentList items={m.attachments} align="end" />
                    {m.text !== "(archivos adjuntos)" && (
                      <div className="max-w-[78%] cursor-text select-text whitespace-pre-wrap break-words rounded-2xl bg-neutral-800 px-4 py-2.5 text-[13px] leading-relaxed text-white">{m.text}</div>
                    )}
                    <span className="opacity-0 group-hover:opacity-100">
                      <CopyButton text={m.text} label="Copiar el mensaje" />
                    </span>
                  </div>
                );
              }
              const a = agents.find((x) => x.id === m.author);
              return (
                <div key={m.id} data-channel-msg="" className="group flex items-start gap-2.5">
                  <BotAvatar source={a?.avatar ?? null} size={28} label={nameOf(m.author)} />
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <p className="flex items-baseline gap-2 text-[12px]">
                      <button type="button" onClick={() => a && select(a.id)} className="font-medium text-white hover:underline cursor-pointer">{nameOf(m.author)}</button>
                      {channel.lead === m.author && <Crown className="h-3 w-3 self-center text-amber-300" />}
                      <span className="text-[11px] text-neutral-500">{when(m.at)}</span>
                    </p>
                    {quoted && quoted.author !== "user" && <p className="flex items-center gap-1 truncate text-[11px] text-neutral-500"><CornerDownRight className="h-3 w-3 shrink-0" />{`${nameOf(quoted.author)}: ${quoted.text.replace(/\s+/g, " ")}`}</p>}
                    {m.kind === "error" ? (
                      <div className="flex items-start gap-2 rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2 text-[12px] text-neutral-300">
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-400" />
                        <span className="min-w-0 select-text whitespace-pre-wrap break-words">{m.text}</span>
                      </div>
                    ) : (
                      <div className="max-w-[92%] cursor-text select-text rounded-2xl bg-neutral-900 px-4 py-2.5 text-[13px] leading-relaxed text-neutral-100">
                        <RichText text={m.text} />
                      </div>
                    )}
                    <AttachmentList items={m.attachments} />
                    <span className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100">
                      <CopyButton text={m.text} label="Copiar la respuesta" />
                      <button
                        type="button"
                        onClick={() => {
                          setReplyTo(m);
                          inputRef.current?.focus();
                        }}
                        title="Responder: le llega a quien lo escribió"
                        aria-label="Responder"
                        className="flex h-6 w-6 items-center justify-center rounded-md text-neutral-500 hover:bg-neutral-800 hover:text-white cursor-pointer"
                      >
                        <Reply className="h-3.5 w-3.5" />
                      </button>
                    </span>
                  </div>
                </div>
              );
            })}
            {asks.map((r) => (
              <div key={r.id} className="space-y-1">
                <p className="text-[11px] text-neutral-500">{nameOf(r.agentId)}</p>
                <RequestCard req={r} />
              </div>
            ))}
          </div>
        </div>

        <div className="mx-auto w-full max-w-3xl px-6 pb-5">
          <WorkPanel channel={channel} tasks={tasks} members={members} />
          {channel.archived ? (
            <div className="flex items-center justify-between rounded-2xl border border-neutral-800 px-4 py-3 text-[12px] text-neutral-400">
              Este canal está archivado.
              <button type="button" onClick={() => void team.channelAction(channelId, "restore").catch((e) => toast(errText(e), "error"))} className="flex h-7 items-center gap-1.5 rounded-md bg-white px-2.5 text-[12px] font-medium text-black hover:bg-neutral-200 cursor-pointer">
                <ArchiveRestore className="h-3.5 w-3.5" /> Restaurar
              </button>
            </div>
          ) : (
            <div className="relative rounded-2xl border border-neutral-800 bg-neutral-950 p-1.5 focus-within:border-neutral-600">
              <PendingFiles files={upload.files} onRemove={upload.remove} uploading={upload.uploading} />
              <input
                ref={fileRef}
                type="file"
                multiple
                hidden
                onChange={(e) => {
                  upload.add(e.target.files);
                  e.target.value = "";
                }}
              />
              {replyTo && (
                <div className="mb-1 flex items-center gap-2 rounded-lg bg-neutral-900 px-2.5 py-1 text-[11px] text-neutral-400">
                  <Reply className="h-3 w-3 shrink-0" />
                  <span className="min-w-0 flex-1 truncate">{`Respondiendo a ${nameOf(replyTo.author)}: ${replyTo.text.replace(/\s+/g, " ")}`}</span>
                  <button type="button" onClick={() => setReplyTo(null)} aria-label="Quitar la respuesta" className="text-neutral-500 hover:text-white cursor-pointer">
                    <X className="h-3 w-3" />
                  </button>
                </div>
              )}
              {mention && options.length > 0 && (
                <div role="listbox" aria-label="Mencionar" className="surface-enter absolute bottom-full left-2 mb-2 w-64 rounded-lg border border-neutral-800 bg-neutral-950 p-1 shadow-2xl">
                  {options.map((o, i) => (
                    <button
                      key={o.id}
                      type="button"
                      role="option"
                      aria-selected={i === pick}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        choose(o);
                      }}
                      className={`flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-[12px] cursor-pointer ${i === pick ? "bg-neutral-800 text-white" : "text-neutral-300 hover:bg-neutral-900"}`}
                    >
                      {o.id === "@todos" ? <Hash className="h-4 w-4 text-neutral-500" /> : <BotAvatar source={agents.find((a) => a.id === o.id)?.avatar ?? null} size={20} label={o.name} still />}
                      <span className="shrink-0">{`@${o.name}`}</span>
                      <span className="min-w-0 truncate text-[11px] text-neutral-500">{o.hint}</span>
                    </button>
                  ))}
                </div>
              )}
              <div className="flex items-end gap-1">
                <button type="button" onClick={() => fileRef.current?.click()} aria-label="Adjuntar archivos" title="Adjuntar archivos (o arrástralos aquí)" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-neutral-400 hover:bg-neutral-800 hover:text-white cursor-pointer">
                  <Paperclip className="h-4 w-4" />
                </button>
                <textarea
                  ref={inputRef}
                  data-cuelume-type={typingSound && inBots ? "" : undefined}
                  value={draft}
                  rows={Math.min(8, Math.max(1, draft.split("\n").length))}
                  onChange={(e) => {
                    setDraft(e.target.value);
                    setMention(mentionAt(e.target.value, e.target.selectionStart));
                    setPick(0);
                  }}
                  onKeyDown={(e) => {
                    if (mention && options.length) {
                      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                        e.preventDefault();
                        setPick((p) => (p + (e.key === "ArrowDown" ? 1 : options.length - 1)) % options.length);
                        return;
                      }
                      if (e.key === "Enter" || e.key === "Tab") {
                        e.preventDefault();
                        choose(options[pick]);
                        return;
                      }
                      if (e.key === "Escape") {
                        setMention(null);
                        return;
                      }
                    }
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void submit();
                    }
                  }}
                  placeholder={channel.lead ? `Escribe en #${channel.name} (@ para nombrar a alguien)` : `Empieza con @Nombre o @todos`}
                  className="min-w-0 flex-1 resize-none bg-transparent px-2 py-1.5 text-[13px] leading-relaxed text-white placeholder:text-neutral-500 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => void submit()}
                  disabled={(!draft.trim() && !upload.files.length) || upload.uploading}
                  title="Enviar (Enter)"
                  aria-label="Enviar"
                  data-app-sound="none"
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-white text-black hover:bg-neutral-200 disabled:opacity-30 cursor-pointer"
                >
                  <ArrowUp className="h-4 w-4" />
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
      {settings && (
        <aside className="flex w-[340px] shrink-0 flex-col border-l border-neutral-800 bg-neutral-950">
          <div className="flex h-12 shrink-0 items-center border-b border-neutral-800 px-3 text-[13px] font-medium">Ajustes del canal</div>
          <ChannelForm key={channel.id} channel={channel} compact onDone={() => setSettings(false)} />
          <ChannelMemory channelId={channel.id} />
        </aside>
      )}
    </div>
  );
};
