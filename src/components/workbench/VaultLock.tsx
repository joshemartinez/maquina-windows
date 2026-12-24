import { useEffect, useRef, useState } from "react";
import { ArrowLeft, KeyRound, Lock, ShieldCheck, Trash2 } from "lucide-react";
import { t } from "../../lib/i18n";
import { vaultChangeSecret, vaultReset, vaultSetMinutes, vaultSetup, vaultUnlock, type LockKind, type VaultStatus } from "../../lib/userVault";

/** The vault's own PIN or password: create it, unlock with it, change it, or start over when it is forgotten. */

type Notify = (text: string, tone?: "info" | "error" | "done") => void;
const errorText = (error: unknown) => t(String(error).replace(/^Error:\s*/, ""));
const MINUTES = [1, 5, 15, 30, 60];

/** Only digits for a PIN (what the field accepts as it is typed). */
const clean = (kind: LockKind, value: string) => (kind === "pin" ? value.replace(/\D/g, "").slice(0, 12) : value);

function SecretInput({ kind, value, onChange, label, autoFocus }: { kind: LockKind; value: string; onChange: (v: string) => void; label: string; autoFocus?: boolean }) {
  return <input className={`wbv-pin${kind === "pin" ? " is-pin" : ""}`} type="password" value={value} autoFocus={autoFocus} aria-label={label} placeholder={label}
    inputMode={kind === "pin" ? "numeric" : "text"} autoComplete="new-password" spellCheck={false}
    onChange={(e) => onChange(clean(kind, e.target.value))} />;
}

function KindSwitch({ kind, onChange }: { kind: LockKind; onChange: (k: LockKind) => void }) {
  return <div className="wb-subtabs wbv-kind-switch" role="tablist">
    <button type="button" role="tab" aria-selected={kind === "pin"} onClick={() => onChange("pin")}>{t("PIN")}</button>
    <button type="button" role="tab" aria-selected={kind === "password"} onClick={() => onChange("password")}>{t("Contraseña")}</button>
  </div>;
}

/** Locked (or never set up): the PIN field, the countdown after too many tries, and the way out when it is forgotten. */
export function VaultLockScreen({ status, count, onOpened, onReset, notify }: { status: VaultStatus; count: number; onOpened: () => void; onReset: () => void; notify: Notify }) {
  const [kind, setKind] = useState<LockKind>(status.kind || "pin");
  const [secret, setSecret] = useState("");
  const [repeat, setRepeat] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [wait, setWait] = useState(status.retryIn);
  const [forgot, setForgot] = useState(false);
  const [confirmText, setConfirmText] = useState("");
  useEffect(() => setWait(status.retryIn), [status.retryIn]);
  useEffect(() => {
    if (wait <= 0) return;
    const timer = setTimeout(() => setWait((w) => w - 1), 1000);
    return () => clearTimeout(timer);
  }, [wait]);

  if (!status.configured) {
    const create = async () => {
      if (secret !== repeat) { setError(t(kind === "pin" ? "Los dos PIN no coinciden" : "Las dos contraseñas no coinciden")); return; }
      setBusy(true); setError("");
      try { await vaultSetup(kind, secret); notify(t(kind === "pin" ? "PIN creado: la bóveda está abierta" : "Contraseña creada: la bóveda está abierta"), "done"); onOpened(); }
      catch (e) { setError(errorText(e)); } finally { setBusy(false); }
    };
    return <form className="wbv-locked" onSubmit={(e) => { e.preventDefault(); void create(); }}>
      <ShieldCheck size={30} strokeWidth={1.5} />
      <p>{t("Protege tu bóveda")}</p>
      <small>{t("Elige un PIN o una contraseña. Lo pedirá para ver o copiar tus secretos y se bloqueará sola tras unos minutos sin uso.")}</small>
      <KindSwitch kind={kind} onChange={(k) => { setKind(k); setSecret(""); setRepeat(""); setError(""); }} />
      <SecretInput kind={kind} value={secret} onChange={(v) => { setSecret(v); setError(""); }} label={t(kind === "pin" ? "PIN (4 a 12 números)" : "Contraseña (6 caracteres o más)")} autoFocus />
      <SecretInput kind={kind} value={repeat} onChange={(v) => { setRepeat(v); setError(""); }} label={t(kind === "pin" ? "Repite el PIN" : "Repite la contraseña")} />
      {error && <span className="wbv-error" role="alert">{error}</span>}
      <button type="submit" className="wb-pill" disabled={busy || !secret || !repeat}><KeyRound size={15} />{busy ? t("Guardando…") : t(kind === "pin" ? "Crear PIN" : "Crear contraseña")}</button>
      <small>{t("Si lo olvidas no se puede recuperar: solo podrás borrar la bóveda y empezar de cero.")}</small>
    </form>;
  }

  if (forgot) {
    return <form className="wbv-locked" onSubmit={async (e) => {
      e.preventDefault();
      if (confirmText.trim().toUpperCase() !== "BORRAR") return;
      setBusy(true);
      try { await vaultReset(); notify(t("Bóveda borrada: crea un PIN nuevo"), "done"); setForgot(false); onReset(); }
      catch (err) { setError(errorText(err)); } finally { setBusy(false); }
    }}>
      <Trash2 size={28} strokeWidth={1.5} />
      <p>{t("¿Olvidaste el PIN?")}</p>
      <small>{t("No se puede recuperar: está guardado de forma que nadie, ni Maquina, puede leerlo. Puedes borrar la bóveda entera ({n} elementos) y empezar de cero.", { n: count })}</small>
      <input className="wbv-pin" value={confirmText} onChange={(e) => setConfirmText(e.target.value)} placeholder={t("Escribe BORRAR para confirmar")} aria-label={t("Escribe BORRAR para confirmar")} autoFocus />
      {error && <span className="wbv-error" role="alert">{error}</span>}
      <div className="wbv-add-row">
        <button type="button" className="wb-mini" onClick={() => { setForgot(false); setConfirmText(""); }}>{t("Cancelar")}</button>
        <button type="submit" className="wb-mini is-danger" disabled={busy || confirmText.trim().toUpperCase() !== "BORRAR"}><Trash2 size={14} />{t("Borrar la bóveda")}</button>
      </div>
    </form>;
  }

  const kindNow = status.kind || "pin";
  const unlock = async () => {
    setBusy(true); setError("");
    try {
      const ok = await vaultUnlock(secret);
      if (ok) { setSecret(""); onOpened(); return; }
      setSecret("");
      setError(t(kindNow === "pin" ? "PIN incorrecto" : "Contraseña incorrecta"));
      onReset();
    } catch (e) {
      const text = String(e);
      const seconds = /espera (\d+)/.exec(text);
      if (seconds) setWait(Number(seconds[1]));
      setError(errorText(e));
    } finally { setBusy(false); }
  };
  return <form className="wbv-locked" onSubmit={(e) => { e.preventDefault(); void unlock(); }}>
    <Lock size={30} strokeWidth={1.5} />
    <p>{t("La bóveda está bloqueada")}</p>
    {count > 0 && <small>{t("{n} elementos guardados", { n: count })}</small>}
    <SecretInput kind={kindNow} value={secret} onChange={(v) => { setSecret(v); setError(""); }} label={t(kindNow === "pin" ? "PIN" : "Contraseña")} autoFocus />
    {wait > 0 ? <span className="wbv-error" role="alert">{t("Demasiados intentos: espera {n} s", { n: wait })}</span> : error && <span className="wbv-error" role="alert">{error}</span>}
    <button type="submit" className="wb-pill" disabled={busy || !secret || wait > 0}>{busy ? t("Comprobando…") : t("Desbloquear")}</button>
    <button type="button" className="wbv-link" onClick={() => setForgot(true)}>{t(kindNow === "pin" ? "¿Olvidaste el PIN?" : "¿Olvidaste la contraseña?")}</button>
  </form>;
}

