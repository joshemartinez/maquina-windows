/**
 * Pasting a picture into a terminal: agent CLIs (Claude Code, Codex…) take an image as a file path typed into their
 * prompt, so the picture is saved to a file and its path is what gets pasted.
 */

/** How the shell of a pane should see a Windows path: WSL reads C:\x as /mnt/c/x. Null when the shell is on another
 * machine (SSH), where a local file does not exist. */
export function pathForShell(windowsPath: string, shell: string | undefined): string | null {
  if (shell?.startsWith("ssh:")) return null;
  let path = windowsPath;
  if (shell === "wsl" || shell?.startsWith("wsl:")) {
    const drive = /^([a-zA-Z]):[\\/]/.exec(windowsPath);
    if (drive) path = `/mnt/${drive[1].toLowerCase()}/${windowsPath.slice(3).replace(/\\/g, "/")}`;
  }
  // a trailing space lets the user keep typing the message about the picture
  return `${/\s/.test(path) ? `"${path}"` : path} `;
}

/** The picture on the clipboard (PNG first, which is what screenshots are). Null when there is text too: Excel and
 * some editors copy text with a picture of it, and then the text is what the user means. */
export async function readClipboardImage(clipboard: Pick<Clipboard, "read"> | undefined = globalThis.navigator?.clipboard): Promise<Blob | null> {
  let read: Blob | null = null;
  if (clipboard?.read) {
    try {
      const items = await clipboard.read();
      if (!items.some((item) => item.types.includes("text/plain"))) {
        for (const item of items) {
          const type = item.types.find((kind) => kind === "image/png") ?? item.types.find((kind) => kind.startsWith("image/"));
          if (type) {
            read = await item.getType(type);
            break;
          }
        }
      }
    } catch {
      // no permission or nothing readable: fall back to text
    }
  }
  if (read) return read;
  // WebKitGTK (Linux) implements no clipboard.read: the backend reads the picture with the
  // desktop's own tools (wl-paste under Wayland, xclip under X11). Loaded here so Node tests of
  // the pure parts of this file never touch the Tauri API; where clipboard.read does exist
  // (WebView2) the backend is never asked.
  if (typeof globalThis.navigator?.clipboard?.read === "function") return null;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const image = await invoke<number[] | null>("clipboard_image");
    if (image && image.length > 0) return new Blob([new Uint8Array(image)], { type: "image/png" });
  } catch {
    // not in the app, or the backend has no picture either: fall back to text
  }
  return null;
}
