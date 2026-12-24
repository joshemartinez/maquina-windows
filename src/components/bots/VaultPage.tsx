/** Secrets stay in the system credential store; only safe metadata is displayed here. */
import { t } from "../../lib/i18n";
import { askConfirm } from "../ui/ask";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, CreditCard, ExternalLink, Globe, KeyRound, Loader2, LockKeyhole, PlugZap, Plus, ShieldCheck, Trash2, Unplug, X } from "lucide-react";
import { Field, TextInput } from "../ui/kit";
import { team, type VaultItem, type WalletProvider, type WalletConnection } from "../../lib/team";
import { toast } from "../../lib/toast";
import { openExternalUrl } from "../../lib/tauriBridge";
import "./vault.css";

const errText = (e: unknown) => String(e).replace(/^Error:\s*/, "");
const wallets = {
  link: { label: "Link", url: "https://app.link.com/", icon: "/payment-icons/link.png" },
  shop_pay: { label: "Shop Pay", url: "https://shop.app/", icon: "/payment-icons/shop-pay.png" },
} as const;
const walletFor = (kind: VaultItem["kind"]) => kind === "link" || kind === "shop_pay" ? wallets[kind] : undefined;
const manageWallet = (url: string) => void openExternalUrl(url).catch(e => toast(errText(e), "error"));
const isWallet = (kind: VaultItem["kind"]): kind is WalletProvider => kind === "link" || kind === "shop_pay";

