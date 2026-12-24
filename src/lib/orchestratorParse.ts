/** Reads the actions a model asked for out of its reply. Pure text work, so it is tested on its own. */
import type { ToolCall } from "./orchestratorKit";

/** Index just past the JSON value that starts at `from` (string and escape aware), or -1 when it never closes */
function endOfJson(text: string, from: number): number {
  const open = text[from];
  if (open !== "{" && open !== "[") return -1;
  let depth = 0;
  let inString = false;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === "{" || c === "[") depth++;
    else if ((c === "}" || c === "]") && --depth === 0) return i + 1;
  }
  return -1;
}

/** Pulls the requested actions out of a reply and returns the prose that is left. */
export function parseReply(rawReply: string): { calls: ToolCall[]; text: string } {
  const calls: ToolCall[] = [];
  // Models like to keep writing: they invent the results of their own actions ("Resultado de las acciones: …") and a
  // final report before anything has run. Everything from a made-up result on is thrown away.
  const invented = /(^|\n)[ \t>*_-]*(\[Resultados? de (tus )?acciones\]|Resultados? de las acciones:|\*\*Resultados? de las acciones)/i.exec(rawReply);
  const reply = invented ? rawReply.slice(0, invented.index) : rawReply;

  const take = (raw: string): boolean => {
    try {
      const value: unknown = JSON.parse(raw);
      const list = Array.isArray(value) ? value : value && typeof value === "object" && Array.isArray((value as { actions?: unknown }).actions) ? (value as { actions: unknown[] }).actions : [value];
      let any = false;
      for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const o = item as Record<string, unknown>;
        const tool = typeof o.tool === "string" ? o.tool : typeof o.name === "string" ? o.name : "";
        if (!tool) continue;
        const args = o.args ?? o.arguments ?? o.parameters;
        calls.push({ tool, args: args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {} });
        any = true;
      }
      return any;
    } catch {
      return false;
    }
  };

  // fenced blocks (```json … ```): the JSON is read by its own brackets, so a ``` inside a string (a note with code) is harmless
  let text = "";
  let at = 0;
  const fence = /```[a-zA-Z]*[ \t]*\r?\n?/g;
  for (let m = fence.exec(reply); m; m = fence.exec(reply)) {
    const from = m.index + m[0].length;
    const end = endOfJson(reply, from);
    if (end < 0 || !take(reply.slice(from, end))) continue;
    text += reply.slice(at, m.index);
    const closing = /^\s*```/.exec(reply.slice(end));
    at = end + (closing ? closing[0].length : 0);
    fence.lastIndex = at;
  }
  // what comes after the last action would be a guess about how it went: the real result arrives in the next message
  if (!calls.length) text += reply.slice(at);

  // an action written in the middle of prose, with a broken or missing fence: find `{"tool": …}` by its own brackets
  if (!calls.length) {
    const found: [number, number][] = [];
    const start = /[\[{]\s*\{?\s*"tool"\s*:/g;
    for (let m = start.exec(reply); m; m = start.exec(reply)) {
      const from = reply[m.index] === "[" ? m.index : m.index;
      const end = endOfJson(reply, from);
      if (end > 0 && take(reply.slice(from, end))) {
        found.push([from, end]);
        start.lastIndex = end;
      }
    }
    if (found.length) {
      // what the model wrote before the first action stays; stray fence marks around it go
      text = reply.slice(0, found[0][0]).replace(/```[a-zA-Z]*\s*$/, "");
      return { calls: calls.slice(0, 8), text: text.trim() };
    }
  }

  // some models answer with the bare JSON and nothing else
  if (!calls.length) {
    const bare = reply.trim();
    const end = endOfJson(bare, 0);
    if (end === bare.length && take(bare)) text = "";
    else text = reply;
  }
  return { calls: calls.slice(0, 8), text: text.trim() };
}
