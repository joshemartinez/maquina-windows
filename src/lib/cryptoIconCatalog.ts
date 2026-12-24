/** Ordered catalog of real cryptocurrency vector icons shared by spaces, workspaces, and terminal tabs. */
export const CRYPTO_ICON_DEFS = [
  { id: "btc", label: "Bitcoin (BTC)" },
  { id: "usdt", label: "Tether (USDT)" },
  { id: "eth", label: "Ethereum (ETH)" },
  { id: "sol", label: "Solana (SOL)" },
  { id: "bnb", label: "BNB (Binance)" },
  { id: "usdc", label: "USD Coin (USDC)" },
  { id: "xrp", label: "XRP (Ripple)" },
  { id: "ton", label: "Toncoin (TON)" },
  { id: "doge", label: "Dogecoin (DOGE)" },
  { id: "ada", label: "Cardano (ADA)" },
  { id: "avax", label: "Avalanche (AVAX)" },
  { id: "trx", label: "TRON (TRX)" },
  { id: "link", label: "Chainlink (LINK)" },
  { id: "ltc", label: "Litecoin (LTC)" },
  { id: "dot", label: "Polkadot (DOT)" },
  { id: "sui", label: "Sui (SUI)" },
  { id: "matic", label: "Polygon (POL / MATIC)" },
  { id: "arb", label: "Arbitrum (ARB)" },
] as const;

export type WorkspaceCryptoIconId = (typeof CRYPTO_ICON_DEFS)[number]["id"];