function VaultRow({ item, onDeleted, connection, onConnect, onDisconnect }: { item: VaultItem; onDeleted: () => void; connection?: WalletConnection; onConnect: (provider: WalletProvider) => void; onDisconnect: (provider: WalletProvider) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const isCard = item.kind === "card";
  const wallet = walletFor(item.kind);
  const connected = connection?.status === "connected" && connection.email?.toLowerCase() === item.username.toLowerCase();
  const fallback = isCard ? "Tarjeta •••• " + item.last4 : item.host;
  const remove = async () => {
    if (!(await askConfirm({ title: t("¿Borrar «{name}» de la bóveda?", { name: item.name }), confirm: t("Borrar"), danger: true }))) return;
    setBusy(true);
    try {
      if (connected && isWallet(item.kind)) await onDisconnect(item.kind);
      await team.vaultDelete(item.id);
      onDeleted();
      toast("«" + item.name + "» borrada de la bóveda");
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <li className="vault-row">
      <span className="vault-item-icon" aria-hidden="true">{wallet ? <img className="vault-wallet-icon" src={wallet.icon} alt="" /> : isCard ? <CreditCard /> : <Globe />}</span>
      <div className="vault-item-copy">
        <p className="vault-item-name">{item.name || fallback}</p>
        <p className="vault-item-meta">
          {wallet ? wallet.label + " · " + item.username : isCard ? "•••• " + item.last4 + " · " + item.username + " · vence " + item.expiry : (item.name && item.name !== item.host ? item.host + " · " : "") + item.username}
        </p>
        {wallet && <p className={"vault-item-status" + (connected ? " vault-connected" : "")}>{connected ? "Conectada · aprobación en cada compra" : "Sin conectar"}</p>}
      </div>
      {item.kind === "login" && item.hasTotp && <span className="vault-badge" title="Con autenticación de dos factores guardada"><ShieldCheck size={12} /> 2FA</span>}
      {wallet && <button type="button" className="vault-icon-button" aria-label={"Gestionar cuenta de " + wallet.label} title={"Gestionar en " + wallet.label} onClick={() => manageWallet(wallet.url)}><ExternalLink size={15} /></button>}
      {wallet && isWallet(item.kind) && <button type="button" className="vault-icon-button" disabled={busy} aria-label={(connected ? "Desconectar " : "Conectar ") + wallet.label} title={connected ? "Desconectar autorización" : "Conectar cuenta"} onClick={() => { if (!isWallet(item.kind)) return; if (connected) { setBusy(true); void onDisconnect(item.kind).catch(e => toast(errText(e), "error")).finally(() => setBusy(false)); } else onConnect(item.kind); }}>{connected ? <Unplug size={15} /> : <PlugZap size={15} />}</button>}
      <button type="button" aria-label={"Borrar " + item.name} disabled={busy} onClick={() => void remove()} className="vault-icon-button vault-delete" title="Borrar">
        {busy ? <Loader2 className="vault-spin" size={15} /> : <Trash2 size={15} />}
      </button>
    </li>
  );
}

export function VaultPage() {
  const [items, setItems] = useState<VaultItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [editing, setEditing] = useState(false);
  const [kind, setKind] = useState<VaultItem["kind"]>("login");
  const [connections, setConnections] = useState<Partial<Record<WalletProvider, WalletConnection>>>({});
  const [walletErrors, setWalletErrors] = useState<Partial<Record<WalletProvider, string>>>({});
  const [host, setHost] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [totp, setTotp] = useState("");
  const [name, setName] = useState("");
  const [holder, setHolder] = useState("");
  const [cardNumber, setCardNumber] = useState("");
  const [expiry, setExpiry] = useState("");
  const [cvc, setCvc] = useState("");
  const [busy, setBusy] = useState(false);
  const addRef = useRef<HTMLButtonElement>(null);
  const firstField = useRef<HTMLInputElement>(null);
  const wasEditing = useRef(false);

  const refresh = useCallback(() => {
    setLoading(true);
    setLoadError(false);
    team.vaultList().then(setItems).catch(() => setLoadError(true)).finally(() => setLoading(false));
  }, []);
  useEffect(refresh, [refresh]);
  const acceptConnection = useCallback((provider: WalletProvider, connection: WalletConnection) => {
    setConnections(previous => ({ ...previous, [provider]: connection }));
    setWalletErrors(previous => ({ ...previous, [provider]: undefined }));
    if (connection.status === "connected") refresh();
  }, [refresh]);
  useEffect(() => {
    let active = true;
    for (const provider of ["link", "shop_pay"] as const) {
      team.walletStatus(provider).then(value => { if (active) acceptConnection(provider, value); }).catch(e => { if (active) setWalletErrors(previous => ({ ...previous, [provider]: errText(e) })); });
    }
    return () => { active = false; };
  }, [acceptConnection]);
  useEffect(() => {
    let active = true;
    const timers: ReturnType<typeof setTimeout>[] = [];
    for (const provider of ["link", "shop_pay"] as const) {
      const connection = connections[provider];
      if (connection?.status !== "pending") continue;
      const poll = async () => {
        if (!active) return;
        if (connection.expiresAt && Date.now() >= connection.expiresAt) {
          setConnections(previous => ({ ...previous, [provider]: { ...connection, status: "disconnected", code: null, verificationUrl: null } }));
          setWalletErrors(previous => ({ ...previous, [provider]: "El código caducó. Vuelve a conectar la cuenta." }));
          return;
        }
        try { const value = await team.walletStatus(provider, true); if (active) acceptConnection(provider, value); }
        catch (e) {
          if (!active) return;
          const message = errText(e);
          setWalletErrors(previous => ({ ...previous, [provider]: message }));
          if (/expired|denied|declined|caduc/i.test(message)) setConnections(previous => ({ ...previous, [provider]: { ...connection, status: "disconnected", code: null, verificationUrl: null } }));
          else timers.push(setTimeout(poll, Math.max(5, connection.interval) * 1000));
        }
      };
      timers.push(setTimeout(poll, Math.max(5, connection.interval) * 1000));
    }
    return () => { active = false; timers.forEach(clearTimeout); };
  }, [connections, acceptConnection]);
  const disconnectWallet = async (provider: WalletProvider) => {
    await team.walletDisconnect(provider);
    acceptConnection(provider, { provider, status: "disconnected", email: null, verificationUrl: null, code: null, expiresAt: null, interval: 5 });
  };
  useEffect(() => {
    if (editing) firstField.current?.focus();
    else if (wasEditing.current) addRef.current?.focus();
    wasEditing.current = editing;
  }, [editing, kind]);

  const close = () => setEditing(false);
  const loginReady = !!host.trim() && !!username.trim() && !!password;
  const cardReady = !!holder.trim() && !!cardNumber.trim() && !!expiry.trim() && !!cvc.trim();
  const wallet = walletFor(kind);
  const connection = isWallet(kind) ? connections[kind] : undefined;
  const walletError = isWallet(kind) ? walletErrors[kind] : undefined;
  const ready = !!wallet || (kind === "login" ? loginReady : cardReady);
  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || !ready) return;
    setBusy(true);
    try {
      if (kind === "link" || kind === "shop_pay") {
        if (connection?.status === "connected") { close(); return; }
        setWalletErrors(previous => ({ ...previous, [kind]: undefined }));
        const value = connection?.status === "pending" ? await team.walletStatus(kind, true) : await team.walletConnect(kind);
        acceptConnection(kind, value);
        if (value.status === "pending" && value.verificationUrl && connection?.status !== "pending") {
          try { await openExternalUrl(value.verificationUrl); }
          catch { setWalletErrors(previous => ({ ...previous, [kind]: "No se pudo abrir el navegador. Usa «Abrir autorización» para continuar." })); }
        }
        return;
      } else if (kind === "login") {
        await team.vaultSave(name, host, username, password, totp);
        setHost(""); setUsername(""); setPassword(""); setTotp("");
        toast("Credenciales de " + host.trim() + " guardadas");
      } else {
        await team.vaultSaveCard(name, holder, cardNumber, expiry, cvc);
        setHolder(""); setCardNumber(""); setExpiry(""); setCvc("");
        toast("Tarjeta guardada en la bóveda");
      }
      setName("");
      close();
      refresh();
    } catch (e) {
      if (isWallet(kind)) setWalletErrors(previous => ({ ...previous, [kind]: errText(e) }));
      else toast(errText(e), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="vault-page">
      <div className="vault-content">
        <header className="vault-header">
          <div className="vault-heading">
            <span className="vault-heading-icon" aria-hidden="true"><LockKeyhole size={23} strokeWidth={1.5} /></span>
            <div><h1>Bóveda</h1><p>Tus accesos, tarjetas y cuentas de pago.</p></div>
          </div>
          <button ref={addRef} type="button" className="vault-button vault-primary" aria-expanded={editing} aria-controls="vault-composer" disabled={editing} onClick={() => setEditing(true)}><Plus size={15} /> Añadir</button>
        </header>

        {editing && (
          <form id="vault-composer" className="vault-composer" onSubmit={save} onKeyDown={event => { if (event.key === "Escape" && !busy) { event.stopPropagation(); close(); } }} aria-label="Añadir a la bóveda">
            <div className="vault-composer-heading"><h2>Añadir a la bóveda</h2><button type="button" className="vault-icon-button" aria-label="Cerrar formulario" disabled={busy} onClick={close}><X size={16} /></button></div>
            <div className="vault-kind" role="group" aria-label="Tipo de elemento">
              <button type="button" aria-pressed={kind === "login"} disabled={busy} onClick={() => setKind("login")}><KeyRound size={14} /> Inicio de sesión</button>
              <button type="button" aria-pressed={kind === "card"} disabled={busy} onClick={() => setKind("card")}><CreditCard size={14} /> Tarjeta</button>
              <button type="button" aria-pressed={kind === "link"} disabled={busy} onClick={() => setKind("link")}><img className="vault-wallet-icon" src={wallets.link.icon} alt="" /> Link</button>
              <button type="button" aria-pressed={kind === "shop_pay"} disabled={busy} onClick={() => setKind("shop_pay")}><img className="vault-wallet-icon" src={wallets.shop_pay.icon} alt="" /> Shop Pay</button>
            </div>
            {wallet && <div className="vault-wallet-info" id="vault-wallet-help"><img className="vault-wallet-icon" src={wallet.icon} alt="" /><div><h3>{connection?.status === "connected" ? "Cuenta conectada a " : "Conecta tu cuenta de "}{wallet.label}</h3><p>Autoriza a Maquina directamente con {wallet.label}. Después, tus bots podrán solicitar pagos y tú aprobarás cada compra.</p><p>La primera conexión prepara el conector oficial y requiere Node.js 22 o posterior. Las tarjetas y la contraseña permanecen con el proveedor. Link requiere una cuenta elegible de Estados Unidos o Canadá.</p><button type="button" className="vault-wallet-link" onClick={() => manageWallet(wallet.url)}>Gestionar en {wallet.label}<ExternalLink size={12} aria-hidden="true" /></button></div></div>}
            {wallet && <div className="vault-wallet-session" aria-live="polite">
              {connection?.status === "pending" ? <><h3>Termina la autorización en {wallet.label}</h3><p>Comprueba que la página muestra Maquina e introduce este código si te lo solicita.</p><code className="vault-device-code">{connection.code}</code><p>Maquina está esperando la confirmación del proveedor. Puedes cerrar este formulario y volver después.</p>{connection.verificationUrl && <button type="button" className="vault-button vault-secondary" onClick={() => manageWallet(connection.verificationUrl!)}><ExternalLink size={14} /> Abrir autorización</button>}</>
                : connection?.status === "connected" ? <><p className="vault-connected"><ShieldCheck size={15} /> Conectada</p><p>{connection.email}</p><p>La autorización está guardada de forma segura en este dispositivo. El proveedor decide la disponibilidad de cada método de pago.</p></>
                : <p>Al pulsar Conectar se abrirá la autorización oficial. Tu correo se obtiene del proveedor cuando termine el inicio de sesión.</p>}
              {walletError && <p className="vault-wallet-error" role="alert">{walletError}</p>}
            </div>}
            <fieldset className="vault-fields" disabled={busy}>
              {wallet ? null : kind === "login" ? <>
                <Field label="Sitio"><TextInput ref={firstField} value={host} onChange={e => setHost(e.target.value)} placeholder="github.com" autoCapitalize="none" spellCheck={false} required /></Field>
                <Field label="Usuario"><TextInput value={username} onChange={e => setUsername(e.target.value)} placeholder="tu@correo.com" autoComplete="off" autoCapitalize="none" spellCheck={false} required /></Field>
                <Field label="Contraseña"><TextInput type="password" value={password} onChange={e => setPassword(e.target.value)} placeholder="••••••••" autoComplete="new-password" required /></Field>
                <Field label="Secreto 2FA (opcional)" hint="La clave de configuración de tu autenticador."><TextInput type="password" value={totp} onChange={e => setTotp(e.target.value)} placeholder="Clave de configuración" autoComplete="off" spellCheck={false} /></Field>
              </> : <>
                <Field label="Titular"><TextInput ref={firstField} value={holder} onChange={e => setHolder(e.target.value)} placeholder="Como figura en la tarjeta" autoComplete="off" required /></Field>
                <Field label="Número de tarjeta"><TextInput value={cardNumber} onChange={e => setCardNumber(e.target.value)} placeholder="0000 0000 0000 0000" inputMode="numeric" autoComplete="off" required /></Field>
                <Field label="Vencimiento"><TextInput value={expiry} onChange={e => setExpiry(e.target.value)} placeholder="MM/YY" inputMode="numeric" autoComplete="off" required /></Field>
                <Field label="Código de seguridad"><TextInput type="password" value={cvc} onChange={e => setCvc(e.target.value)} placeholder="CVC" inputMode="numeric" maxLength={4} autoComplete="off" required /></Field>
              </>}
              {!wallet && <div className="vault-field-wide"><Field label="Nombre (opcional)"><TextInput value={name} onChange={e => setName(e.target.value)} placeholder={kind === "login" ? "Por ejemplo, cuenta de trabajo" : "Por ejemplo, tarjeta personal"} /></Field></div>}
            </fieldset>
            <div className="vault-form-footer"><span><LockKeyhole size={12} /> Guardado en tu dispositivo</span><div><button type="button" className="vault-button vault-secondary" disabled={busy} onClick={close}>{wallet && connection?.status === "pending" ? "Cerrar" : "Cancelar"}</button><button type="submit" disabled={busy || !ready} className="vault-button vault-primary">{busy ? <Loader2 size={14} className="vault-spin" /> : wallet ? <PlugZap size={14} /> : <LockKeyhole size={14} />}{busy ? wallet ? "Conectando…" : "Guardando…" : wallet ? connection?.status === "pending" ? "Comprobar conexión" : connection?.status === "connected" ? "Listo" : "Conectar " + wallet.label : kind === "login" ? "Guardar acceso" : "Guardar tarjeta"}</button></div></div>
          </form>
        )}

        <section className="vault-collection" aria-label="Elementos guardados" aria-busy={loading}>
          <div className="vault-section-heading"><h2>Elementos guardados <span>{items.length}</span></h2><span>Solo tú los gestionas</span></div>
          {loadError ? <div className="vault-empty" role="alert"><p>No pudimos cargar tu bóveda.</p><button type="button" className="vault-button vault-secondary" onClick={refresh}>Reintentar</button></div>
            : loading ? <div className="vault-loading" role="status"><Loader2 size={18} className="vault-spin" /> Cargando bóveda…</div>
            : items.length ? <ul className="vault-list">{items.map(item => <VaultRow key={item.id} item={item} onDeleted={refresh} connection={isWallet(item.kind) ? connections[item.kind] : undefined} onConnect={provider => { setKind(provider); setEditing(true); }} onDisconnect={disconnectWallet} />)}</ul>
            : <div className="vault-empty"><span className="vault-empty-icon" aria-hidden="true"><KeyRound size={25} strokeWidth={1.3} /></span><h3>Todo empieza con una llave</h3><p>Añade un acceso, una tarjeta o tu cuenta de Link o Shop Pay para tus compras en línea.</p>{!editing && <button type="button" className="vault-button vault-secondary" onClick={() => setEditing(true)}><Plus size={14} /> Añadir el primer elemento</button>}</div>}
        </section>

        <details className="vault-security"><summary><ShieldCheck size={15} /><span>Tus secretos son solo tuyos</span><ChevronDown size={14} /></summary><div><p>Las contraseñas, claves 2FA y datos de tarjeta se guardan en el Administrador de credenciales de Windows, fuera de los archivos de Maquina. El sistema los rellena directamente en la página: tus bots nunca ven los secretos.</p><p>Link y Shop Pay se conectan mediante sus autorizaciones oficiales. Los tokens se conservan en el almacén seguro del sistema. Los conectores usan archivos temporales privados para renovar la sesión; se eliminan al terminar. Las credenciales de pago pasan directamente al checkout del comercio y no al contexto del bot.</p><p>Cualquier pago requiere tu aprobación explícita. Borrar una cuenta conectada también desconecta su autorización local.</p></div></details>
      </div>
    </div>
  );
}
