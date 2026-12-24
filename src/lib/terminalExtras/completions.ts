/**
 * Completions that depend on what is being typed: branches after `git checkout`, scripts after `npm run`, folders
 * after `cd`, files after an editor command, flags of common tools. `contextOf` is pure; the sources that read git
 * and the disk live in the terminal layer.
 */

export type CompletionKind = "branch" | "script" | "folder" | "path" | "flag" | null;

export interface CompletionContext {
  kind: CompletionKind;
  /** The word being completed (what candidates must start with) */
  word: string;
  /** The tool, for flags (git, npm, docker…) */
  tool?: string;
  /** Subcommand, for flags */
  sub?: string;
}

const BRANCH_CMDS = /^(?:git\s+(?:checkout|switch|merge|rebase|branch\s+-[dDm]|diff|log|cherry-pick|reset\s+(?:--\w+\s+)?|push\s+\S+|pull\s+\S+)\s*)$/;
const SCRIPT_CMDS = /^(?:(?:npm|pnpm|bun)\s+run|yarn(?:\s+run)?|pnpm|bun|npm\s+run-script)\s*$/;

export function contextOf(input: string): CompletionContext {
  const match = /^(.*?)(\S*)$/s.exec(input) ?? ["", "", ""];
  const head = match[1].replace(/\s+/g, " ");
  const word = match[2];
  const trimmed = head.trim();
  if (!trimmed && !word) return { kind: null, word: "" };
  if (word.startsWith("-") && trimmed) {
    const [tool, sub] = trimmed.split(" ");
    return { kind: "flag", word, tool, sub };
  }
  if (head && BRANCH_CMDS.test(head.trimEnd() + " ")) return { kind: "branch", word };
  if (head && SCRIPT_CMDS.test(head)) return { kind: "script", word };
  if (/^(?:cd|Set-Location|sl|pushd|z)\s+$/i.test(head)) return { kind: "folder", word };
  if (/^(?:code|cat|less|more|type|vim|nvim|nano|notepad|Get-Content|gc|node|python|py|tsx|bat|head|tail|rm|del|Remove-Item|cp|mv|copy|move|start|explorer)\s+(?:\S+\s+)*$/i.test(head)) return { kind: "path", word };
  return { kind: null, word };
}

/** The best candidate that extends `word` (case-insensitively), as the text still to type. */
export function completeWith(word: string, candidates: string[]): string {
  const lower = word.toLowerCase();
  const found = candidates.find((c) => c.length > word.length && c.toLowerCase().startsWith(lower));
  return found ? found.slice(word.length) : "";
}

export function filterCandidates(word: string, candidates: string[], limit = 40): string[] {
  const lower = word.toLowerCase();
  const starts = candidates.filter((c) => c.toLowerCase().startsWith(lower));
  const contains = word ? candidates.filter((c) => !c.toLowerCase().startsWith(lower) && c.toLowerCase().includes(lower)) : [];
  return [...starts, ...contains].slice(0, limit);
}

/** Flags of common commands, so `git commit --` offers what exists. */
export const FLAGS: Record<string, string[]> = {
  "git commit": ["--amend", "--no-edit", "--message", "--all", "--fixup", "--signoff", "--no-verify", "--allow-empty"],
  "git push": ["--force-with-lease", "--set-upstream", "--tags", "--dry-run", "--delete", "--no-verify"],
  "git pull": ["--rebase", "--no-rebase", "--ff-only", "--autostash"],
  "git log": ["--oneline", "--graph", "--all", "--stat", "--patch", "--author=", "--since=", "--grep="],
  "git checkout": ["-b", "--track", "--detach", "--ours", "--theirs"],
  "git switch": ["-c", "--detach", "--track", "--discard-changes"],
  "git rebase": ["--interactive", "--continue", "--abort", "--skip", "--onto", "--autosquash"],
  "git stash": ["push", "pop", "apply", "list", "drop", "--include-untracked", "--message"],
  "git diff": ["--staged", "--stat", "--name-only", "--word-diff", "--cached"],
  "git reset": ["--soft", "--mixed", "--hard", "--keep"],
  "git branch": ["-a", "-d", "-D", "-m", "--all", "--merged", "--no-merged", "-vv"],
  "npm install": ["--save-dev", "--global", "--save-exact", "--legacy-peer-deps", "--force"],
  "pnpm add": ["--save-dev", "--global", "--save-exact", "--filter"],
  "pnpm install": ["--frozen-lockfile", "--prefer-offline", "--filter"],
  "cargo build": ["--release", "--all-features", "--target", "--workspace"],
  "cargo test": ["--release", "--lib", "--workspace", "--", "--nocapture"],
  "cargo run": ["--release", "--bin", "--example", "--"],
  "docker run": ["--rm", "-it", "-d", "-p", "-v", "--name", "-e", "--env-file"],
  "docker compose": ["up", "down", "build", "logs", "ps", "-d", "--build"],
};

export function flagCandidates(tool?: string, sub?: string): string[] {
  if (!tool) return [];
  return FLAGS[`${tool} ${sub ?? ""}`.trim()] ?? FLAGS[tool] ?? [];
}

/** Script names of a package.json text. */
export function packageScripts(text: string): string[] {
  try {
    const json = JSON.parse(text);
    return json && typeof json.scripts === "object" ? Object.keys(json.scripts) : [];
  } catch { return []; }
}
