import { noteImageId, noteImageMarkdown, noteImageUrl, noteLinkTarget } from "./noteMedia.ts";

/** Escapes raw text for safe HTML injection inside the rich notepad editor. */
export function escapeNoteHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** Validates link targets before rendering anchor tags in rich notes. */
export function safeNoteHref(url: string): string | null {
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (noteLinkTarget(trimmed)) return trimmed;
  if (/^(https?:|mailto:|\/|#)/i.test(trimmed)) return trimmed;
  return null;
}

/** Converts inline Markdown tokens (`code`, **bold**, *italic*, [links](url)) into styled HTML. */
export function inlineMarkdownToHtml(text: string): string {
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|!?\[[^\]]*\]\([^)]+\))/g;
  let html = "";
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      html += escapeNoteHtml(text.slice(lastIndex, match.index));
    }
    const raw = match[0];
    if (raw.startsWith("`") && raw.endsWith("`")) {
      html += `<code class="note-rich-inline-code">${escapeNoteHtml(raw.slice(1, -1))}</code>`;
    } else if (raw.startsWith("**") && raw.endsWith("**")) {
      html += `<strong>${escapeNoteHtml(raw.slice(2, -2))}</strong>`;
    } else if (raw.startsWith("*") && raw.endsWith("*")) {
      html += `<em>${escapeNoteHtml(raw.slice(1, -1))}</em>`;
    } else if (raw.startsWith("![")) {
      const image = /^!\[([^\]]*)\]\(([^)]+)\)$/.exec(raw);
      const id = image && noteImageId(image[2]);
      const src = id && noteImageUrl(id);
      html += src && image
        ? `<img data-note-image="${id}" src="${src}" alt="${escapeNoteHtml(image[1])}" class="note-rich-image" draggable="false">`
        : escapeNoteHtml(raw);
    } else if (raw.startsWith("[")) {
      const linkMatch = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(raw);
      const href = linkMatch ? safeNoteHref(linkMatch[2]) : null;
      if (linkMatch && href) {
        html += `<a href="${escapeNoteHtml(href)}" target="_blank" rel="noreferrer" class="note-rich-link">${escapeNoteHtml(linkMatch[1])}</a>`;
      } else {
        html += escapeNoteHtml(raw);
      }
    }
    lastIndex = pattern.lastIndex;
  }

  if (lastIndex < text.length) {
    html += escapeNoteHtml(text.slice(lastIndex));
  }
  return html;
}

const CODE_LANG_OPTIONS = ["sh", "bash", "powershell", "cmd", "js", "ts", "python", "sql", "json", "rust"];

function buildCodeBlockHtml(lang: string, code: string): string {
  const rawLang = (lang || "sh").trim() || "sh";
  const cleanLang = escapeNoteHtml(rawLang);
  const options = CODE_LANG_OPTIONS.includes(rawLang)
    ? CODE_LANG_OPTIONS
    : [rawLang, ...CODE_LANG_OPTIONS];
  const selectOptions = options
    .map(
      (opt) =>
        `<option value="${escapeNoteHtml(opt)}"${opt === rawLang ? " selected" : ""}>${escapeNoteHtml(opt)}</option>`
    )
    .join("");
  const escapedCode = escapeNoteHtml(code);
  return (
    `<div class="note-rich-codeblock" data-note-codeblock="true" data-lang="${cleanLang}">` +
      `<div class="note-rich-codehead" contenteditable="false">` +
        `<select class="note-rich-langselect" data-note-code-lang="1" aria-label="Lenguaje del bloque de código">${selectOptions}</select>` +
        `<div class="note-rich-codeactions">` +
          `<button type="button" class="note-rich-codebtn" data-note-code-copy="1" title="Copiar código">Copiar</button>` +
          `<button type="button" class="note-rich-codebtn" data-note-code-run="1" title="Ejecutar en la terminal activa">Ejecutar</button>` +
          `<button type="button" class="note-rich-codebtn is-danger" data-note-code-delete="1" title="Eliminar bloque de código" aria-label="Eliminar bloque de código">Eliminar</button>` +
        `</div>` +
      `</div>` +
      `<pre class="note-rich-pre" spellcheck="false"><code>${escapedCode || "<br>"}</code></pre>` +
    `</div>`
  );
}

