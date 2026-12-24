import React, { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { DesktopSnapshot } from '../../lib/desktopOverlayBridge';
import type { IslandIdleStyle } from '../../lib/desktopOverlays';
import { isTauriEnvironment } from '../../lib/tauriBridge';
import { IslandIdleArt, TAKES_TURNS, isInfoStyle, type IdleInfo } from './IslandIdle';

/**
 * The island's resting look with live data: the time, the machine's vitals (asked of the backend every two seconds,
 * only for the screens that show them), and what the main window's snapshot carries (usage, the next routine, unread
 * replies). It stays mounted while an information screen is chosen, even while another activity covers
 * the pill, so «Pausas» keeps counting; it draws only when `rect` (the settled resting pill) is given: the essentials
 * on the small pill, everything once it has grown under the pointer.
 */

interface Vitals {
  battery: { percent: number; plugged: boolean; left: number | null } | null; cpu: number; memUsed: number; memTotal: number; netRx: number; netTx: number;
  idle: number; disk: { name: string; free: number; total: number } | null; uptime: number;
  top: { name: string; cpu: number } | null; wifi: { ssid: string; signal: number | null } | null; ping: { ms: number | null } | null;
}

const VITALS: IslandIdleStyle[] = ['battery', 'clockBattery', 'system', 'network', 'disk', 'breaks', 'batteryTime', 'topProcess', 'ping', 'wifi', 'uptime'];
const CLOCK: IslandIdleStyle[] = ['clock', 'clockBattery', 'routine', 'breaks', 'date', 'utc', 'aiReset', 'lastReply'];
/** What the backend reads only for one screen: the busiest process, the Wi-Fi network, the connection's latency */
const EXTRA: Partial<Record<IslandIdleStyle, string>> = { topProcess: 'top', wifi: 'wifi', ping: 'ping' };
/** A pause: this long without touching the keyboard or the mouse */
const PAUSE = 5 * 60;
/** On the small pill, the screens with two values show each this long */
const TURN_MS = 4000;
/** Below this width the pill shows the small screen, above it the full one */
const FULL_FROM = 140;

/** When the current stretch without a pause began, kept for the whole life of the window */
let activeSince = Date.now();
let onPause = false;
function track(idle: number) {
  if (idle >= PAUSE) { onPause = true; return; }
  if (onPause) { onPause = false; activeSince = Date.now() - idle * 1000; }
}

/** The minute, so the clocks change when it does and not on every second */
function useMinute(on: boolean) {
  const [minute, setMinute] = useState(() => Math.floor(Date.now() / 60_000));
  useEffect(() => {
    if (!on) return;
    const timer = setInterval(() => setMinute(Math.floor(Date.now() / 60_000)), 1000);
    return () => clearInterval(timer);
  }, [on]);
  return minute;
}

function useVitals(on: boolean, extra?: string) {
  const [vitals, setVitals] = useState<Vitals | null>(null);
  useEffect(() => {
    if (!on || !isTauriEnvironment()) return;
    let alive = true;
    const read = () => invoke<Vitals>('desktop_island_vitals', { extra: extra ?? null }).then(v => { track(v.idle); if (alive) setVitals(v); }).catch(() => {});
    void read();
    const timer = setInterval(read, 2000);
    return () => { alive = false; clearInterval(timer); };
  }, [on, extra]);
  return vitals;
}

/** Who wrote last, among the bots and channels, and when (times in seconds are taken for milliseconds) */
function lastReply(snapshot: DesktopSnapshot): IdleInfo['lastReply'] {
  const last = snapshot.items.filter(i => i.at > 0).sort((a, b) => b.at - a.at)[0];
  return last ? { name: last.name, at: last.at < 1e11 ? last.at * 1000 : last.at } : null;
}

export function LiveIslandIdle({ style, snapshot, rect }: { style: IslandIdleStyle; snapshot: DesktopSnapshot; rect: DOMRect | null }) {
  const info = isInfoStyle(style);
  useMinute(info && CLOCK.includes(style));
  const vitals = useVitals(info && VITALS.includes(style), EXTRA[style]);
  const compact = !!rect && rect.width < FULL_FROM;
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    if (!compact || !TAKES_TURNS.includes(style)) return;
    const timer = setInterval(() => setTurn(n => n + 1), TURN_MS);
    return () => clearInterval(timer);
  }, [compact, style]);
  if (!rect || style === 'empty') return null;

  const now = Date.now();
  const data: IdleInfo = {
    now,
    battery: vitals ? vitals.battery : undefined,
    cpu: vitals?.cpu,
    mem: vitals && vitals.memTotal ? (vitals.memUsed / vitals.memTotal) * 100 : undefined,
    netRx: vitals?.netRx, netTx: vitals?.netTx,
    sitting: vitals ? now - activeSince : undefined,
    resting: onPause,
    usage: snapshot.island?.usage ?? undefined,
    routine: snapshot.island ? snapshot.island.nextRoutine : undefined,
    unread: snapshot.items.filter(i => i.activity === 'unread').length,
    disk: vitals ? vitals.disk : undefined,
    uptime: vitals?.uptime,
    top: vitals ? vitals.top : undefined,
    wifi: vitals ? vitals.wifi : undefined,
    ping: vitals ? vitals.ping : undefined,
    servers: snapshot.island?.servers ?? undefined,
    lastReply: lastReply(snapshot),
  };
  // the small pill shows the essentials in one line; as it grows under the pointer that fades out and the full screen in
  const shown = !info ? 1 : Math.min(1, Math.max(0, compact ? (FULL_FROM - rect.width) / 25 : (rect.width - FULL_FROM) / 30));
  if (!shown) return null;
  return <IslandIdleArt style={style} info={data} compact={compact} turn={turn}
    boxStyle={{ position: 'absolute', left: rect.left, top: rect.top, width: rect.width, height: rect.height, opacity: shown }} />;
}
