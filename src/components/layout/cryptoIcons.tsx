import { useId } from "react";
import { CRYPTO_ICON_DEFS, type WorkspaceCryptoIconId } from "../../lib/cryptoIconCatalog";

interface CryptoIconProps {
  className?: string;
}

export interface CryptoIconEntry {
  id: `crypto-${WorkspaceCryptoIconId}`;
  label: string;
  icon: ({ className }: CryptoIconProps) => React.JSX.Element;
}

function cryptoSvgClass(className?: string) {
  return `shrink-0 ${className ?? "h-3.5 w-3.5"}`;
}

function BtcIcon({ className }: CryptoIconProps) {
  return (
    <svg viewBox="0 0 32 32" className={cryptoSvgClass(className)} aria-hidden="true">
      <circle cx="16" cy="16" r="16" fill="#F7931A" />
      <path
        fill="#FFFFFF"
        fillRule="evenodd"
        clipRule="evenodd"
        d="M23.189 14.02c.314-2.096-1.283-3.223-3.465-3.975l.708-2.84-1.728-.43-.69 2.765c-.454-.114-.92-.22-1.385-.326l.695-2.783L15.596 6l-.708 2.839c-.376-.086-.746-.17-1.104-.26l.002-.009-2.384-.595-.46 1.846s1.283.294 1.256.312c.7.175.826.638.805 1.006l-.806 3.235c.048.012.11.03.18.057l-.183-.045-1.13 4.532c-.086.212-.303.531-.793.41.018.025-1.256-.313-1.256-.313l-.858 1.978 2.25.561c.418.105.828.215 1.231.318l-.715 2.872 1.727.43.708-2.84c.472.127.93.245 1.378.357l-.706 2.828 1.728.43.715-2.866c2.948.558 5.164.333 6.097-2.333.752-2.146-.037-3.385-1.588-4.192 1.13-.26 1.98-1.003 2.207-2.538zm-3.95 5.538c-.533 2.147-4.148.986-5.32.695l.95-3.805c1.172.293 4.929.872 4.37 3.11zm.535-5.569c-.487 1.953-3.495.96-4.47.717l.86-3.45c.975.243 4.118.696 3.61 2.733z"
      />
    </svg>
  );
}

function UsdtIcon({ className }: CryptoIconProps) {
  return (
    <svg viewBox="0 0 32 32" className={cryptoSvgClass(className)} aria-hidden="true">
      <circle cx="16" cy="16" r="16" fill="#26A17B" />
      <path
        fill="#FFFFFF"
        fillRule="evenodd"
        clipRule="evenodd"
        d="M17.922 17.383v-.002c-.11.008-.677.042-1.942.042-1.01 0-1.721-.03-1.971-.042v.003c-3.888-.171-6.79-.848-6.79-1.658 0-.809 2.902-1.486 6.79-1.66v2.644c.254.018.982.061 1.988.061 1.207 0 1.812-.05 1.925-.06v-2.643c3.88.173 6.775.85 6.775 1.658 0 .81-2.895 1.485-6.775 1.657m0-3.59v-2.366h5.414V7.819H8.595v3.608h5.414v2.365c-4.4.202-7.709 1.074-7.709 2.118 0 1.044 3.309 1.915 7.709 2.118v7.582h3.913v-7.584c4.393-.202 7.694-1.073 7.694-2.116 0-1.043-3.301-1.914-7.694-2.117"
      />
    </svg>
  );
}

function EthIcon({ className }: CryptoIconProps) {
  return (
    <svg viewBox="0 0 32 32" className={cryptoSvgClass(className)} aria-hidden="true">
      <circle cx="16" cy="16" r="16" fill="#627EEA" />
      <path fill="#FFFFFF" d="M16 4L8.5 16.22 16 12.87z" />
      <path fill="#FFFFFF" fillOpacity="0.62" d="M16 4v8.87l7.5 3.35z" />
      <path fill="#FFFFFF" fillOpacity="0.82" d="M8.5 16.22 16 20.57v-7.7z" />
      <path fill="#FFFFFF" fillOpacity="0.35" d="M16 20.57l7.5-4.35L16 12.87z" />
      <path fill="#FFFFFF" d="M16 27.99v-6.02L8.5 17.62z" />
      <path fill="#FFFFFF" fillOpacity="0.62" d="M16 21.97v6.02l7.5-10.37z" />
    </svg>
  );
}

