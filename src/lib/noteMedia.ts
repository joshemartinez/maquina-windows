import type { NoteItem, NoteVersion } from "../types/workspace.ts";

const imageId = /^[a-f0-9]{32}\.(?:png|jpg|gif|webp)$/;
const linkId = /^[\w.-]{1,120}$/;
const IMAGE_SCHEME = "maquina-note-image:";
const NOTE_SCHEME = "maquina-note:";

export function noteImageUrl(id: string): string | null {
  if (!imageId.test(id)) return null;
  return /windows/i.test(globalThis.navigator?.userAgent ?? "")
    ? `http://mqnote.localhost/${id}` : `mqnote://localhost/${id}`;
}

export function noteImageId(href: string): string | null {
  const id = href.startsWith(IMAGE_SCHEME) ? href.slice(IMAGE_SCHEME.length) : "";
  return imageId.test(id) ? id : null;
}

export function noteImageMarkdown(id: string, title: string) {
  return `![${title.replace(/[\[\]\r\n]/g, " ")}](${IMAGE_SCHEME}${id})`;
}

export function noteLinkTarget(href: string) {
  if (!href.startsWith(NOTE_SCHEME)) return null;
  const parts = href.slice(NOTE_SCHEME.length).split("/");
  if (parts.length !== 2 || !parts.every((part) => linkId.test(part))) return null;
  return { nodeId: parts[0], noteId: parts[1] };
}

export function noteLinkHref(nodeId: string, noteId: string) {
  return `${NOTE_SCHEME}${nodeId}/${noteId}`;
}

export function noteExcerpt(content: string) {
  return content.replace(/!\[[^\]]*\]\([^)]*\)/g, "").replace(/\s+/g, " ").trim();
}

export function noteVersions(note: NoteItem, now: number, force = false): NoteVersion[] {
  const saved = note.versions ?? [];
  const first = saved[0];
  if (note.title === first?.title && note.content === first.content) return saved;
  if (!force && first && now - first.createdAt < 45_000) return saved;
  const snapshot = { title: note.title, content: note.content, createdAt: now };
  if (snapshot.content.length > 64_000) return saved;
  let remaining = 64_000;
  return [snapshot, ...saved].slice(0, 12).filter((version) => (remaining -= version.content.length) >= 0);
}
