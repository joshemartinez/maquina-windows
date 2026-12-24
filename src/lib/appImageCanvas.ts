import { Channel, invoke } from "@tauri-apps/api/core";
import { cacheAppImageIcon } from "./appImageIcons";
import { isTauriEnvironment } from "./tauriBridge";

const launching = new Map<string, Promise<void>>();

/** Sent by the backend while a Linux app opens: install progress, the app's own name, and its icon. */
export type LinuxAppEvent = { kind: "status" | "name" | "icon"; value: string };

/** `maquina:appimage-status` (detail: owner, text) and `maquina:appimage-name` (detail: owner, path, distro, name). */
export interface LinuxAppStatusDetail { owner: string; text: string }
export interface LinuxAppNameDetail { owner: string; path: string; distro: string; name: string }

export function startAppImage(owner: string, path: string, distro: string) {
  const current = launching.get(owner);
  if (current) return current;
  const onEvent = new Channel<LinuxAppEvent>();
  onEvent.onmessage = (event) => {
    if (event.kind === "icon") cacheAppImageIcon(path, event.value);
    else if (event.kind === "status") {
      window.dispatchEvent(new CustomEvent<LinuxAppStatusDetail>("maquina:appimage-status", { detail: { owner, text: event.value } }));
    } else if (event.kind === "name" && event.value.trim()) {
      window.dispatchEvent(new CustomEvent<LinuxAppNameDetail>("maquina:appimage-name",
        { detail: { owner, path, distro, name: event.value.trim().slice(0, 120) } }));
    }
  };
  const launch = invoke<void>("appimage_launch", { owner, path, distro, onEvent })
    .finally(() => launching.delete(owner));
  launching.set(owner, launch);
  window.dispatchEvent(new CustomEvent("maquina:appimage-start", { detail: owner }));
  return launch;
}

/** Uninstalls what opening `path` installed in `distro`. Resolves to the removed package, "" for extracted files only. */
export function uninstallLinuxApp(path: string, distro: string) {
  return invoke<string | null>("appimage_uninstall", { path, distro });
}

export async function closeAppImage(owner: string) {
  if (!isTauriEnvironment()) return;
  await launching.get(owner)?.catch(() => {});
  await invoke("appimage_close", { owner });
}

export const pendingAppImage = (owner: string) => launching.get(owner);

/** The noVNC byte stream crosses Tauri IPC and a private Unix socket in WSL. */
export class AppImageConnection extends EventTarget {
  readonly connection = crypto.randomUUID();
  readonly protocol = "";
  binaryType: BinaryType = "arraybuffer";
  readyState = WebSocket.CONNECTING as number;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent<ArrayBuffer>) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  private readonly chunks: ArrayBuffer[] = [];
  private writes = Promise.resolve();

  constructor(private readonly owner: string) { super(); }

  async open() {
    const onData = new Channel<ArrayBuffer | number[]>();
    onData.onmessage = (data) => {
      if (this.readyState === WebSocket.CLOSED) return;
      const chunk = data instanceof ArrayBuffer ? data : Uint8Array.from(data).buffer;
      if (!chunk.byteLength) { this.close(); return; }
      if (this.readyState === WebSocket.CONNECTING) this.chunks.push(chunk);
      else this.message(chunk);
    };
    const attached = await invoke<boolean>("appimage_attach", { owner: this.owner, connection: this.connection, onData });
    if (this.readyState === WebSocket.CLOSED) {
      if (attached) this.disconnect();
      return false;
    }
    if (!attached) return false;
    this.readyState = WebSocket.OPEN;
    const event = new Event("open");
    this.onopen?.(event);
    this.dispatchEvent(event);
    for (const chunk of this.chunks.splice(0)) this.message(chunk);
    return true;
  }

  private message(data: ArrayBuffer) {
    const event = new MessageEvent<ArrayBuffer>("message", { data });
    this.onmessage?.(event);
    this.dispatchEvent(event);
  }

  send(data: Uint8Array | ArrayBuffer) {
    const bytes = Array.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
    // IPC handlers may finish out of order. Keep input in the same order as RFB produced it.
    this.writes = this.writes.then(async () => {
      if (this.readyState === WebSocket.OPEN) {
        await invoke("appimage_write", { owner: this.owner, connection: this.connection, bytes });
      }
    }).catch(() => this.close());
  }

  close() {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.chunks.length = 0;
    this.disconnect();
    const event = new CloseEvent("close", { code: 1000, wasClean: true });
    this.onclose?.(event);
    this.dispatchEvent(event);
  }

  private disconnect() {
    void invoke("appimage_disconnect", { owner: this.owner, connection: this.connection }).catch(() => {});
  }
}