/** Options while the vault is open: change the PIN or password, and the minutes it stays open. */
export function VaultSettings({ status, onClose, onChanged, notify }: { status: VaultStatus; onClose: () => void; onChanged: () => void; notify: Notify }) {
  const [current, setCurrent] = useState("");
  const [kind, setKind] = useState<LockKind>(status.kind || "pin");
  const [secret, setSecret] = useState("");
  const [repeat, setRepeat] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const first = useRef<HTMLSelectElement>(null);
  const change = async () => {
    if (secret !== repeat) { setError(t(kind === "pin" ? "Los dos PIN no coinciden" : "Las dos contraseñas no coinciden")); return; }
    setBusy(true); setError("");
    try {
      await vaultChangeSecret(current, kind, secret);
      notify(t(kind === "pin" ? "PIN cambiado" : "Contraseña cambiada"), "done");
      setCurrent(""); setSecret(""); setRepeat("");
      onChanged();
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  return <div className="wbv-editor">
    <div className="wb-toolbar">
      <button type="button" className="wb-icon-btn" title={t("Volver")} aria-label={t("Volver")} onClick={onClose}><ArrowLeft size={15} /></button>
      <span className="wb-toolbar-title">{t("Opciones de la bóveda")}</span>
    </div>
    <div className="wbv-fields">
      <label className="wb-field"><span>{t("Bloquear sola tras")}</span>
        <select ref={first} className="wbv-select" value={status.minutes} onChange={async (e) => {
          try { await vaultSetMinutes(Number(e.target.value)); onChanged(); } catch (err) { notify(errorText(err), "error"); }
        }}>{MINUTES.map((m) => <option key={m} value={m}>{t(m === 1 ? "1 minuto sin uso" : "{n} minutos sin uso", { n: m })}</option>)}</select>
      </label>
      <form className="wbv-change" onSubmit={(e) => { e.preventDefault(); void change(); }}>
        <span className="wbv-section">{t(status.kind === "pin" ? "Cambiar el PIN" : "Cambiar la contraseña")}</span>
        <SecretInput kind={status.kind || "pin"} value={current} onChange={(v) => { setCurrent(v); setError(""); }} label={t(status.kind === "pin" ? "PIN actual" : "Contraseña actual")} />
        <KindSwitch kind={kind} onChange={(k) => { setKind(k); setSecret(""); setRepeat(""); setError(""); }} />
        <SecretInput kind={kind} value={secret} onChange={(v) => { setSecret(v); setError(""); }} label={t(kind === "pin" ? "PIN nuevo (4 a 12 números)" : "Contraseña nueva (6 caracteres o más)")} />
        <SecretInput kind={kind} value={repeat} onChange={(v) => { setRepeat(v); setError(""); }} label={t(kind === "pin" ? "Repite el PIN" : "Repite la contraseña")} />
        {error && <span className="wbv-error" role="alert">{error}</span>}
        <div className="wbv-editor-actions is-inline"><button type="submit" className="wb-pill" disabled={busy || !current || !secret || !repeat}>{busy ? t("Guardando…") : t("Cambiar")}</button></div>
      </form>
    </div>
  </div>;
}
