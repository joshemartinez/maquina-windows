import type React from "react";
import { Keyboard, Smartphone, Activity, CalendarDays, CheckSquare, Clock, Gauge, Network, Rocket, Wrench } from "lucide-react";
import { AndroidAppsIcon } from "../AndroidAppsIcon";
import type { WidgetType } from "../../../types/workspace";

export interface PackEntry {
  type: WidgetType;
  title: string;
  description: string;
  icon: React.ElementType;
  /** Words the command palette also matches */
  keywords: string;
}

/** The productivity widgets shown in the dock's gallery */
export const PACK: PackEntry[] = [
  { type: "clock", title: "Reloj", description: "Hora mundial, alarmas, temporizadores, cronómetro y pomodoro. Suenan aunque lo cierres.", icon: Clock, keywords: "reloj hora alarma temporizador cronometro pomodoro timer enfoque" },
  { type: "calendar", title: "Calendario", description: "Recordatorios con aviso, repetición y vista del mes.", icon: CalendarDays, keywords: "calendario agenda recordatorio evento fecha cita" },
  { type: "quota", title: "Cuotas", description: "Cuánto te queda de Claude Code, Codex y OpenRouter, y lo que has gastado.", icon: Gauge, keywords: "cuota limite uso consumo suscripcion saldo gasto tokens" },
  { type: "tasks", title: "Tareas", description: "Tablero de por hacer, en curso y hecho, con prioridades y arrastrar y soltar.", icon: CheckSquare, keywords: "tareas todo kanban pendientes tablero" },
  { type: "system", title: "Sistema", description: "CPU, memoria, discos, red y los procesos que más consumen, en vivo.", icon: Activity, keywords: "sistema cpu ram memoria disco red rendimiento monitor" },
  { type: "ports", title: "Puertos", description: "Qué programa usa cada puerto, abrirlo en el navegador o liberarlo.", icon: Network, keywords: "puertos puerto localhost servidor ocupado kill proceso" },
  { type: "toolbox", title: "Herramientas", description: "JSON, Base64, hash, UUID, contraseñas, fechas, colores, regex y texto.", icon: Wrench, keywords: "herramientas json base64 hash uuid password epoch color regex texto utilidades" },
  { type: "launcher", title: "Lanzador", description: "Botones para abrir tu web, comando o carpeta de siempre con un clic.", icon: Rocket, keywords: "lanzador accesos atajos favoritos enlaces" },
  { type: "macropad", title: "Macro Pad", description: "Tus comandos de siempre, a un clic, en la terminal que elijas.", icon: Keyboard, keywords: "macro pad botones atajos terminal comandos ejecutar" },
  { type: "android", title: "Android APK", description: "Abre apps de Android (APK) dentro de Maquina, cada una en su propia ventana.", icon: AndroidAppsIcon, keywords: "android apk apps aplicaciones emulador movil telefono play store xapk instalar" },
  { type: "airplay", title: "Duplicar pantalla", description: "Muestra en vivo un iPhone, iPad o Android.", icon: Smartphone, keywords: "airplay iphone ipad android pantalla espejo duplicar ios uxplay scrcpy adb" },
];