function buildTableBlockHtml(headers: string[], rows: string[][]): string {
  const thead = `<thead><tr>${headers.map((h) => `<th>${inlineMarkdownToHtml(h) || "<br>"}</th>`).join("")}</tr></thead>`;
  const tbody = `<tbody>${rows.map((r) => `<tr>${headers.map((_, cIdx) => `<td>${inlineMarkdownToHtml(r[cIdx] ?? "") || "<br>"}</td>`).join("")}</tr>`).join("")}</tbody>`;
  return (
    `<div class="note-rich-tablewrap" data-note-table="true">` +
      `<div class="note-rich-tablehead" contenteditable="false">` +
        `<span class="note-rich-tablelabel">Tabla</span>` +
        `<div class="note-rich-codeactions">` +
          `<button type="button" class="note-rich-codebtn" data-note-table-add-row="1" title="Agregar fila">+ Fila</button>` +
          `<button type="button" class="note-rich-codebtn" data-note-table-del-row="1" title="Quitar fila">- Fila</button>` +
          `<button type="button" class="note-rich-codebtn" data-note-table-add-col="1" title="Agregar columna">+ Col</button>` +
          `<button type="button" class="note-rich-codebtn" data-note-table-del-col="1" title="Quitar columna">- Col</button>` +
          `<button type="button" class="note-rich-codebtn is-danger" data-note-table-delete="1" title="Eliminar tabla" aria-label="Eliminar tabla">Eliminar</button>` +
        `</div>` +
      `</div>` +
      `<table class="note-rich-table">${thead}${tbody}</table>` +
    `</div>`
  );
}

/** Renders persisted note Markdown into the interactive rich "Ver" HTML blocks. */
export function markdownToNoteHtml(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  const parts: string[] = [];
  let lastBlockKind = "";
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (line.trim().startsWith("```")) {
      const lang = line.trim().slice(3).trim() || "sh";
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      parts.push(buildCodeBlockHtml(lang, codeLines.join("\n")));
      lastBlockKind = "code";
      continue;
    }

    if (line.trim().startsWith("|") && i + 1 < lines.length && /^\s*\|[\s:-]+\|/.test(lines[i + 1])) {
      const parseCells = (row: string) =>
        row
          .trim()
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((c) => c.trim());
      const headers = parseCells(lines[i]);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().startsWith("|")) {
        rows.push(parseCells(lines[i]));
        i++;
      }
      parts.push(buildTableBlockHtml(headers, rows));
      lastBlockKind = "table";
      continue;
    }

    const h1 = /^#\s+(.*)$/.exec(line);
    if (h1) {
      parts.push(`<h1>${inlineMarkdownToHtml(h1[1]) || "<br>"}</h1>`);
      lastBlockKind = "heading";
      i++;
      continue;
    }

    const h2 = /^##\s+(.*)$/.exec(line);
    if (h2) {
      parts.push(`<h2>${inlineMarkdownToHtml(h2[1]) || "<br>"}</h2>`);
      lastBlockKind = "heading";
      i++;
      continue;
    }

    const h3 = /^###+\s+(.*)$/.exec(line);
    if (h3) {
      parts.push(`<h3>${inlineMarkdownToHtml(h3[1]) || "<br>"}</h3>`);
      lastBlockKind = "heading";
      i++;
      continue;
    }

    const taskMatch = /^(\s*)[-*]\s+\[([ xX])\]\s*(.*)$/.exec(line);
    if (taskMatch) {
      const checked = taskMatch[2].toLowerCase() === "x";
      const content = inlineMarkdownToHtml(taskMatch[3]);
      parts.push(
        `<div class="note-rich-task" data-note-task="true" data-checked="${checked ? "true" : "false"}">${content || "<br>"}</div>`
      );
      lastBlockKind = "task";
      i++;
      continue;
    }

    if (/^\s*[-*]\s+(.+)$/.test(line)) {
      const items: string[] = [];
      while (i < lines.length) {
        const m = /^\s*[-*]\s+(.+)$/.exec(lines[i]);
        if (!m || /^\s*[-*]\s+\[[ xX]\]/.test(lines[i])) break;
        items.push(`<li>${inlineMarkdownToHtml(m[1]) || "<br>"}</li>`);
        i++;
      }
      parts.push(`<ul>${items.join("")}</ul>`);
      lastBlockKind = "list";
      continue;
    }

    if (/^\s*\d+\.\s+(.+)$/.test(line)) {
      const items: string[] = [];
      while (i < lines.length) {
        const m = /^\s*\d+\.\s+(.+)$/.exec(lines[i]);
        if (!m) break;
        items.push(`<li>${inlineMarkdownToHtml(m[1]) || "<br>"}</li>`);
        i++;
      }
      parts.push(`<ol>${items.join("")}</ol>`);
      lastBlockKind = "list";
      continue;
    }

    const quoteMatch = /^>\s?(.*)$/.exec(line);
    if (quoteMatch) {
      parts.push(`<blockquote>${inlineMarkdownToHtml(quoteMatch[1]) || "<br>"}</blockquote>`);
      lastBlockKind = "quote";
      i++;
      continue;
    }

    if (!line.trim()) {
      // Preserve intentional extra empty line breaks while letting block CSS handle normal spacing
      if (i > 0 && !lines[i - 1].trim() && parts.length > 0) {
        parts.push("<p><br></p>");
        lastBlockKind = "blank";
      }
      i++;
      continue;
    }

    parts.push(`<p>${inlineMarkdownToHtml(line)}</p>`);
    lastBlockKind = "p";
    i++;
  }

  if (parts.length === 0) {
    return "<p><br></p>";
  }
  if (lastBlockKind === "code" || lastBlockKind === "table") {
    parts.push("<p><br></p>");
  }
  return parts.join("");
}

