import React, { useEffect, useRef, useState } from "react";
import { ArrowDownRight, ArrowUpRight, ChartNoAxesCombined, CircleDollarSign, Coins, Droplets, ExternalLink, Eye, EyeOff, RefreshCw } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { useLanguage } from "../../lib/i18n";
import { openExternalUrl } from "../../lib/tauriBridge";
import { isMarketQuote, marketIcon, marketPrice, sparklinePath, type MarketQuote } from "../../lib/marketQuote";
import { useSettingsStore } from "../../store/useSettingsStore";
import { normalizeDesktopOverlays } from "../../lib/desktopOverlays";
import "./marketQuote.css";

/** Only the main window owns the preferences: the dock's copy of a card has no watch button */
const inMainWindow = typeof window !== "undefined" && !new URLSearchParams(window.location.search).has("desktop");

/** Puts the symbol on the dynamic island (or takes it off): the island then quotes it every minute */
function WatchButton({ symbol }: { symbol: string }) {
  const overlays = useSettingsStore(s => s.desktopOverlays);
  const update = useSettingsStore(s => s.updatePreferences);
  const watched = overlays.islandQuotes.includes(symbol.toUpperCase());
  if (!overlays.islandEnabled || (!watched && overlays.islandQuotes.length >= 8)) return null;
  const label = watched ? "Dejar de vigilar en la isla" : "Vigilar en la isla dinámica";
  const toggle = () => update({ desktopOverlays: normalizeDesktopOverlays({ ...overlays, islandQuotes: watched ? overlays.islandQuotes.filter(q => q !== symbol.toUpperCase()) : [...overlays.islandQuotes, symbol] }) });
  return <button type="button" className="market-quote-refresh" aria-label={label} title={label} aria-pressed={watched} onClick={toggle}>{watched ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}</button>;
}