function SolIcon({ className }: CryptoIconProps) {
  const gradId = useId();
  return (
    <svg viewBox="0 0 32 32" className={cryptoSvgClass(className)} aria-hidden="true">
      <defs>
        <linearGradient id={gradId} x1="7" y1="24" x2="25" y2="8" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#14F195" />
          <stop offset="52%" stopColor="#43B4CA" />
          <stop offset="100%" stopColor="#9945FF" />
        </linearGradient>
      </defs>
      <circle cx="16" cy="16" r="16" fill="#0F141E" />
      <path fill={`url(#${gradId})`} d="M9.8 8.8h15.4l-3 3.4H6.8z" />
      <path fill={`url(#${gradId})`} d="M6.8 14.3h15.4l3 3.4H9.8z" />
      <path fill={`url(#${gradId})`} d="M9.8 19.8h15.4l-3 3.4H6.8z" />
    </svg>
  );
}

function BnbIcon({ className }: CryptoIconProps) {
  return (
    <svg viewBox="0 0 32 32" className={cryptoSvgClass(className)} aria-hidden="true">
      <circle cx="16" cy="16" r="16" fill="#F3BA2F" />
      <path
        fill="#FFFFFF"
        d="M12.116 14.404L16 10.52l3.886 3.886 2.26-2.26L16 6l-6.144 6.144 2.26 2.26zM6 16l2.26-2.26L10.52 16l-2.26 2.26L6 16zm6.116 1.596L16 21.48l3.886-3.886 2.26 2.259L16 26l-6.144-6.144-.003-.003 2.263-2.257zM21.48 16l2.26-2.26L26 16l-2.26 2.26-2.26-2.26zm-3.188-.002h.002v.002L16 18.294l-2.291-2.29-.004-.004.004-.003.401-.402.195-.195L16 13.706l2.293 2.293z"
      />
    </svg>
  );
}

function UsdcIcon({ className }: CryptoIconProps) {
  return (
    <svg viewBox="0 0 32 32" className={cryptoSvgClass(className)} aria-hidden="true">
      <circle cx="16" cy="16" r="16" fill="#2775CA" />
      <path
        fill="none"
        stroke="#FFFFFF"
        strokeWidth="2.1"
        strokeLinecap="round"
        d="M12.1 6.23A10.5 10.5 0 0 0 12.1 25.77M19.9 6.23A10.5 10.5 0 0 1 19.9 25.77"
      />
      <path
        fill="none"
        stroke="#FFFFFF"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M16 9.6v12.8M18.6 12.9c0-1.08-1.16-1.85-2.6-1.85s-2.6.77-2.6 1.85c0 2.45 5.2 1.65 5.2 4.1 0 1.12-1.16 1.95-2.6 1.95s-2.6-.83-2.6-1.95"
      />
    </svg>
  );
}

function XrpIcon({ className }: CryptoIconProps) {
  return (
    <svg viewBox="0 0 32 32" className={cryptoSvgClass(className)} aria-hidden="true">
      <circle cx="16" cy="16" r="16" fill="#23292F" />
      <path
        fill="#FFFFFF"
        d="M21.45 9h3.05l-5.73 5.66a3.92 3.92 0 0 1-5.54 0L7.5 9h3.05l4.2 4.15c.69.68 1.81.68 2.5 0L21.45 9zM10.55 23H7.5l5.76-5.7a3.92 3.92 0 0 1 5.48 0L24.5 23h-3.05l-4.2-4.15a1.78 1.78 0 0 0-2.5 0L10.55 23z"
      />
    </svg>
  );
}

function TonIcon({ className }: CryptoIconProps) {
  return (
    <svg viewBox="0 0 32 32" className={cryptoSvgClass(className)} aria-hidden="true">
      <circle cx="16" cy="16" r="16" fill="#0098EA" />
      <path
        fill="none"
        stroke="#FFFFFF"
        strokeWidth="2.1"
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M9.7 10.5h12.6c1.55 0 2.52 1.67 1.76 3.02l-7.2 11.45c-.38.61-1.34.61-1.72 0l-7.2-11.45c-.76-1.35.21-3.02 1.76-3.02zM16 10.5v14.8"
      />
    </svg>
  );
}

