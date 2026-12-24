import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Terminal } from "@xterm/xterm";
import { Bell, FastForward, Film, Pause, Play, Trash2, X, FolderOpen } from "lucide-react";
import { t } from "../../../lib/i18n";
import { openInExplorer } from "../../../lib/tauriBridge";
import { compressIdle, type Recording } from "../../../lib/terminalExtras/output";
import { listRecordings, loadRecording, recordingsFolder, type SavedRecording } from "../../../lib/terminalExtras/recordings";
import { useTerminalPrefsStore } from "../../../store/useTerminalExtrasStore";
import { relativeTime } from "../../workbench/format";
import "./projectTools.css";

function Shell({ title, icon, onClose, children, wide }: { title: string; icon: React.ReactNode; onClose: () => void; children: React.ReactNode; wide?: boolean }) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [onClose]);
  return createPortal(<div className="pt-scrim" onMouseDown={onClose}>
    <div className="pt" style={wide ? { width: "min(1000px, 100%)" } : undefined} role="dialog" aria-label={title} onMouseDown={(e) => e.stopPropagation()}>
      <header className="pt-head"><span className="pt-title">{icon}{title}</span><span className="pt-path" /><button type="button" className="pt-icon" aria-label={t("Cerrar")} onClick={onClose}><X size={15} /></button></header>
      <div className="pt-body">{children}</div>
    </div>
  </div>, document.body);
}

/** "Tell me when this text shows up" for one terminal pane. */
export function WatchersDialog({ paneId, paneName, onClose }: { paneId: string; paneName: string; onClose: () => void }) {
  const allWatchers = useTerminalPrefsStore((s) => s.watchers);
  const watchers = allWatchers.filter((w) => w.paneId === paneId);
  const [text, setText] = useState("");
  const [regex, setRegex] = useState(false);
  const [once, setOnce] = useState(true);
  const [error, setError] = useState("");
  const add = () => {
    if (!text.trim()) return;
    if (regex) { try { new RegExp(text); } catch { setError(t("La expresión regular no es válida")); return; } }
    useTerminalPrefsStore.getState().addWatcher({ id: `w-${Date.now()}`, paneId, text: text.trim(), regex, once, createdAt: Date.now() });
    setText(""); setError("");
  };
  return <Shell title={t("Avisarme cuando aparezca…")} icon={<Bell size={14} />} onClose={onClose}>
    <p className="pt-muted">{t("En «{pane}». Te aviso (también en la isla) cuando su salida muestre el texto.", { pane: paneName })}</p>
    <form className="pt-form" onSubmit={(e) => { e.preventDefault(); add(); }}>
      <label>{t("Texto que esperar")}<input autoFocus value={text} onChange={(e) => setText(e.target.value)} placeholder={t("ready, error, Listening on…")} /></label>
      <label className="pt-check"><input type="checkbox" checked={regex} onChange={(e) => setRegex(e.target.checked)} />{t("Es una expresión regular")}</label>
      <label className="pt-check"><input type="checkbox" checked={once} onChange={(e) => setOnce(e.target.checked)} />{t("Solo la primera vez")}</label>
      {error && <p className="pt-muted" style={{ color: "var(--destructive)" }}>{error}</p>}
      <div className="pt-actions"><button type="submit" className="is-primary" disabled={!text.trim()}><Bell size={13} />{t("Vigilar")}</button></div>
    </form>
    {watchers.length > 0 && <section className="pt-group"><h4>{t("Vigilando ahora")}</h4>
      {watchers.map((w) => <div key={w.id} className="pt-row">
        <span className="pt-row-main"><b>{w.text}</b><code>{[w.regex ? t("expresión regular") : t("texto"), w.once ? t("una vez") : t("siempre")].join(" · ")}</code></span>
        <button type="button" aria-label={t("Dejar de vigilar")} onClick={() => useTerminalPrefsStore.getState().removeWatcher(w.id)}><Trash2 size={13} /></button>
      </div>)}
    </section>}
  </Shell>;
}

