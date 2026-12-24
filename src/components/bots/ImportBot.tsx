import React, { useEffect, useState } from "react";
import { FileJson, Loader2, ShieldCheck } from "lucide-react";
import { team } from "../../lib/team";
import { toast } from "../../lib/toast";

const errText = (e: unknown) => String(e).replace(/^Error:\s*/, "");

function when(at: number): string {
  return new Date(at).toLocaleString("es", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false });
}

/** A new bot from a template: one of the files in Downloads, or its JSON pasted. */
export const ImportBot: React.FC<{ onDone: (id?: string) => void }> = ({ onDone }) => {
  const [files, setFiles] = useState<{ path: string; name: string; modified: number }[] | null>(null);
  const [json, setJson] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void team
      .templateFiles()
      .then(setFiles)
      .catch(() => setFiles([]));
  }, []);

  const run = async (src: { json?: string; path?: string }) => {
    setBusy(true);
    setError(null);
    try {
      const r = await team.importBot(src);
      toast(r.routines ? `${r.agent.name} importado, con ${r.routines} rutinas en pausa` : `${r.agent.name} importado`);
      onDone(r.agent.id);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto w-full max-w-xl space-y-4 p-4">
      <p className="flex items-start gap-2 rounded-lg border border-neutral-800 px-3 py-2 text-[11.5px] leading-snug text-neutral-400">
        <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        Una plantilla trae el perfil, las instrucciones y las rutinas de un bot, sin sus archivos ni su memoria. Por seguridad, el bot importado empieza pidiendo permiso y sus rutinas llegan en pausa.
      </p>
      <section className="space-y-1.5">
        <p className="text-[12px] font-medium text-neutral-300">En tu carpeta de descargas</p>
        {files === null ? (
          <p className="flex items-center gap-2 text-[12px] text-neutral-500">
            <Loader2 className="h-3 w-3 animate-spin" /> Buscando…
          </p>
        ) : files.length === 0 ? (
          <p className="text-[12px] text-neutral-500">No hay plantillas (archivos .maquina-bot.json).</p>
        ) : (
          <div className="space-y-0.5">
            {files.map((f) => (
              <button
                key={f.path}
                type="button"
                disabled={busy}
                onClick={() => void run({ path: f.path })}
                className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left hover:bg-neutral-900 disabled:opacity-50 cursor-pointer"
              >
                <FileJson className="h-4 w-4 shrink-0 text-neutral-500" />
                <span className="min-w-0 flex-1 truncate text-[12.5px] text-white">{f.name}</span>
                <span className="shrink-0 text-[11px] text-neutral-500">{when(f.modified)}</span>
              </button>
            ))}
          </div>
        )}
      </section>
      <section className="space-y-1.5">
        <p className="text-[12px] font-medium text-neutral-300">O pega la plantilla</p>
        <textarea
          value={json}
          onChange={(e) => setJson(e.target.value)}
          rows={8}
          placeholder='{ "format": "maquina-bot-v1", … }'
          className="w-full resize-y rounded-md border border-neutral-800 bg-neutral-950 px-2.5 py-2 font-mono text-[11px] text-white placeholder:text-neutral-600 focus:border-neutral-500 focus:outline-none"
        />
      </section>
      {error && <p className="text-xs leading-relaxed text-red-400 break-words">{error}</p>}
      <div className="flex items-center justify-end gap-2 border-t border-neutral-800 pt-3">
        <button type="button" onClick={() => onDone()} className="h-8 rounded-md border border-neutral-800 px-3 text-xs text-neutral-300 hover:bg-neutral-900 cursor-pointer">
          Cancelar
        </button>
        <button type="button" disabled={busy || !json.trim()} onClick={() => void run({ json })} className="flex h-8 items-center gap-2 rounded-md bg-white px-3 text-xs font-medium text-black hover:bg-neutral-200 disabled:opacity-50 cursor-pointer">
          {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          Importar
        </button>
      </div>
    </div>
  );
};
