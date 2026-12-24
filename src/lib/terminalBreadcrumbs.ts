export function terminalBreadcrumbs(path: string): { label: string; path: string }[] {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  const windows = /^[a-z]:/i.test(path) || path.startsWith("\\\\");
  const separator = windows ? "\\" : "/";
  let current = path.startsWith("\\\\") ? "\\\\" : path.startsWith("/") ? "/" : "";
  return parts.map((label, index) => {
    current += (current && !current.endsWith(separator) ? separator : "") + label;
    if (index === 0 && /^[a-z]:$/i.test(label)) current += separator;
    return { label, path: current };
  });
}
