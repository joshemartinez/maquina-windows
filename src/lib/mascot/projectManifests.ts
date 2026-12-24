/** Reads what a project is made of from its manifests. Pure, so it is tested on its own. */

const NPM_STACK: [string, string][] = [
  ["@tauri-apps/api", "Tauri"],
  ["electron", "Electron"],
  ["next", "Next.js"],
  ["react", "React"],
  ["vue", "Vue"],
  ["svelte", "Svelte"],
  ["typescript", "TypeScript"],
  ["tailwindcss", "Tailwind"],
  ["vite", "Vite"],
  ["express", "Express"],
  ["zustand", "Zustand"],
];

const baseName = (path: string) => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;

/** Pure: the name and the stack out of the text of package.json and Cargo.toml (either may be missing) */
export function describeManifests(packageJson: string | null, cargoToml: string | null, folder: string): { name: string; stack: string[] } {
  const stack: string[] = [];
  let name = "";
  if (packageJson) {
    try {
      const pkg = JSON.parse(packageJson) as { name?: unknown; dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
      if (typeof pkg.name === "string") name = pkg.name;
      const deps = { ...pkg.devDependencies, ...pkg.dependencies };
      for (const [dep, label] of NPM_STACK) if (dep in deps && !stack.includes(label)) stack.push(label);
    } catch {
      // not valid JSON: the folder name will do
    }
  }
  if (cargoToml) {
    if (!stack.includes("Rust")) stack.push("Rust");
    if (/^\s*tauri\s*=/m.test(cargoToml) && !stack.includes("Tauri")) stack.unshift("Tauri");
    const m = cargoToml.match(/^\s*name\s*=\s*"([^"]+)"/m);
    if (!name && m) name = m[1];
  }
  return { name: name || baseName(folder), stack };
}

