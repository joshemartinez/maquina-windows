import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft, Copy, ExternalLink, Eye, EyeOff, KeyRound, Lock, LockOpen, MoreHorizontal, NotebookText, Pencil, Plus, RefreshCw,
  Search, Settings2, ShieldCheck, Terminal, Trash2, UserRound, Wand2,
} from "lucide-react";
import { t } from "../../lib/i18n";
import { faviconOf } from "../../lib/browserLibrary";
import { openExternalUrl } from "../../lib/tauriBridge";
import {
  formatCode, openableUrl, searchText, siteOf, suggestEnvName, vaultDelete, vaultList, vaultLock, vaultReveal, vaultSave, vaultStatus,
  vaultTotp, type TotpCode, type UserVaultInput, type UserVaultItem, type VaultKind, type VaultStatus,
} from "../../lib/userVault";
import { envSecretSet } from "../../lib/agentPilot/api";
import { generatePassword } from "../../lib/userVaultFormat";
import { rememberSecrets } from "../../lib/agentPilot/envRuntime";
import { useAgentPilotStore } from "../../store/useAgentPilotStore";
import { WorkbenchContext } from "./WorkbenchContext";
import { ContextMenu, useDialogs, type MenuItem } from "./ui";
import { VaultLockScreen, VaultSettings } from "./VaultLock";
import "./vaultPanel.css";

type Filter = "all" | VaultKind;
const KIND_LABEL: Record<VaultKind, string> = { login: "Inicio de sesión", apiKey: "Clave API", note: "Nota segura" };
const KIND_ICON: Record<VaultKind, React.ReactNode> = { login: <UserRound size={15} />, apiKey: <KeyRound size={15} />, note: <NotebookText size={15} /> };
/** A copied secret leaves the clipboard after this long (if nothing else was copied meanwhile). */
const CLEAR_CLIPBOARD_MS = 30_000;
const REVEAL_MS = 15_000;

const errorText = (error: unknown) => String(error).replace(/^Error:\s*/, "");

function VaultSiteIcon({ src }: { src: string }) {
  const [status, setStatus] = useState<"loading" | "loaded" | "failed">("loading");
  return <>
    {status !== "loaded" && KIND_ICON.login}
    {status !== "failed" && <img className="wbv-site-icon" src={src} alt="" width={18} height={18} style={{ visibility: status === "loaded" ? "visible" : "hidden" }}
      loading="lazy" decoding="async" referrerPolicy="no-referrer" draggable={false}
      onLoad={() => setStatus("loaded")} onError={() => setStatus("failed")} />}
  </>;
}

