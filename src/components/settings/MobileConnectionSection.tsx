import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Copy, QrCode, Smartphone } from "lucide-react";
import QRCode from "qrcode";
import { useEffect, useState } from "react";
import { isTauriEnvironment } from "../../lib/tauriBridge";
import { Block, Group, Row, smallButtonClass } from "./settingsUi";

type Device = { id: string; name: string; pairedAt: number };
type MobileStatus = {
  enabled: boolean;
  online: boolean;
  hasInvite: boolean;
  devices: Device[];
};
type Invitation = { link: string; expiresAt: number };

export function MobileConnectionSection() {
  const native = isTauriEnvironment();
  const [status, setStatus] = useState<MobileStatus>();
  const [invite, setInvite] = useState<(Invitation & { qr: string }) | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!native) return;
    let mounted = true;
    let removeListener: (() => void) | undefined;
    const refresh = async () => {
      try {
        const current = await invoke<MobileStatus>("mobile_status");
        if (!mounted) return;
        setStatus(current);
        if (!current.hasInvite) setInvite(null);
      } catch (e) {
        if (mounted) setError(String(e));
      }
    };
    void listen("mobile-connection-changed", () => void refresh()).then((unlisten) => {
      if (mounted) removeListener = unlisten;
      else unlisten();
    }).finally(() => { if (mounted) void refresh(); }).catch(() => {});
    window.addEventListener("focus", refresh);
    return () => { mounted = false; removeListener?.(); window.removeEventListener("focus", refresh); };
  }, [native]);

  useEffect(() => {
    if (!invite) return;
    const timer = window.setTimeout(() => setInvite(null), Math.max(0, invite.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [invite]);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try { await action(); } catch (e) { setError(String(e)); } finally { setBusy(false); }
  };

  const qrVisible = invite && status?.hasInvite && Date.now() < invite.expiresAt;
  const connectionLabel = status?.online ? "Conexión móvil en línea" : status?.enabled ? "Conectando por internet…" : "Conexión móvil desactivada";

  const generate = () => run(async () => {
    const next = await invoke<Invitation>("mobile_invite");
    const qr = await QRCode.toDataURL(next.link, { margin: 3, width: 288, errorCorrectionLevel: "M" });
    setStatus(await invoke<MobileStatus>("mobile_status"));
    setCopied(false);
    setInvite({ ...next, qr });
  });

  return (
    <Group title="App móvil" description="Usa los chats de Bots desde tu iPhone por internet. Deja Maquina abierta en la PC.">
      <Row label="Emparejar iPhone" icon={<Smartphone size={15} aria-hidden />} hint={connectionLabel}>
        <button type="button" className={smallButtonClass} disabled={!native || !status || busy} onClick={() => void generate()}>
          <QrCode size={14} aria-hidden />{qrVisible ? "Generar otro QR" : "Generar código QR"}
        </button>
      </Row>
      {qrVisible && (
        <Block className="flex flex-wrap items-center gap-4">
          <img src={invite.qr} width={172} height={172} className="rounded-lg bg-white" alt="Código QR para emparejar el iPhone" />
          <div className="max-w-64 space-y-2">
            <p>Abre Maquina en el iPhone y escanea el código. Caduca en cinco minutos y se usa una sola vez.</p>
            <div className="flex flex-wrap gap-2">
              <button type="button" className={smallButtonClass} disabled={busy} onClick={() => void run(async () => {
                await navigator.clipboard.writeText(invite.link);
                setCopied(true);
              })}><Copy size={14} aria-hidden />{copied ? "Enlace copiado" : "Copiar enlace de emparejamiento"}</button>
              <button type="button" className={smallButtonClass} disabled={busy} onClick={() => void run(async () => {
                await invoke("mobile_cancel_invite");
                setInvite(null);
              })}>Cancelar código QR</button>
            </div>
          </div>
        </Block>
      )}
      {status?.devices.map((device) => (
        <Row key={device.id} label="Dispositivo emparejado" hint={<span data-no-i18n>{device.name} · {new Date(device.pairedAt).toLocaleDateString()}</span>}>
          <button type="button" className={smallButtonClass} disabled={busy} onClick={() => void run(async () => {
            setStatus(await invoke<MobileStatus>("mobile_revoke", { id: device.id }));
          })}>Desvincular</button>
        </Row>
      ))}
      {status?.enabled && (
        <Row label="Acceso desde el iPhone">
          <button type="button" className={smallButtonClass} disabled={busy} onClick={() => void run(async () => {
            setStatus(await invoke<MobileStatus>("mobile_disable"));
            setInvite(null);
          })}>Desactivar conexión móvil</button>
        </Row>
      )}
      {error && <Block><p role="alert" className="text-red-400">{error}</p></Block>}
    </Group>
  );
}
