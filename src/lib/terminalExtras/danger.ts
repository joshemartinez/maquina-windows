/**
 * Commands worth a second look before they run: they delete a lot, rewrite history others share, or wipe data.
 * Only a warning: the user can always run them anyway.
 */

export interface Danger { reason: string }

const RULES: [RegExp, string][] = [
  [/\brm\s+(?:-\w*\s+)*-\w*[rR]\w*\s+(?:-\w*\s+)*(?:\/|~|\*|\.{1,2}|\$HOME|[A-Za-z]:[\\/]?)(?:\s|$)/, "Borra recursivamente una carpeta raíz, tu carpeta personal o todo lo de aquí"],
  [/\brm\s+(?:-\w*\s+)*-\w*[rR]\w*f\w*|\brm\s+(?:-\w*\s+)*-\w*f\w*[rR]\w*/, "Borra carpetas recursivamente sin preguntar (rm -rf)"],
  [/\bRemove-Item\b(?=.*-Recurse)(?=.*-Force)/i, "Borra carpetas recursivamente sin preguntar (Remove-Item -Recurse -Force)"],
  [/\b(?:rd|rmdir)\s+\/s\b/i, "Borra una carpeta con todo su contenido (rmdir /s)"],
  [/\bdel\s+(?:\/\w\s+)*\/[sq]\b/i, "Borra archivos en cascada (del /s)"],
  [/\bformat\s+[A-Za-z]:/i, "Formatea una unidad"],
  [/\bmkfs(?:\.\w+)?\b|\bdd\s+if=.*\bof=\/dev\//, "Escribe directamente sobre un disco"],
  [/\bgit\s+push\b(?=.*(?:\s-f\b|\s--force(?!-with-lease)\b))(?=.*\b(?:main|master|prod|production|release)\b)/, "Reescribe a la fuerza una rama principal en el remoto"],
  [/\bgit\s+push\b(?=.*(?:\s-f\b|\s--force(?!-with-lease)\b))/, "Sube forzando: puede borrar commits de otros (usa --force-with-lease)"],
  [/\bgit\s+reset\s+--hard\b/, "Descarta todos los cambios sin confirmar (git reset --hard)"],
  [/\bgit\s+clean\s+(?:-\w*\s+)*-\w*[fd]\w*[fdx]?/, "Borra los archivos que git no sigue (git clean)"],
  [/\bgit\s+checkout\s+(?:--\s+)?\.(?:\s|$)|\bgit\s+restore\s+(?:--\w+\s+)*\.(?:\s|$)/, "Descarta los cambios de todos los archivos"],
  [/\bgit\s+branch\s+-D\b/, "Borra una rama aunque no esté fusionada"],
  [/\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)|TRUNCATE\s+TABLE)\b/i, "Borra datos de una base de datos"],
  [/\bDELETE\s+FROM\s+\w+\s*(?:;|$)/i, "Borra todas las filas de una tabla (DELETE sin WHERE)"],
  [/\bchmod\s+(?:-R\s+)?777\b/, "Da permisos totales a todo el mundo"],
  [/:\(\)\s*\{\s*:\|:&\s*\}\s*;\s*:/, "Bomba fork: bloquea el sistema"],
  [/\b(?:shutdown|Stop-Computer|Restart-Computer)\b/i, "Apaga o reinicia el equipo"],
  [/\bkubectl\s+delete\b|\bterraform\s+destroy\b|\bdocker\s+system\s+prune\b(?=.*-a)/, "Destruye recursos o imágenes"],
  [/\bnpm\s+publish\b|\bcargo\s+publish\b/, "Publica un paquete en el registro público"],
];

export function dangerOf(command: string): Danger | null {
  const text = command.trim();
  if (!text || text.startsWith("#")) return null;
  for (const [re, reason] of RULES) if (re.test(text)) return { reason };
  return null;
}
