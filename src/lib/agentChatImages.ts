/**
 * Image paste, drag-drop, preview, and clipboard copy helpers for IDE Agent Chat.
 */

export interface AgentAttachmentItem {
  id: string;
  path: string;
  name: string;
  isImage: boolean;
  mime?: string;
  previewUrl?: string;
}

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i;

export function isImageFile(name: string, mime?: string): boolean {
  return Boolean((mime && mime.startsWith("image/")) || IMAGE_EXT_RE.test(name));
}

export function normalizeAttachment(item: string | AgentAttachmentItem): AgentAttachmentItem {
  if (typeof item !== "string") return item;
  const name = item.split(/[\\/]/).pop() || item;
  return {
    id: `att-${item}`,
    path: item,
    name,
    isImage: isImageFile(name),
  };
}

function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(reader.error ?? new Error("No se pudo leer la imagen"));
    reader.readAsDataURL(blob);
  });
}

function extFromMime(mime?: string): string {
  if (!mime) return "png";
  if (mime.includes("jpeg") || mime.includes("jpg")) return "jpg";
  if (mime.includes("webp")) return "webp";
  if (mime.includes("gif")) return "gif";
  return "png";
}

export function hasSupportedImageSignature(bytes: Uint8Array): boolean {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return true; // PNG
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return true; // JPEG
  }
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return true; // WebP
  }
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) {
    return true; // GIF
  }
  return false;
}

function dataUrlToPngBlob(src: string): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth || 1;
      canvas.height = img.naturalHeight || 1;
      canvas.getContext("2d")?.drawImage(img, 0, 0);
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("No se pudo convertir la imagen a PNG"))), "image/png");
    };
    img.onerror = () => reject(new Error("No se pudo decodificar la imagen"));
    img.src = src;
  });
}

/** Saves an image Blob via Maquina's `save_pasted_image` and returns a preview-ready attachment. */
export async function imageBlobToAttachment(blob: Blob, explicitName?: string): Promise<AgentAttachmentItem> {
  let mime = blob.type && blob.type.startsWith("image/") ? blob.type : "image/png";
  let previewUrl = await readBlobAsDataUrl(blob);
  let savedPath = "";

  const { isTauriEnvironment, savePastedImage } = await import("./tauriBridge");
  if (isTauriEnvironment()) {
    let bytes = new Uint8Array(await blob.arrayBuffer());
    if (!hasSupportedImageSignature(bytes) && typeof document !== "undefined") {
      // Transcode BMP/AVIF/TIFF/etc. clipboard bitmaps into standard PNG so native save & agents accept them.
      const pngBlob = await dataUrlToPngBlob(previewUrl);
      bytes = new Uint8Array(await pngBlob.arrayBuffer());
      mime = "image/png";
      previewUrl = await readBlobAsDataUrl(pngBlob);
    }
    savedPath = await savePastedImage(bytes);
  } else {
    const fallbackName = explicitName || `imagen-${Date.now()}.${extFromMime(mime)}`;
    savedPath = fallbackName;
  }

  const name = explicitName || savedPath.split(/[\\/]/).pop() || `imagen.${extFromMime(mime)}`;
  return {
    id: `img-${crypto.randomUUID()}`,
    path: savedPath,
    name,
    isImage: true,
    mime,
    previewUrl,
  };
}

/** Extracts pasted image Files from a DOM ClipboardEvent without duplicating items/files entries. */
export function extractPastedImages(clipboardData: DataTransfer | null): File[] {
  if (!clipboardData) return [];
  const found: File[] = [];

  if (clipboardData.items) {
    for (const item of Array.from(clipboardData.items)) {
      if (item.kind === "file") {
        const f = item.getAsFile();
        if (f && isImageFile(f.name, f.type || item.type)) {
          found.push(f);
        }
      }
    }
  }
  if (found.length === 0 && clipboardData.files) {
    for (const f of Array.from(clipboardData.files)) {
      if (isImageFile(f.name, f.type)) found.push(f);
    }
  }
  return found;
}

/** Fallback clipboard image read (e.g. Linux WebKitGTK or non-standard Windows clipboard image). */
export async function readFallbackClipboardImage(): Promise<Blob | null> {
  try {
    const { readClipboardImage } = await import("./terminalPaste");
    return await readClipboardImage();
  } catch {
    return null;
  }
}

/** Converts dropped or picked File objects into attachments (saving pasted/picked images for native access). */
export async function filesToAttachments(files: File[]): Promise<AgentAttachmentItem[]> {
  const out: AgentAttachmentItem[] = [];
  for (const file of files) {
    const nativePath = (file as File & { path?: string }).path || "";
    if (isImageFile(file.name, file.type)) {
      if (nativePath) {
        const previewUrl = await readBlobAsDataUrl(file).catch(() => undefined);
        out.push({
          id: `img-${crypto.randomUUID()}`,
          path: nativePath,
          name: file.name || nativePath.split(/[\\/]/).pop() || "imagen.png",
          isImage: true,
          mime: file.type || "image/png",
          previewUrl,
        });
      } else {
        out.push(await imageBlobToAttachment(file, file.name || undefined));
      }
    } else {
      const path = nativePath || file.name;
      if (path) {
        out.push({
          id: `file-${crypto.randomUUID()}`,
          path,
          name: file.name || path.split(/[\\/]/).pop() || path,
          isImage: false,
          mime: file.type || undefined,
        });
      }
    }
  }
  return out;
}

/** Copies a preview image (data URL or blob URL) back onto the system clipboard as PNG. */
export async function copyImageToClipboard(src: string): Promise<boolean> {
  if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") return false;
  try {
    const res = await fetch(src);
    const blob = await res.blob();
    const pngBlob =
      blob.type === "image/png"
        ? blob
        : await new Promise<Blob>((resolve, reject) => {
            const img = new Image();
            img.onload = () => {
              const canvas = document.createElement("canvas");
              canvas.width = img.naturalWidth;
              canvas.height = img.naturalHeight;
              canvas.getContext("2d")?.drawImage(img, 0, 0);
              canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("PNG failed"))), "image/png");
            };
            img.onerror = () => reject(new Error("Image load failed"));
            img.src = src;
          });
    await navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlob })]);
    return true;
  } catch {
    return false;
  }
}