function serializeInlineNode(node: Node): string {
  if (node.nodeType === 3) {
    return (node.textContent ?? "").replaceAll("\u00a0", " ");
  }
  if (node.nodeType !== 1) return "";
  const el = node as HTMLElement;
  const tag = el.tagName;
  if (tag === "BR") return "";

  if (tag === "CODE") {
    return "`" + (el.textContent ?? "").replaceAll("\u00a0", " ").replaceAll("`", "") + "`";
  }
  if (tag === "IMG") {
    const id = el.dataset.noteImage;
    return id && noteImageUrl(id) ? noteImageMarkdown(id, el.getAttribute("alt") ?? "") : "";
  }

  let inner = "";
  for (const child of Array.from(el.childNodes)) {
    inner += serializeInlineNode(child);
  }

  if (tag === "STRONG" || tag === "B") {
    const trimmed = inner.trim();
    return trimmed ? `**${trimmed}**` : inner;
  }
  if (tag === "EM" || tag === "I") {
    const trimmed = inner.trim();
    return trimmed ? `*${trimmed}*` : inner;
  }
  if (tag === "A") {
    const href = el.getAttribute("href");
    return href ? `[${inner || href}](${href})` : inner;
  }
  const weight = el.style?.fontWeight;
  if (tag === "SPAN" && (weight === "bold" || Number(weight) >= 600)) {
    const trimmed = inner.trim();
    return trimmed ? `**${trimmed}**` : inner;
  }
  if (tag === "SPAN" && el.style?.fontStyle === "italic") {
    const trimmed = inner.trim();
    return trimmed ? `*${trimmed}*` : inner;
  }
  return inner;
}

function inlineTextOfElement(el: Element): string {
  let out = "";
  for (const child of Array.from(el.childNodes)) {
    out += serializeInlineNode(child);
  }
  return out.replace(/\r/g, "");
}

function serializeTableElement(table: HTMLTableElement): string[] {
  const rows = Array.from(table.querySelectorAll("tr"));
  if (!rows.length) return [];
  const toCells = (row: HTMLTableRowElement) =>
    Array.from(row.children).map((cell) => inlineTextOfElement(cell).replaceAll("|", "\\|").trim() || " ");
  const headerCells = toCells(rows[0]);
  if (!headerCells.length) return [];
  const md = [
    `| ${headerCells.join(" | ")} |`,
    `| ${headerCells.map(() => "---").join(" | ")} |`,
  ];
  for (const row of rows.slice(1)) {
    const cells = toCells(row);
    const padded = headerCells.map((_, idx) => cells[idx] ?? " ");
    md.push(`| ${padded.join(" | ")} |`);
  }
  return md;
}

type MdChunk = { compact: boolean; text: string };