/** The vault in the terminal's side panel: logins with live 2FA codes, API keys and secure notes. */
export function VaultPanel({ active, workspaceId }: { active: boolean; workspaceId: string }) {
  const wb = useContext(WorkbenchContext);
  const notify = useCallback((text: string, tone?: "info" | "error" | "done") => wb?.notify(text, tone), [wb]);
  const [status, setStatus] = useState<VaultStatus | null>(null);
  const [items, setItems] = useState<UserVaultItem[] | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<UserVaultInput | null>(null);
  const [codes, setCodes] = useState<Record<string, TotpCode>>({});
  const [tick, setTick] = useState(0);
  const [revealed, setRevealed] = useState<Record<string, string>>({});
  const [menu, setMenu] = useState<{ item: UserVaultItem; at: { x: number; y: number } } | null>(null);
  const [settings, setSettings] = useState(false);
  const dialogs = useDialogs();
  const fetchedAt = useRef(0);
  const locked = !!status?.locked;

  const refresh = useCallback(async () => {
    try {
      const [s, list] = await Promise.all([vaultStatus(), vaultList()]);
      setStatus(s);
      setItems(list);
      if (s.locked) { setCodes({}); setRevealed({}); }
    } catch (error) { notify(errorText(error), "error"); setItems([]); }
  }, [notify]);

  useEffect(() => { if (active) void refresh(); }, [active, refresh]);
  // the lock can close by itself (idle minutes): look again from time to time and when the window comes back
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => void vaultStatus().then((s) => { setStatus(s); if (s.locked) { setCodes({}); setRevealed({}); } }).catch(() => {}), 20_000);
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => { clearInterval(timer); window.removeEventListener("focus", onFocus); };
  }, [active, refresh]);

  // live 2FA codes: fetched when a period starts, counted down every second in between
  const totpIds = useMemo(() => (items ?? []).filter((i) => i.hasTotp).map((i) => i.id), [items]);
  useEffect(() => {
    if (!active || locked || !totpIds.length) return;
    const timer = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [active, locked, totpIds.join("|")]);
  useEffect(() => {
    if (!active || locked || !totpIds.length) return;
    const elapsed = (Date.now() - fetchedAt.current) / 1000;
    const anyExpired = totpIds.some((id) => !codes[id] || codes[id].remaining - elapsed <= 0);
    if (!anyExpired) return;
    fetchedAt.current = Date.now();
    void vaultTotp(totpIds).then(setCodes).catch((error) => { if (/bloqueada/i.test(String(error))) void refresh(); });
  }, [tick, active, locked, totpIds.join("|")]);

  const lock = async () => { await vaultLock().catch(() => {}); setCodes({}); setRevealed({}); await refresh(); };

  /** Runs an action that needs the vault open; a lock that closed meanwhile asks for the PIN first. */
  const withSecret = async <T,>(run: () => Promise<T>): Promise<T | undefined> => {
    try { return await run(); } catch (error) {
      if (/bloqueada/i.test(String(error))) {
        await refresh();
        notify(t("La bóveda se bloqueó: desbloquéala para seguir"), "info");
        return undefined;
      }
      notify(errorText(error), "error");
      return undefined;
    }
  };

  const copy = async (text: string, what: string, secret: boolean) => {
    try {
      await navigator.clipboard.writeText(text);
      notify(secret ? t("{what} copiado: se borra del portapapeles en 30 s", { what }) : t("{what} copiado", { what }), "done");
      if (secret) setTimeout(() => {
        void navigator.clipboard.readText().then((now) => { if (now === text) void navigator.clipboard.writeText(""); }).catch(() => { void navigator.clipboard.writeText(""); });
      }, CLEAR_CLIPBOARD_MS);
    } catch (error) { notify(errorText(error), "error"); }
  };
  const copySecret = async (item: UserVaultItem) => {
    const value = await withSecret(() => vaultReveal(item.id));
    if (value !== undefined) await copy(value, t(item.kind === "login" ? "Contraseña" : item.kind === "apiKey" ? "Clave" : "Nota"), true);
  };
  const toggleReveal = async (item: UserVaultItem) => {
    if (revealed[item.id] !== undefined) { setRevealed(({ [item.id]: _, ...rest }) => rest); return; }
    const value = await withSecret(() => vaultReveal(item.id));
    if (value === undefined) return;
    setRevealed((r) => ({ ...r, [item.id]: value }));
    setTimeout(() => setRevealed(({ [item.id]: _, ...rest }) => rest), REVEAL_MS);
  };
  const useAsEnv = async (item: UserVaultItem) => {
    const name = item.envName || suggestEnvName(item.name);
    if (!name) { notify(t("Ponle un nombre de variable en Editar"), "error"); return; }
    const value = await withSecret(() => vaultReveal(item.id));
    if (value === undefined) return;
    try {
      await envSecretSet(workspaceId, name, value);
      rememberSecrets(workspaceId, { [name]: value });
      const store = useAgentPilotStore.getState();
      const vars = (store.env[workspaceId] ?? []).filter((v) => v.name.toUpperCase() !== name.toUpperCase());
      store.setEnv(workspaceId, [...vars, { name, secret: true }]);
      notify(t("{name} llegará como variable secreta a las terminales nuevas de este espacio", { name }), "done");
    } catch (error) { notify(errorText(error), "error"); }
  };
  const remove = (item: UserVaultItem) => dialogs.confirm({
    title: t("¿Eliminar «{name}»?", { name: item.name }),
    body: t("Se borra de la bóveda y del Administrador de credenciales de Windows. No se puede deshacer."),
    confirm: t("Eliminar"), danger: true,
    run: async () => { await withSecret(() => vaultDelete(item.id)); await refresh(); },
  });
  const edit = (item: UserVaultItem) => setEditing({ id: item.id, kind: item.kind, name: item.name, url: item.url, username: item.username, envName: item.envName });
  const create = (kind: VaultKind) => setEditing({ kind, name: "", url: "", username: "", envName: "", secret: kind === "login" ? "" : undefined });

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (items ?? []).filter((i) => (filter === "all" || i.kind === filter) && (!q || searchText(i).includes(q)));
  }, [items, filter, query]);
  const elapsed = (Date.now() - fetchedAt.current) / 1000;

  if (settings && status && !locked) return <div className="wbv"><VaultSettings status={status} onClose={() => setSettings(false)} onChanged={refresh} notify={notify} /></div>;

  if (editing) return <div className="wbv"><VaultEditor draft={editing} onCancel={() => setEditing(null)} onSaved={async (item) => {
    setEditing(null);
    notify(t("«{name}» guardado", { name: item.name }), "done");
    fetchedAt.current = 0;
    await refresh();
  }} onLocked={refresh} />{dialogs.element}</div>;

  return <div className="wbv">
    <div className="wb-toolbar">
      <span className="wb-toolbar-title">{t("Bóveda")}</span>
      {!locked && <>
        <button type="button" className="wb-icon-btn" title={t("Bloquear ahora")} aria-label={t("Bloquear ahora")} onClick={() => void lock()}><LockOpen size={15} /></button>
        <button type="button" className="wb-icon-btn" title={t("Opciones de la bóveda")} aria-label={t("Opciones de la bóveda")} onClick={() => setSettings(true)}><Settings2 size={15} /></button>
        <button type="button" className="wb-icon-btn" title={t("Actualizar")} aria-label={t("Actualizar")} onClick={() => void refresh()}><RefreshCw size={15} /></button>
      </>}
      <AddButton onPick={create} disabled={locked} />
    </div>
    {!status ? <p className="wb-empty"><span className="wb-spinner" style={{ width: 14, height: 14 }} />{t("Cargando…")}</p>
      : locked ? <VaultLockScreen status={status} count={items?.length ?? 0} onOpened={() => { fetchedAt.current = 0; void refresh(); }} onReset={refresh} notify={notify} />
      : <>
      <div className="wbv-search">
        <Search size={14} />
        <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t("Buscar en la bóveda")} aria-label={t("Buscar en la bóveda")} />
      </div>
      <div className="wb-subtabs wbv-filters" role="tablist">
        {(["all", "login", "apiKey", "note"] as Filter[]).map((f) => <button key={f} type="button" role="tab" aria-selected={filter === f} onClick={() => setFilter(f)}>
          {f === "all" ? t("Todo") : t(f === "login" ? "Cuentas" : f === "apiKey" ? "Claves" : "Notas")}
          <span className="wb-count">{(items ?? []).filter((i) => f === "all" || i.kind === f).length}</span>
        </button>)}
      </div>
      <div className="wbv-list">
        {items === null ? <p className="wb-empty"><span className="wb-spinner" style={{ width: 14, height: 14 }} />{t("Cargando…")}</p>
          : !items.length ? <div className="wb-empty-state">
            <ShieldCheck size={28} strokeWidth={1.4} />
            <p>{t("Guarda aquí tus inicios de sesión con su código 2FA, tus claves API y notas privadas.")}</p>
            <small>{t("Los secretos van al Administrador de credenciales de Windows, nunca a un archivo, y los bots no pueden leerlos.")}</small>
            <div className="wbv-add-row">
              <button type="button" className="wb-mini" onClick={() => create("login")}><UserRound size={14} />{t("Inicio de sesión")}</button>
              <button type="button" className="wb-mini" onClick={() => create("apiKey")}><KeyRound size={14} />{t("Clave API")}</button>
              <button type="button" className="wb-mini" onClick={() => create("note")}><NotebookText size={14} />{t("Nota segura")}</button>
            </div>
          </div>
          : !shown.length ? <p className="wb-empty">{t("Nada coincide con «{q}»", { q: query })}</p>
          : shown.map((item) => {
            const code = codes[item.id];
            const left = code ? Math.max(0, Math.ceil(code.remaining - elapsed)) : 0;
            const site = openableUrl(item.url);
            const icon = item.kind === "login" && site ? faviconOf(site) : null;
            return <div key={item.id} className={`wbv-item is-${item.kind}`} onContextMenu={(e) => { e.preventDefault(); setMenu({ item, at: { x: e.clientX, y: e.clientY } }); }}>
              <span className="wbv-kind" aria-label={t(KIND_LABEL[item.kind])}>{icon ? <VaultSiteIcon key={icon} src={icon} /> : KIND_ICON[item.kind]}</span>
              <div className="wbv-main">
                <span className="wbv-name">{item.name}</span>
                <span className="wbv-sub">{item.kind === "login" ? [item.username, siteOf(item.url)].filter(Boolean).join(" · ") : item.kind === "apiKey" ? [siteOf(item.url), item.envName].filter(Boolean).join(" · ") : t("Nota segura")}</span>
                {revealed[item.id] !== undefined && <code className="wbv-secret">{revealed[item.id]}</code>}
              </div>
              <div className="wbv-actions">
                {item.hasTotp && code && <button type="button" className="wbv-code" title={t("Copiar código 2FA")} onClick={() => void copy(code.code, t("Código"), false)}>
                  <span>{formatCode(code.code)}</span>
                  <svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="8" className="wbv-ring-bg" /><circle cx="10" cy="10" r="8" className={`wbv-ring${left <= 5 ? " is-ending" : ""}`} style={{ strokeDashoffset: 50.27 * (1 - left / 30) }} /></svg>
                </button>}
                {item.kind === "login" && item.username && <button type="button" className="wb-icon-btn" title={t("Copiar usuario")} aria-label={t("Copiar usuario")} onClick={() => void copy(item.username, t("Usuario"), false)}><UserRound size={14} /></button>}
                {item.hasSecret && <button type="button" className="wb-icon-btn" title={t(item.kind === "login" ? "Copiar contraseña" : item.kind === "apiKey" ? "Copiar clave" : "Copiar nota")} aria-label={t(item.kind === "login" ? "Copiar contraseña" : item.kind === "apiKey" ? "Copiar clave" : "Copiar nota")} onClick={() => void copySecret(item)}><Copy size={14} /></button>}
                {item.hasSecret && <button type="button" className="wb-icon-btn" title={t(revealed[item.id] !== undefined ? "Ocultar" : "Mostrar")} aria-label={t(revealed[item.id] !== undefined ? "Ocultar" : "Mostrar")} onClick={() => void toggleReveal(item)}>{revealed[item.id] !== undefined ? <EyeOff size={14} /> : <Eye size={14} />}</button>}
                {site && <button type="button" className="wb-icon-btn" title={t("Abrir {site}", { site: siteOf(item.url) })} aria-label={t("Abrir {site}", { site: siteOf(item.url) })} onClick={() => void openExternalUrl(site)}><ExternalLink size={14} /></button>}
                <button type="button" className="wb-icon-btn" title={t("Más")} aria-label={t("Más")} onClick={(e) => { const r = (e.currentTarget as HTMLElement).getBoundingClientRect(); setMenu({ item, at: { x: r.left, y: r.bottom } }); }}><MoreHorizontal size={14} /></button>
              </div>
            </div>;
          })}
      </div>
      <p className="wbv-foot"><Lock size={12} />{t("Se bloquea sola tras {n} min sin usarla.", { n: status.minutes })}</p>
    </>}
    {menu && <ContextMenu at={menu.at} onClose={() => setMenu(null)} items={([
      { label: t("Editar"), icon: <Pencil size={14} />, run: () => edit(menu.item) },
      menu.item.kind === "apiKey" ? { label: t("Usar como variable en este espacio"), icon: <Terminal size={14} />, hint: menu.item.envName || suggestEnvName(menu.item.name), run: () => void useAsEnv(menu.item) } : null,
      menu.item.kind === "login" && menu.item.hasTotp && codes[menu.item.id] ? { label: t("Copiar código 2FA"), icon: <ShieldCheck size={14} />, run: () => void copy(codes[menu.item.id].code, t("Código"), false) } : null,
      { separator: true, label: "" },
      { label: t("Eliminar"), icon: <Trash2 size={14} />, danger: true, run: () => remove(menu.item) },
    ] as (MenuItem | null)[]).filter((i): i is MenuItem => !!i)} />}
    {dialogs.element}
  </div>;
}