function DogeIcon({ className }: CryptoIconProps) {
  return (
    <svg viewBox="0 0 32 32" className={cryptoSvgClass(className)} aria-hidden="true">
      <circle cx="16" cy="16" r="16" fill="#C2A633" />
      <path
        fill="#FFFFFF"
        fillRule="evenodd"
        clipRule="evenodd"
        d="M11.5 9h5.6c4.2 0 7.1 2.75 7.1 7s-2.9 7-7.1 7h-5.6V9zm3.1 2.7v8.6H17c2.45 0 4.05-1.65 4.05-4.3s-1.6-4.3-4.05-4.3h-2.4z"
      />
      <path fill="#FFFFFF" d="M9 14.75h8.2v2.5H9z" />
    </svg>
  );
}

function AdaIcon({ className }: CryptoIconProps) {
  return (
    <svg viewBox="0 0 32 32" className={cryptoSvgClass(className)} aria-hidden="true">
      <circle cx="16" cy="16" r="16" fill="#0033AD" />
      <g fill="#FFFFFF">
        <circle cx="20.3" cy="16" r="1.65" />
        <circle cx="18.15" cy="19.72" r="1.65" />
        <circle cx="13.85" cy="19.72" r="1.65" />
        <circle cx="11.7" cy="16" r="1.65" />
        <circle cx="13.85" cy="12.28" r="1.65" />
        <circle cx="18.15" cy="12.28" r="1.65" />
        <circle cx="23.1" cy="20.1" r="1.3" />
        <circle cx="16" cy="24.2" r="1.3" />
        <circle cx="8.9" cy="20.1" r="1.3" />
        <circle cx="8.9" cy="11.9" r="1.3" />
        <circle cx="16" cy="7.8" r="1.3" />
        <circle cx="23.1" cy="11.9" r="1.3" />
        <circle cx="26.5" cy="16" r="0.9" />
        <circle cx="21.25" cy="25.09" r="0.9" />
        <circle cx="10.75" cy="25.09" r="0.9" />
        <circle cx="5.5" cy="16" r="0.9" />
        <circle cx="10.75" cy="6.91" r="0.9" />
        <circle cx="21.25" cy="6.91" r="0.9" />
      </g>
    </svg>
  );
}

function AvaxIcon({ className }: CryptoIconProps) {
  return (
    <svg viewBox="0 0 32 32" className={cryptoSvgClass(className)} aria-hidden="true">
      <circle cx="16" cy="16" r="16" fill="#E84142" />
      <path
        fill="#FFFFFF"
        d="M20.06 16.35c.44-.76.44-1.7 0-2.46L17.13 8.83c-.49-.84-1.71-.84-2.2 0L8.2 20.43c-.49.84.12 1.9 1.1 1.9h3.58c.91 0 1.75-.48 2.2-1.26l4.98-4.72zm1.89-.14c-.4-.7-1.41-.7-1.82 0l-3.17 5.47c-.39.68.1 1.53.89 1.53h5.92c.79 0 1.29-.85.89-1.53l-2.71-5.47z"
      />
    </svg>
  );
}

function TrxIcon({ className }: CryptoIconProps) {
  return (
    <svg viewBox="0 0 32 32" className={cryptoSvgClass(className)} aria-hidden="true">
      <circle cx="16" cy="16" r="16" fill="#EB0029" />
      <path
        fill="none"
        stroke="#FFFFFF"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M8.6 9.1l6.4 15.1 9.1-11.2-3.2-2.6L8.6 9.1zm0 0l8.7 5 6.8-1.1m-6.8 1.1l-2.3 10.1m2.3-10.1l3.6-3.7"
      />
    </svg>
  );
}

function LinkIcon({ className }: CryptoIconProps) {
  return (
    <svg viewBox="0 0 32 32" className={cryptoSvgClass(className)} aria-hidden="true">
      <circle cx="16" cy="16" r="16" fill="#2A5ADA" />
      <polygon
        fill="none"
        stroke="#FFFFFF"
        strokeWidth="3.1"
        strokeLinejoin="round"
        points="16,8.2 22.75,12.1 22.75,19.9 16,23.8 9.25,19.9 9.25,12.1"
      />
    </svg>
  );
}

function LtcIcon({ className }: CryptoIconProps) {
  return (
    <svg viewBox="0 0 32 32" className={cryptoSvgClass(className)} aria-hidden="true">
      <circle cx="16" cy="16" r="16" fill="#345D9D" />
      <path
        fill="#FFFFFF"
        d="M10.427 19.214L9 19.768l.688-2.759 1.444-.58L13.213 8h5.129l-1.519 6.196 1.41-.571-.68 2.75-1.427.571-.848 3.483H23L22.127 24H9.252z"
      />
    </svg>
  );
}

