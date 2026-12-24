/*
 * La fuente única del sistema operativo en el frontend. Cada webview de Tauri expone su OS en el
 * user agent (WebView2 dice "Windows", WebKitGTK dice "Linux"; Android también dice Linux, por eso
 * se descarta), así que una sola lectura síncrona basta — el resto de la app no debe volver a
 * mirar navigator.userAgent por su cuenta.
 */
export const IS_LINUX =
  typeof navigator !== "undefined" && /Linux/i.test(navigator.userAgent) && !/Android/i.test(navigator.userAgent);

export const IS_WINDOWS =
  typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);

export const IS_MAC =
  typeof navigator !== "undefined" && /Mac/i.test(navigator.platform ?? navigator.userAgent);

/** Separador de rutas del SO actual: "\\" en Windows, "/" en el resto. */
export const PATH_SEP = IS_WINDOWS ? "\\" : "/";
