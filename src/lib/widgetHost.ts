export type Permission = "workspace.read" | "terminals.read" | "terminals.write" | "browser.open" | "notify" | "storage";

export const PERMISSION_LABEL: Record<Permission, string> = {
  "workspace.read": "Ver el nombre y la carpeta del espacio de trabajo",
  "terminals.read": "Listar tus terminales y leer su salida reciente",
  "terminals.write": "Escribir en tus terminales (ejecutar comandos) y abrir terminales nuevas",
  "browser.open": "Abrir páginas web en el navegador de Maquina",
  notify: "Mostrar notificaciones de Windows",
  storage: "Guardar datos propios (hasta 256 KB)",
};

const GRANTS_KEY = "maquina_widget_grants_v1";

function allGrants(): Record<string, Permission[]> {
  try {
    const raw = JSON.parse(localStorage.getItem(GRANTS_KEY) || "{}");
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}

export function grantsFor(pluginId: string): Permission[] {
  const g = allGrants()[pluginId];
  return Array.isArray(g) ? g : [];
}

export function saveGrants(pluginId: string, grants: Permission[]): void {
  try {
    localStorage.setItem(GRANTS_KEY, JSON.stringify({ ...allGrants(), [pluginId]: grants }));
  } catch {
    // without storage the user simply gets asked again next time
  }
}

/** Where the `mqwidget` protocol lives: WebView2 maps custom schemes onto http://<scheme>.localhost. */
function widgetBase(): string {
  // the override exists so the page can be exercised against a plain HTTP server outside the desktop app
  const override = (window as unknown as { __MQ_WIDGET_BASE__?: string }).__MQ_WIDGET_BASE__;
  return override ?? (/Windows/i.test(navigator.userAgent) ? "http://mqwidget.localhost" : "mqwidget://localhost");
}

export function widgetUrl(id: string, entry: string): string {
  return `${widgetBase()}/${encodeURIComponent(id)}/${entry.split("/").map(encodeURIComponent).join("/")}`;
}

/** A bot's visual answer, served by the same protocol under its own stricter policy (team/views.rs) */
export function botViewUrl(path: string): string {
  return `${widgetBase()}/__botview/?p=${encodeURIComponent(path)}`;
}
