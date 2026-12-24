import { useEffect, useState } from "react";
import { webServers, type WebServer } from "../../lib/tauriBridge";

const EVERY_MS = 3000;

let latest: WebServer[] = [];
let timer: ReturnType<typeof setInterval> | null = null;
const listeners = new Set<(list: WebServer[]) => void>();

const same = (a: WebServer[], b: WebServer[]) => a.length === b.length && a.every((s, i) => s.port === b[i].port && s.title === b[i].title && s.pid === b[i].pid);

async function poll() {
  if (document.hidden) return;
  try {
    const next = await webServers();
    if (!same(latest, next)) {
      latest = next;
      listeners.forEach((l) => l(next));
    }
  } catch {
    // netstat or the probes can fail now and then: the bar just keeps what it had
  }
}

/**
 * The local development servers (a Vite app, a Flask API…), kept fresh every few seconds while any browser window is on
 * screen. One poll serves all the windows.
 */
export function useWebServers(): WebServer[] {
  const [list, setList] = useState<WebServer[]>(latest);
  useEffect(() => {
    listeners.add(setList);
    if (!timer) timer = setInterval(() => void poll(), EVERY_MS);
    void poll();
    setList(latest);
    return () => {
      listeners.delete(setList);
      if (!listeners.size && timer) {
        clearInterval(timer);
        timer = null;
      }
    };
  }, []);
  return list;
}
