/**
 * Servers a terminal started, and commands that failed because a port was taken. Pure, tested in Node.
 */

/** A listening port and the terminal that opened it, as the backend reports it. */
export interface PanePort {
  pane_id: string;
  port: number;
  pid: number;
  name: string;
  address: string;
  /** HTTP status when it answers HTTP, else 0 */
  status: number;
  title: string;
}

/** The address to open in a browser: localhost unless the server only listens on one other address. */
export function portUrl(port: Pick<PanePort, "port" | "address">): string {
  const address = port.address.trim();
  const host = !address || address === "0.0.0.0" || address === "::" || address === "127.0.0.1" || address === "::1" ? "localhost" : address.includes(":") ? `[${address}]` : address;
  return `http://${host}:${port.port}`;
}

/** Ports that answer HTTP first, then the rest, each list by port. One entry per port. */
export function sortPorts(ports: PanePort[]): PanePort[] {
  const unique = new Map<number, PanePort>();
  for (const p of ports) if (!unique.has(p.port) || (p.status && !unique.get(p.port)!.status)) unique.set(p.port, p);
  return [...unique.values()].sort((a, b) => Number(!!b.status) - Number(!!a.status) || a.port - b.port);
}

const PORT_BUSY = [
  // Node prints the error as an object over several lines: code: 'EADDRINUSE' … port: 3000
  /EADDRINUSE[\s\S]{0,400}?\bport:\s*(\d{2,5})\b/i,
  /EADDRINUSE[^\n]*?(?::|port\s+)(\d{2,5})\b/i,
  /address already in use[^\n]*?(?::|port\s+)(\d{2,5})\b/i,
  /(?:0\.0\.0\.0|127\.0\.0\.1|localhost|::1?|\[::\]):(\d{2,5})[^\n]*?(?:already in use|in use)/i,
  /port (\d{2,5}) is (?:already )?(?:in use|being used|taken|unavailable)/i,
  /(?:puerto|port) (\d{2,5})[^\n]{0,40}(?:ocupado|en uso|already in use)/i,
  /Only one usage of each socket address[^\n]*?(?::|port\s+)(\d{2,5})\b/i,
  /bind\(\) to [^\s]+:(\d{2,5}) failed/i,
];

/** The port a failed command says is taken, if it says so. */
export function busyPort(output: string): number | null {
  for (const re of PORT_BUSY) {
    const m = re.exec(output);
    if (!m) continue;
    const port = Number(m[1]);
    if (port > 0 && port < 65536) return port;
  }
  return null;
}