/** Saved terminal recordings, and a player that replays one as it happened (or faster). */
export function RecordingsDialog({ onClose, open: initial }: { onClose: () => void; open?: string }) {
  const [list, setList] = useState<SavedRecording[] | null>(null);
  const [playing, setPlaying] = useState<{ path: string; recording: Recording } | null>(null);
  const [error, setError] = useState("");
  useEffect(() => { void listRecordings().then(setList).catch(() => setList([])); }, []);
  const play = async (path: string) => {
    try { setPlaying({ path, recording: await loadRecording(path) }); setError(""); } catch (err) { setError(String(err).replace(/^Error:\s*/, "")); }
  };
  useEffect(() => { if (initial) void play(initial); }, [initial]);
  return <Shell title={t("Grabaciones de la terminal")} icon={<Film size={14} />} onClose={onClose} wide={!!playing}>
    {playing ? <Player recording={playing.recording} onBack={() => setPlaying(null)} />
      : <>
        <div className="pt-actions" style={{ justifyContent: "space-between" }}>
          <span className="pt-muted">{t("Se guardan como .cast (asciicast), un formato abierto.")}</span>
          <button type="button" onClick={() => void recordingsFolder().then((f) => openInExplorer(f))}><FolderOpen size={13} />{t("Abrir la carpeta")}</button>
        </div>
        {error && <p className="pt-muted" style={{ color: "var(--destructive)" }}>{error}</p>}
        {list === null && <p className="pt-muted">{t("Cargando…")}</p>}
        {list && !list.length && <p className="pt-muted">{t("Aún no hay grabaciones. Empieza una desde el menú «…» de la terminal.")}</p>}
        {list?.map((rec) => <div key={rec.path} className="pt-row">
          <span className="pt-row-main"><b>{rec.name}</b><code>{relativeTime(rec.modified * 1000)} · {(rec.size / 1024).toFixed(0)} KB</code></span>
          <button type="button" onClick={() => void play(rec.path)}><Play size={13} />{t("Reproducir")}</button>
        </div>)}
      </>}
  </Shell>;
}

function Player({ recording, onBack }: { recording: Recording; onBack: () => void }) {
  const host = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const [speed, setSpeed] = useState(1);
  const [skipIdle, setSkipIdle] = useState(true);
  const [running, setRunning] = useState(true);
  const [time, setTime] = useState(0);
  const frames = skipIdle ? compressIdle(recording.frames, 1.5) : recording.frames;
  const total = frames.length ? frames[frames.length - 1][0] : 0;
  const state = useRef({ index: 0, clock: 0, last: 0 });

  useEffect(() => {
    const term = new Terminal({ cols: recording.width, rows: recording.height, fontSize: 12, disableStdin: true, convertEol: false, theme: { background: "#0b0b0c" } });
    term.open(host.current!);
    termRef.current = term;
    return () => { term.dispose(); termRef.current = null; };
  }, [recording]);

  // jump: redraw everything up to `to` at once
  const seek = (to: number) => {
    const term = termRef.current;
    if (!term) return;
    term.reset();
    let i = 0;
    let chunk = "";
    while (i < frames.length && frames[i][0] <= to) chunk += frames[i++][1];
    term.write(chunk);
    state.current = { index: i, clock: to, last: performance.now() };
    setTime(to);
  };
  useEffect(() => { seek(0); }, [recording, skipIdle]);

  useEffect(() => {
    if (!running) return;
    let frame = 0;
    state.current.last = performance.now();
    const tick = () => {
      const s = state.current, term = termRef.current;
      const now = performance.now();
      s.clock += ((now - s.last) / 1000) * speed;
      s.last = now;
      let chunk = "";
      while (s.index < frames.length && frames[s.index][0] <= s.clock) chunk += frames[s.index++][1];
      if (chunk) term?.write(chunk);
      setTime(Math.min(total, s.clock));
      if (s.index >= frames.length) { setRunning(false); return; }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [running, speed, frames]);

  const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
  return <div className="rp">
    <div className="rp-screen" ref={host} />
    <div className="rp-controls">
      <button type="button" onClick={onBack}>← {t("Volver")}</button>
      <button type="button" aria-label={running ? t("Pausa") : t("Reproducir")} onClick={() => { if (!running && state.current.index >= frames.length) seek(0); setRunning(!running); }}>{running ? <Pause size={14} /> : <Play size={14} />}</button>
      <input type="range" min={0} max={total || 1} step={0.1} value={time} onChange={(e) => { setRunning(false); seek(Number(e.target.value)); }} aria-label={t("Posición")} />
      <span className="rp-time">{fmt(time)} / {fmt(total)}</span>
      <button type="button" onClick={() => setSpeed(speed >= 8 ? 1 : speed * 2)}><FastForward size={13} />{speed}×</button>
      <label className="pt-check"><input type="checkbox" checked={skipIdle} onChange={(e) => setSkipIdle(e.target.checked)} />{t("Saltar pausas")}</label>
    </div>
  </div>;
}
