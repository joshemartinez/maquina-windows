import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";

const host = process.env.TAURI_DEV_HOST;

export default defineConfig(async () => ({
  plugins: [react(), tailwindcss()],
  clearScreen: false,
  // @novnc/novnc (AppImageWidget's WSLg viewer) ships top-level await, which Vite's default targets —
  // es2020 for dep pre-bundles, "modules" for builds — reject. Maquina only runs in Tauri's modern
  // webview, so es2022 is safe (top-level await included).
  build: { target: "es2022" },
  optimizeDeps: {
    esbuildOptions: { target: "es2022" },
    // The avatar engine's fur and glass materials are only imported once a bot uses them; listing them
    // here pre-bundles them with the engine up front, so the first one picked needs no reload.
    include: ["open-bot-avatar", "open-bot-avatar/dom", "open-bot-avatar/materials/fluffy", "open-bot-avatar/materials/glass"],
  },
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // .tmp holds worktrees, build artifacts and test output: thousands of files that make the
      // dev server watch (and reload) for nothing — a foreign tsconfig there once cleared the
      // server's whole cache mid-test.
      ignored: ["**/src-tauri/**", "**/.tmp/**", "**/node_modules/**"],
    },
  },
}));