function DotIcon({ className }: CryptoIconProps) {
  return (
    <svg viewBox="0 0 32 32" className={cryptoSvgClass(className)} aria-hidden="true">
      <circle cx="16" cy="16" r="16" fill="#E6007A" />
      <g fill="#FFFFFF">
        <ellipse cx="16" cy="9.2" rx="3" ry="1.95" />
        <ellipse cx="16" cy="9.2" rx="3" ry="1.95" transform="rotate(60 16 16)" />
        <ellipse cx="16" cy="9.2" rx="3" ry="1.95" transform="rotate(120 16 16)" />
        <ellipse cx="16" cy="9.2" rx="3" ry="1.95" transform="rotate(180 16 16)" />
        <ellipse cx="16" cy="9.2" rx="3" ry="1.95" transform="rotate(240 16 16)" />
        <ellipse cx="16" cy="9.2" rx="3" ry="1.95" transform="rotate(300 16 16)" />
      </g>
    </svg>
  );
}

function SuiIcon({ className }: CryptoIconProps) {
  return (
    <svg viewBox="0 0 32 32" className={cryptoSvgClass(className)} aria-hidden="true">
      <circle cx="16" cy="16" r="16" fill="#4DA2FF" />
      <path
        fill="#FFFFFF"
        d="M16 6.8c-.45 0-.86.24-1.15.65l-3.3 4.58c2.22-.34 4.1.63 5.26 1.66.65.57 1.31.99 2.29.99.9 0 1.69-.37 2.25-.97l-4.2-6.26c-.29-.41-.7-.65-1.15-.65zm-5.62 6.89c-.74 1.29-1.18 2.61-1.18 3.96 0 4.02 3.04 7.15 6.8 7.15s6.8-3.13 6.8-7.15c0-.66-.1-1.31-.27-1.95-.78.64-1.85 1.07-3.08 1.07-1.57 0-2.71-.68-3.6-1.46-.95-.84-1.95-1.69-4.18-1.69-.46 0-.9.03-1.29.07z"
      />
    </svg>
  );
}

function MaticIcon({ className }: CryptoIconProps) {
  return (
    <svg viewBox="0 0 32 32" className={cryptoSvgClass(className)} aria-hidden="true">
      <circle cx="16" cy="16" r="16" fill="#8247E5" />
      <path
        fill="none"
        stroke="#FFFFFF"
        strokeWidth="2.1"
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M19.8 12.1l-3.2 1.85v3.7l-3.2 1.85-3.2-1.85v-3.7l3.2-1.85 1.7.98M12.2 19.9l3.2-1.85v-3.7l3.2-1.85 3.2 1.85v3.7l-3.2 1.85-1.7-.98"
      />
    </svg>
  );
}

function ArbIcon({ className }: CryptoIconProps) {
  return (
    <svg viewBox="0 0 32 32" className={cryptoSvgClass(className)} aria-hidden="true">
      <circle cx="16" cy="16" r="16" fill="#213147" />
      <polygon
        fill="none"
        stroke="#FFFFFF"
        strokeWidth="1.9"
        strokeLinejoin="round"
        points="16,6.8 24,11.4 24,20.6 16,25.2 8,20.6 8,11.4"
      />
      <path
        fill="none"
        stroke="#28A0F0"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M11.8 20.6l4.2-8.2 4.2 8.2M13.5 18.2h5"
      />
    </svg>
  );
}

const CRYPTO_ICON_COMPONENTS: Record<WorkspaceCryptoIconId, ({ className }: CryptoIconProps) => React.JSX.Element> = {
  btc: BtcIcon,
  usdt: UsdtIcon,
  eth: EthIcon,
  sol: SolIcon,
  bnb: BnbIcon,
  usdc: UsdcIcon,
  xrp: XrpIcon,
  ton: TonIcon,
  doge: DogeIcon,
  ada: AdaIcon,
  avax: AvaxIcon,
  trx: TrxIcon,
  link: LinkIcon,
  ltc: LtcIcon,
  dot: DotIcon,
  sui: SuiIcon,
  matic: MaticIcon,
  arb: ArbIcon,
};

export const CRYPTO_ICONS: CryptoIconEntry[] = CRYPTO_ICON_DEFS.map(({ id, label }) => ({
  id: `crypto-${id}`,
  label,
  icon: CRYPTO_ICON_COMPONENTS[id],
}));