/** A stored source observation. Refresh changes only this visible card, never the historical answer. */
export const MarketQuoteCard: React.FC<{ quote: MarketQuote }> = ({ quote }) => {
  const [current, setCurrent] = useState(quote);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const [brokenIcon, setBrokenIcon] = useState(false);
  const active = useRef(true), sending = useRef(false);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const lang = useLanguage(s => s.lang), locale = lang === "es" ? "es-ES" : lang === "zh" ? "zh-CN" : "en-US";
  const icon = marketIcon(current), path = sparklinePath(current.points);
  const trend = current.changePercent ?? current.change;
  const direction = trend === null || trend === 0 ? "flat" : trend > 0 ? "up" : "down";
  const unit = current.unit === "troy-ounce" ? "por onza troy" : current.unit === "barrel" ? "por barril" : current.unit === "pound" ? "por libra" : current.unit === "mmbtu" ? "por MMBtu" : current.unit === "points" ? "puntos" : null;
  const kind = ({ crypto: "Criptomoneda", equity: "Acción", etf: "ETF", index: "Índice", future: "Futuros", currency: "Divisas", fund: "Fondo de inversión" } as Record<string,string>)[current.kind];
  const stamp = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(current.quotedAt);
  const number = (value: number) => new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(value);
  const refresh = async () => {
    if (sending.current) return;
    sending.current = true; setPending(true); setError(false);
    try {
      const next = await invoke<MarketQuote>("team_market_quote", { query: current.symbol, exact: true });
      if (!isMarketQuote(next) || next.symbol !== current.symbol) throw new Error("Unexpected quote");
      if (active.current) { setCurrent(next); setBrokenIcon(false); }
    } catch { if (active.current) setError(true); }
    finally { sending.current = false; if (active.current) setPending(false); }
  };
  const Fallback = current.kind === "index" ? ChartNoAxesCombined : current.kind === "future" ? (/^(CL|BZ|NG)=/.test(current.symbol) ? Droplets : Coins) : CircleDollarSign;
  return <section className={`market-quote-card market-quote-${direction}`} aria-label="Cotización del activo" aria-busy={pending}>
    <header className="market-quote-header">
      <div className={`market-quote-icon${icon?.brand ? " market-quote-brand" : ""}`} title={!icon || brokenIcon ? "Símbolo del instrumento; logotipo no disponible" : undefined}>
        {icon && !brokenIcon ? <img src={icon.url} alt={current.name} onError={() => setBrokenIcon(true)} /> : <Fallback size={25} aria-hidden="true" />}
      </div>
      <div className="market-quote-identity"><h3 translate="no">{current.name}</h3><p><b translate="no">{current.symbol}</b><span aria-hidden="true">·</span><span>{kind}</span></p></div>
      {inMainWindow && <WatchButton symbol={current.symbol} />}
      <button type="button" className="market-quote-refresh" aria-label="Actualizar cotización" title="Actualizar cotización" disabled={pending} onClick={() => void refresh()}><RefreshCw size={14} className={pending ? "animate-spin" : ""} aria-hidden="true" /></button>
    </header>
    <div className="market-quote-price"><strong translate="no">{marketPrice(current, locale)}</strong><span translate="no">{current.unit === "points" ? null : current.currency}</span>{unit && <small>{unit}</small>}</div>
    <div className="market-quote-change">
      {direction === "up" ? <ArrowUpRight size={15} aria-hidden="true" /> : direction === "down" ? <ArrowDownRight size={15} aria-hidden="true" /> : null}
      {trend === null ? <span>Variación no disponible</span> : <><b translate="no">{current.changePercent !== null ? `${current.changePercent > 0 ? "+" : ""}${number(current.changePercent)} %` : "—"}</b>{current.change !== null && <span translate="no">({current.change > 0 ? "+" : ""}{marketPrice({ ...current, price: current.change }, locale)})</span>}</>}
      {trend !== null && <small>{current.changePeriod === "24h" ? "últimas 24 h" : "respecto al cierre anterior"}</small>}
    </div>
    {path ? <div className="market-quote-chart"><svg viewBox="0 0 360 96" role="img" aria-label="Evolución observada del precio" preserveAspectRatio="none"><path d={path} fill="none" stroke="currentColor" strokeWidth="2" vectorEffect="non-scaling-stroke" strokeLinecap="round" strokeLinejoin="round" /></svg><p>Sesión de la fuente · intervalos de 5 min</p></div> : <p className="market-quote-no-series">Serie de precios no disponible</p>}
    {(current.low !== null || current.high !== null || current.volume !== null) && <dl className="market-quote-stats">
      {current.low !== null && <div><dt>Mín. sesión</dt><dd translate="no">{marketPrice({ ...current, price: current.low }, locale)}</dd></div>}
      {current.high !== null && <div><dt>Máx. sesión</dt><dd translate="no">{marketPrice({ ...current, price: current.high }, locale)}</dd></div>}
      {current.volume !== null && <div><dt>Volumen negociado</dt><dd translate="no">{new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 2 }).format(current.volume)}</dd></div>}
    </dl>}
    <div className="market-quote-observation"><span className="market-quote-state">{current.marketState === "continuous" ? "Mercado continuo" : current.marketState === "regular" ? "Sesión abierta" : "Sesión cerrada"}</span>{current.exchange && <span translate="no">{current.exchange}</span>}</div>
    <footer className="market-quote-footer"><div><span>Última cotización</span><time translate="no" dateTime={new Date(current.quotedAt).toISOString()} title={new Date(current.quotedAt).toISOString()}>{stamp}</time></div><button type="button" onClick={() => void openExternalUrl(current.sourceUrl).catch(() => setError(true))}><span translate="no">{current.source}</span><ExternalLink size={11} aria-hidden="true" /></button></footer>
    <p className="market-quote-delay">Los datos pueden ser diferidos. Actualizar consulta la fuente.</p>
    {current.kind === "future" && <p className="market-quote-instrument-note">Contrato de futuros; no es precio spot.</p>}
    {error && <p className="market-quote-error" role="alert">No se pudo actualizar o abrir la fuente. Se conserva la cotización mostrada con su fecha original.</p>}
  </section>;
};
