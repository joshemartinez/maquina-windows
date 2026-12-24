/** Quote a dropped argument without executing or expanding shell syntax. */
export function quoteTerminalPath(raw: string, shell: string): string {
  if (/[\x00-\x1f\x7f]/.test(raw)) throw new Error("La ruta contiene caracteres de control");
  const path = raw.trim();
  if (!path) return "";
  if (shell === "cmd") {
    if (/["%!]/.test(path)) throw new Error("CMD no puede insertar esta ruta sin expandir caracteres especiales");
    return `"${path}" `;
  }
  if (shell === "powershell" || shell === "pwsh" || /(?:powershell|pwsh)\.exe$/i.test(shell)) return `'${path.replace(/'/g, "''")}' `;
  const normalized = shell === "git-bash" ? path.replace(/\\/g, "/") : path;
  return `'${normalized.replace(/'/g, "'\\''")}' `;
}
