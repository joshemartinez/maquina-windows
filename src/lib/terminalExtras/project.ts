/**
 * What a project folder knows how to run (package.json scripts, Cargo, Makefile, justfile, Python, Composer, Deno)
 * and saved commands with blanks to fill (recipes). Pure parsers, tested; the menu reads the files.
 */

export interface ProjectTask { id: string; label: string; command: string; source: string; detail?: string }

function packageManager(lockfiles: string[]): string {
  if (lockfiles.includes("pnpm-lock.yaml")) return "pnpm";
  if (lockfiles.includes("yarn.lock")) return "yarn";
  if (lockfiles.includes("bun.lockb") || lockfiles.includes("bun.lock")) return "bun";
  return "npm";
}

export function tasksFromPackageJson(text: string, files: string[]): ProjectTask[] {
  try {
    const json = JSON.parse(text);
    const scripts = json && typeof json.scripts === "object" ? json.scripts as Record<string, string> : {};
    const pm = packageManager(files);
    return Object.entries(scripts).map(([name, body]) => ({
      id: `npm:${name}`, label: name, source: pm, detail: String(body),
      command: pm === "npm" ? `npm run ${name}` : pm === "yarn" ? `yarn ${name}` : `${pm} run ${name}`,
    }));
  } catch { return []; }
}

export function tasksFromCargo(text: string): ProjectTask[] {
  if (!/^\s*\[package\]|^\s*\[workspace\]/m.test(text)) return [];
  const bins = [...text.matchAll(/\[\[bin\]\][^[]*?name\s*=\s*"([^"]+)"/g)].map((m) => m[1]);
  const base: ProjectTask[] = [
    { id: "cargo:build", label: "build", command: "cargo build", source: "cargo" },
    { id: "cargo:test", label: "test", command: "cargo test", source: "cargo" },
    { id: "cargo:run", label: "run", command: "cargo run", source: "cargo" },
    { id: "cargo:check", label: "check", command: "cargo check", source: "cargo" },
    { id: "cargo:clippy", label: "clippy", command: "cargo clippy", source: "cargo" },
  ];
  return [...base, ...bins.map((bin) => ({ id: `cargo:run:${bin}`, label: `run ${bin}`, command: `cargo run --bin ${bin}`, source: "cargo" }))];
}

export function tasksFromMakefile(text: string, tool = "make"): ProjectTask[] {
  const out: ProjectTask[] = [];
  const seen = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^([A-Za-z0-9][\w.-]*)\s*:(?!=)/.exec(line);
    if (!m || m[1].startsWith(".") || seen.has(m[1])) continue;
    seen.add(m[1]);
    out.push({ id: `${tool}:${m[1]}`, label: m[1], command: `${tool} ${m[1]}`, source: tool });
  }
  return out;
}

export function tasksFromJustfile(text: string): ProjectTask[] {
  const out: ProjectTask[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^@?([A-Za-z0-9_-]+)(?:\s+[^:]*)?:(?!=)/.exec(line);
    if (m && !line.startsWith(" ") && !line.startsWith("\t")) out.push({ id: `just:${m[1]}`, label: m[1], command: `just ${m[1]}`, source: "just" });
  }
  return out;
}

export function tasksFromPyproject(text: string): ProjectTask[] {
  const section = /\[project\.scripts\]([\s\S]*?)(?:\n\[|$)/.exec(text) ?? /\[tool\.poetry\.scripts\]([\s\S]*?)(?:\n\[|$)/.exec(text);
  const out: ProjectTask[] = [];
  if (section) for (const m of section[1].matchAll(/^\s*([\w-]+)\s*=/gm)) out.push({ id: `py:${m[1]}`, label: m[1], command: m[1], source: "python" });
  if (/\[tool\.pytest|pytest/.test(text)) out.push({ id: "py:pytest", label: "pytest", command: "pytest", source: "python" });
  return out;
}

export function tasksFromComposer(text: string): ProjectTask[] {
  try {
    const json = JSON.parse(text);
    return Object.keys(json?.scripts ?? {}).map((name) => ({ id: `composer:${name}`, label: name, command: `composer run ${name}`, source: "composer" }));
  } catch { return []; }
}

export function tasksFromDeno(text: string): ProjectTask[] {
  try {
    const json = JSON.parse(text);
    return Object.entries(json?.tasks ?? {}).map(([name, body]) => ({ id: `deno:${name}`, label: name, command: `deno task ${name}`, source: "deno", detail: String(body) }));
  } catch { return []; }
}

/** The files to read, and how each one becomes tasks. */
export const TASK_FILES: { file: string; parse: (text: string, files: string[]) => ProjectTask[] }[] = [
  { file: "package.json", parse: tasksFromPackageJson },
  { file: "Cargo.toml", parse: (text) => tasksFromCargo(text) },
  { file: "src-tauri/Cargo.toml", parse: (text) => tasksFromCargo(text).map((t) => ({ ...t, id: `tauri-${t.id}`, command: `cd src-tauri; ${t.command}`, label: `src-tauri: ${t.label}` })) },
  { file: "Makefile", parse: (text) => tasksFromMakefile(text) },
  { file: "justfile", parse: (text) => tasksFromJustfile(text) },
  { file: "pyproject.toml", parse: (text) => tasksFromPyproject(text) },
  { file: "composer.json", parse: (text) => tasksFromComposer(text) },
  { file: "deno.json", parse: (text) => tasksFromDeno(text) },
];

// ---------- recipes ----------

export interface Recipe { id: string; name: string; command: string; folder?: string; createdAt: number }

/** The blanks of a recipe: `{entorno}`, `{rama:main}` (with a default). */
export function recipeFields(command: string): { name: string; fallback: string }[] {
  const seen = new Set<string>();
  const out: { name: string; fallback: string }[] = [];
  for (const m of command.matchAll(/\{([\p{L}\w-]+)(?::([^}]*))?\}/gu)) {
    if (seen.has(m[1])) continue;
    seen.add(m[1]);
    out.push({ name: m[1], fallback: m[2] ?? "" });
  }
  return out;
}

export function fillRecipe(command: string, values: Record<string, string>): string {
  return command.replace(/\{([\p{L}\w-]+)(?::([^}]*))?\}/gu, (_, name: string, fallback?: string) => values[name] ?? fallback ?? "");
}
