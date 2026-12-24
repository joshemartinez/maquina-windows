import manifest from "../data/marketIcons.json" with { type: "json" };

export interface MarketPoint { at: number; value: number }
export interface MarketQuote {
  symbol: string; name: string; kind: string; currency: string; price: number;
  change: number | null; changePercent: number | null; changePeriod: string; previousClose: number | null;
  high: number | null; low: number | null; volume: number | null; exchange: string; marketState: string;
  quotedAt: number; fetchedAt: number; source: string; sourceUrl: string; unit: string | null; points: MarketPoint[];
}
export function marketPrice(quote: MarketQuote, locale: string): string {
  const amount = Math.abs(quote.price);
  const maximumFractionDigits = amount > 0 && amount < 1 ? Math.min(16, Math.max(2, -Math.floor(Math.log10(amount)) + 5)) : quote.kind === "future" ? 6 : quote.kind === "currency" ? 5 : 2;
  const options: Intl.NumberFormatOptions = { minimumFractionDigits: 2, maximumFractionDigits };
  if (quote.unit !== "points" && /^[A-Z]{3}$/.test(quote.currency)) Object.assign(options, { style: "currency", currency: quote.currency, currencyDisplay: "narrowSymbol" });
  return new Intl.NumberFormat(locale, options).format(quote.price);
}

export function marketIcon(quote: Pick<MarketQuote, "symbol" | "kind">): { url: string; brand: boolean } | null {
  const map: Record<string, {file:string}> = quote.kind === "crypto" ? manifest.crypto : quote.kind === "equity" ? manifest.stocks : quote.kind === "index" ? manifest.indices : {};
  const key = quote.kind === "crypto" ? quote.symbol.split("-")[0] : quote.symbol;
  const asset = Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null;
  return asset ? { url: `/market-icons/${asset.file}`, brand: quote.kind === "equity" } : null;
}

export function sparklinePath(points: MarketPoint[]): string | null {
  const observed=points.filter(p=>Number.isFinite(p.at)&&Number.isFinite(p.value));
  if(observed.length<2)return null;
  const low=Math.min(...observed.map(p=>p.value)),high=Math.max(...observed.map(p=>p.value));
  const first=observed[0].at,last=observed[observed.length-1].at;
  if(last<=first)return null;
  return observed.map((p,i)=>`${i ? "L" : "M"}${(4+(p.at-first)/(last-first)*352).toFixed(2)},${(high===low?48:84-(p.value-low)/(high-low)*72).toFixed(2)}`).join(" ");
}

export function isMarketQuote(value: unknown): value is MarketQuote {
  if(!value || typeof value!=="object")return false;
  const q=value as MarketQuote;
  if(!["equity","crypto","etf","index","future","currency","fund"].includes(q.kind) || !Number.isFinite(q.price))return false;
  if(![q.quotedAt,q.fetchedAt].every(n=>Number.isFinite(n)&&n>0&&n<8.64e15))return false;
  if(!["symbol","name","currency","exchange","marketState","changePeriod","source","sourceUrl"].every(key=>typeof q[key as keyof MarketQuote]==="string"))return false;
  if(!q.symbol || q.symbol.length>40 || q.name.length>160 || !["regular","closed","continuous"].includes(q.marketState))return false;
  if(![q.change,q.changePercent,q.previousClose,q.high,q.low,q.volume].every(n=>n===null||Number.isFinite(n)))return false;
  if(q.unit!==null&&!['points','troy-ounce','barrel','pound','mmbtu'].includes(q.unit))return false;
  if(!Array.isArray(q.points)||q.points.length>160||!q.points.every(p=>p&&Number.isFinite(p.at)&&p.at>0&&Number.isFinite(p.value)))return false;
  try{const url=new URL(q.sourceUrl);return url.protocol==="https:"&&url.hostname==="finance.yahoo.com"&&!url.username&&!url.password&&url.pathname.startsWith("/quote/");}catch{return false;}
}