function AddButton({ onPick, disabled }: { onPick: (kind: VaultKind) => void; disabled: boolean }) {
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  return <>
    <button type="button" className="wb-icon-btn" disabled={disabled} title={t("Añadir")} aria-label={t("Añadir a la bóveda")}
      onClick={(e) => { const r = (e.currentTarget as HTMLElement).getBoundingClientRect(); setAt({ x: r.right - 200, y: r.bottom + 4 }); }}><Plus size={16} /></button>
    {at && <ContextMenu at={at} onClose={() => setAt(null)} items={(["login", "apiKey", "note"] as VaultKind[]).map((kind) => ({ label: t(KIND_LABEL[kind]), icon: KIND_ICON[kind], run: () => onPick(kind) }))} />}
  </>;
}

/** Create or edit one item. Secrets left empty while editing keep what is saved. */
function VaultEditor({ draft, onCancel, onSaved, onLocked }: { draft: UserVaultInput; onCancel: () => void; onSaved: (item: UserVaultItem) => void; onLocked: () => void }) {
  const [form, setForm] = useState<UserVaultInput>(draft);
  const [secret, setSecret] = useState("");
  const [showSecret, setShowSecret] = useState(false);
  const [totp, setTotp] = useState("");
  const [removeTotp, setRemoveTotp] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const editingExisting = !!draft.id;
  const set = (patch: Partial<UserVaultInput>) => { setError(""); setForm((f) => ({ ...f, ...patch })); };
  const save = async () => {
    setBusy(true); setError("");
    try {
      const input: UserVaultInput = {
        ...form,
        envName: form.kind === "apiKey" ? (form.envName.trim() || suggestEnvName(form.name)) : "",
        secret: secret ? secret : editingExisting ? undefined : form.kind === "login" ? undefined : "",
        totp: form.kind !== "login" ? undefined : removeTotp ? "" : totp.trim() ? totp.trim() : undefined,
      };
      if (!editingExisting && form.kind !== "login" && !secret) { setError(form.kind === "apiKey" ? t("Falta la clave") : t("Falta el texto de la nota")); return; }
      onSaved(await vaultSave(input));
    } catch (e) {
      if (/bloqueada/i.test(String(e))) { onLocked(); onCancel(); return; }
      setError(t(errorText(e)));
    } finally { setBusy(false); }
  };
  const secretLabel = form.kind === "login" ? t("Contraseña") : form.kind === "apiKey" ? t("Clave") : t("Nota");
  return <form className="wbv-editor" onSubmit={(e) => { e.preventDefault(); void save(); }}>
    <div className="wb-toolbar">
      <button type="button" className="wb-icon-btn" title={t("Volver")} aria-label={t("Volver")} onClick={onCancel}><ArrowLeft size={15} /></button>
      <span className="wb-toolbar-title">{editingExisting ? t("Editar") : t(KIND_LABEL[form.kind])}</span>
    </div>
    <div className="wbv-fields">
      <label className="wb-field"><span>{t("Nombre")}</span>
        <input autoFocus value={form.name} onChange={(e) => set({ name: e.target.value })} placeholder={form.kind === "login" ? "GitHub" : form.kind === "apiKey" ? "OpenAI" : t("Códigos de recuperación")} /></label>
      {form.kind !== "note" && <label className="wb-field"><span>{form.kind === "login" ? t("Sitio web") : t("Servicio o URL (opcional)")}</span>
        <input value={form.url} onChange={(e) => set({ url: e.target.value })} placeholder={form.kind === "login" ? "github.com" : "platform.openai.com"} spellCheck={false} /></label>}
      {form.kind === "login" && <label className="wb-field"><span>{t("Usuario o correo")}</span>
        <input value={form.username} onChange={(e) => set({ username: e.target.value })} autoComplete="off" spellCheck={false} /></label>}
      <label className="wb-field"><span>{secretLabel}{editingExisting && <small> · {t("vacío = conservar la guardada")}</small>}</span>
        {form.kind === "note"
          ? <textarea rows={7} value={secret} onChange={(e) => { setError(""); setSecret(e.target.value); }} placeholder={editingExisting ? t("Escribe para reemplazar la nota") : ""} />
          : <span className="wbv-secret-field">
            <input type={showSecret ? "text" : "password"} value={secret} onChange={(e) => { setError(""); setSecret(e.target.value); }} autoComplete="new-password" spellCheck={false} />
            <button type="button" className="wb-icon-btn" title={t(showSecret ? "Ocultar" : "Mostrar")} aria-label={t(showSecret ? "Ocultar" : "Mostrar")} onClick={() => setShowSecret(!showSecret)}>{showSecret ? <EyeOff size={14} /> : <Eye size={14} />}</button>
            {form.kind === "login" && <button type="button" className="wb-icon-btn" title={t("Generar una contraseña segura")} aria-label={t("Generar una contraseña segura")} onClick={() => { setSecret(generatePassword()); setShowSecret(true); }}><Wand2 size={14} /></button>}
          </span>}
      </label>
      {form.kind === "apiKey" && <label className="wb-field"><span>{t("Nombre como variable de entorno")}</span>
        <input value={form.envName} onChange={(e) => set({ envName: e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, "_") })} placeholder={suggestEnvName(form.name) || "OPENAI_API_KEY"} spellCheck={false} /></label>}
      {form.kind === "login" && <label className="wb-field"><span>{t("Código 2FA (opcional)")}{editingExisting && <small> · {t("vacío = conservar el guardado")}</small>}</span>
        <input value={totp} onChange={(e) => { setError(""); setTotp(e.target.value); setRemoveTotp(false); }} placeholder={t("Clave de configuración o enlace otpauth://")} spellCheck={false} autoComplete="off" />
        <small className="wbv-help">{t("Al activar la verificación en dos pasos, el sitio muestra un QR y debajo una clave «para introducir manualmente»: pégala aquí. Maquina mostrará el código de 6 cifras.")}</small>
        {editingExisting && <span className="wb-check"><input type="checkbox" checked={removeTotp} onChange={(e) => { setRemoveTotp(e.target.checked); if (e.target.checked) setTotp(""); }} />{t("Quitar el 2FA guardado")}</span>}
      </label>}
      {error && <p className="wb-hint is-warn" role="alert">{error}</p>}
    </div>
    <div className="wbv-editor-actions">
      <button type="button" className="wb-mini" onClick={onCancel}>{t("Cancelar")}</button>
      <button type="submit" className="wb-pill" disabled={busy || !form.name.trim()}>{busy ? t("Guardando…") : t("Guardar")}</button>
    </div>
  </form>;
}