/** Serializes the editable DOM surface inside `NotesSnippetsWidget` back to canonical Markdown. */
export function domToNoteMarkdown(root: HTMLElement): string {
  const chunks: MdChunk[] = [];

  const pushElement = (el: HTMLElement) => {
    const tag = el.tagName;
    if (tag === "IMG") {
      const text = serializeInlineNode(el);
      if (text) chunks.push({ compact: false, text });
      return;
    }
    if (el.dataset.noteCodeblock === "true") {
      const lang = (el.dataset.lang || el.querySelector(".note-rich-codelang")?.textContent || "sh").trim();
      const rawCode = (el.querySelector("pre code")?.textContent ?? "")
        .replaceAll("\u00a0", " ")
        .replace(/\r\n?/g, "\n")
        .replace(/\n$/, "");
      chunks.push({ compact: false, text: `\`\`\`${lang}\n${rawCode}\n\`\`\`` });
      return;
    }
    if (el.dataset.noteTable === "true" || tag === "TABLE") {
      const table = tag === "TABLE" ? (el as HTMLTableElement) : el.querySelector("table");
      if (table) {
        const lines = serializeTableElement(table);
        if (lines.length) chunks.push({ compact: false, text: lines.join("\n") });
      }
      return;
    }
    if (el.dataset.noteTask === "true") {
      const checked = el.dataset.checked === "true";
      const line = inlineTextOfElement(el).trimEnd();
      chunks.push({ compact: true, text: `- [${checked ? "x" : " "}] ${line}` });
      return;
    }
    if (tag === "H1") {
      const txt = inlineTextOfElement(el).trimEnd();
      if (txt) chunks.push({ compact: false, text: `# ${txt}` });
      return;
    }
    if (tag === "H2") {
      const txt = inlineTextOfElement(el).trimEnd();
      if (txt) chunks.push({ compact: false, text: `## ${txt}` });
      return;
    }
    if (tag === "H3" || tag === "H4" || tag === "H5" || tag === "H6") {
      const txt = inlineTextOfElement(el).trimEnd();
      if (txt) chunks.push({ compact: false, text: `### ${txt}` });
      return;
    }
    if (tag === "BLOCKQUOTE") {
      const txt = inlineTextOfElement(el).trimEnd();
      chunks.push({ compact: false, text: `> ${txt}` });
      return;
    }
    if (tag === "UL") {
      for (const li of Array.from(el.children)) {
        if (li.tagName === "LI") {
          const txt = inlineTextOfElement(li).trimEnd();
          if (txt || el.children.length === 1) {
            chunks.push({ compact: true, text: `- ${txt}` });
          }
        }
      }
      return;
    }
    if (tag === "OL") {
      let idx = 1;
      for (const li of Array.from(el.children)) {
        if (li.tagName === "LI") {
          const txt = inlineTextOfElement(li).trimEnd();
          if (txt || el.children.length === 1) {
            chunks.push({ compact: true, text: `${idx++}. ${txt}` });
          }
        }
      }
      return;
    }

    const text = inlineTextOfElement(el).trimEnd();
    if (!text) {
      chunks.push({ compact: false, text: "" });
      return;
    }
    chunks.push({ compact: false, text });
  };

  for (const child of Array.from(root.childNodes)) {
    if (child.nodeType === 3) {
      const txt = (child.textContent ?? "").replaceAll("\u00a0", " ").trimEnd();
      if (txt) chunks.push({ compact: false, text: txt });
    } else if (child.nodeType === 1) {
      pushElement(child as HTMLElement);
    }
  }

  // Drop trailing blank placeholder paragraphs
  while (chunks.length > 0 && chunks[chunks.length - 1].text === "") {
    chunks.pop();
  }
  while (chunks.length > 0 && chunks[0].text === "") {
    chunks.shift();
  }
  if (chunks.length === 0) return "";

  let out = chunks[0].text;
  for (let idx = 1; idx < chunks.length; idx++) {
    const prev = chunks[idx - 1];
    const cur = chunks[idx];
    if (cur.text === "") continue;
    if (prev.compact && cur.compact) {
      out += "\n" + cur.text;
    } else {
      out += "\n\n" + cur.text;
    }
  }
  return out;
}

const NOTE_FILE_EXT_RE = /\.(md|markdown|txt|mdx|log)$/i;

/** Checks whether a filename has a standard plain-text or Markdown note extension. */
export function isNoteFileName(name: string): boolean {
  return NOTE_FILE_EXT_RE.test(name.trim());
}

/** Builds a safe default filename (preserving an explicit extension or appending `.md`). */
export function ensureNoteExtension(fileName: string): string {
  const clean = fileName.trim().replace(/[<>:"/\\|?*\x00-\x1f]/g, "-");
  if (!clean) return "nota.md";
  return /\.[a-z0-9]{1,8}$/i.test(clean) ? clean : `${clean}.md`;
}

/** Turns a note title into a tidy cross-platform `.md` filename. */
export function sanitizeNoteFilename(title: string): string {
  const slug = title
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return ensureNoteExtension(slug || "nota");
}

/** Extracts the file basename from either Windows (`\`) or POSIX (`/`) paths. */
export function baseFileName(filePath: string): string {
  const clean = filePath.replace(/[\\/]+$/, "");
  const idx = Math.max(clean.lastIndexOf("\\"), clean.lastIndexOf("/"));
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

/** Returns the parent directory of a file path, preserving root slashes (`C:\` or `/`). */
export function parentDirPath(filePath: string): string {
  const clean = filePath.replace(/[\\/]+$/, "");
  const idx = Math.max(clean.lastIndexOf("\\"), clean.lastIndexOf("/"));
  if (idx < 0) return "";
  if (idx === 0) return clean.startsWith("/") ? "/" : "";
  const parent = clean.slice(0, idx);
  return /^[a-zA-Z]:$/.test(parent) ? `${parent}\\` : parent;
}

/** Joins a directory path and filename using the directory's native path separator. */
export function joinNotePath(dir: string, fileName: string): string {
  const sep = dir.includes("/") && !dir.includes("\\") ? "/" : "\\";
  const base = dir.replace(/[\\/]+$/, "");
  if (!base) return fileName;
  return `${base}${sep}${fileName}`;
}

/** Derives a human-readable note title from a loaded note filename. */
export function titleFromNoteFile(filePath: string): string {
  const name = baseFileName(filePath).replace(/\.[a-z0-9]{1,8}$/i, "").trim();
  return name || "Nota";
}

