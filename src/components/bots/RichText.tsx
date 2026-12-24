import React from "react";
import { CopyButton } from "../ui/CopyButton";
import { openExternalUrl } from "../../lib/tauriBridge";

/** Inline marks: `code`, **bold** and [links](https://…). */
function inline(text: string, keyBase: string): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  const re = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\(https?:\/\/[^)\s]+\))/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const t = m[0];
    const key = `${keyBase}-${i++}`;
    if (t.startsWith("`")) {
      out.push(
        <code key={key} className="rounded bg-neutral-800 px-1 py-px font-mono text-[0.92em] text-neutral-100">
          {t.slice(1, -1)}
        </code>
      );
    } else if (t.startsWith("**")) {
      out.push(
        <strong key={key} className="font-semibold text-white">
          {t.slice(2, -2)}
        </strong>
      );
    } else {
      const link = /^\[([^\]]+)\]\((.+)\)$/.exec(t);
      out.push(
        <a
          key={key}
          href={link?.[2]}
          onClick={(e) => {
            e.preventDefault();
            if (link) void openExternalUrl(link[2]).catch(() => {});
          }}
          className="text-white underline decoration-neutral-600 underline-offset-2 hover:decoration-white cursor-pointer"
        >
          {link?.[1] ?? t}
        </a>
      );
    }
    last = m.index + t.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** The light markdown agents answer with: code blocks, headings, lists and inline marks. Anything else stays plain text. */
export const RichText = React.memo(function RichText({ text }: { text: string }) {
  const blocks: React.ReactNode[] = [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let para: string[] = [];
  let list: { ordered: boolean; items: string[] } | null = null;

  const flushPara = () => {
    if (para.length) {
      const k = `p${blocks.length}`;
      blocks.push(
        <p key={k} className="whitespace-pre-wrap break-words">
          {inline(para.join("\n"), k)}
        </p>
      );
    }
    para = [];
  };
  const flushList = () => {
    if (list) {
      const k = `l${blocks.length}`;
      const items = list.items.map((it, i) => <li key={i}>{inline(it, `${k}-${i}`)}</li>);
      blocks.push(
        list.ordered ? (
          <ol key={k} className="list-decimal space-y-0.5 pl-5">
            {items}
          </ol>
        ) : (
          <ul key={k} className="list-disc space-y-0.5 pl-5 marker:text-neutral-500">
            {items}
          </ul>
        )
      );
    }
    list = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^\s*```(\S*)/.exec(line);
    if (fence) {
      flushPara();
      flushList();
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i++]);
      const body = code.join("\n");
      blocks.push(
        <div key={`c${blocks.length}`} className="group/code relative overflow-hidden rounded-lg border border-neutral-800 bg-black">
          <div className="flex h-7 items-center justify-between border-b border-neutral-800 pl-3 pr-1 text-[11px] text-neutral-500">
            <span className="font-mono">{fence[1] || "texto"}</span>
            <CopyButton text={body} label="Copiar el código" />
          </div>
          <pre className="overflow-x-auto px-3 py-2.5 font-mono text-[12px] leading-relaxed text-neutral-200">{body}</pre>
        </div>
      );
      continue;
    }
    const heading = /^(#{1,4})\s+(.+)$/.exec(line);
    if (heading) {
      flushPara();
      flushList();
      const k = `h${blocks.length}`;
      blocks.push(
        <p key={k} className={`font-semibold text-white ${heading[1].length === 1 ? "text-[15px]" : "text-[13.5px]"}`}>
          {inline(heading[2], k)}
        </p>
      );
      continue;
    }
    const bullet = /^\s*([-*•]|\d+[.)])\s+(.+)$/.exec(line);
    if (bullet) {
      flushPara();
      const ordered = /\d/.test(bullet[1]);
      if (!list || list.ordered !== ordered) {
        flushList();
        list = { ordered, items: [] };
      }
      list.items.push(bullet[2]);
      continue;
    }
    if (!line.trim()) {
      flushPara();
      flushList();
      continue;
    }
    flushList();
    para.push(line);
  }
  flushPara();
  flushList();
  return <div className="space-y-2.5">{blocks}</div>;
});
