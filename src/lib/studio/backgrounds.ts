import type { Background } from "./types.ts";

/** Ready-made backgrounds for the picture around the recorded screen (all drawn by the editor, no files needed) */
export const BACKGROUNDS: { id: string; label: string; bg: Background }[] = [
  { id: "indigo", label: "Índigo", bg: { kind: "mesh", colors: ["#1e1b4b", "#4338ca", "#0ea5e9"], angle: 135, blur: 0 } },
  { id: "sunset", label: "Atardecer", bg: { kind: "mesh", colors: ["#7c2d12", "#ea580c", "#f472b6"], angle: 120, blur: 0 } },
  { id: "ocean", label: "Océano", bg: { kind: "mesh", colors: ["#0c4a6e", "#0284c7", "#67e8f9"], angle: 150, blur: 0 } },
  { id: "forest", label: "Bosque", bg: { kind: "mesh", colors: ["#052e16", "#15803d", "#a3e635"], angle: 140, blur: 0 } },
  { id: "grape", label: "Uva", bg: { kind: "mesh", colors: ["#3b0764", "#9333ea", "#f0abfc"], angle: 135, blur: 0 } },
  { id: "rose", label: "Rosa", bg: { kind: "mesh", colors: ["#881337", "#e11d48", "#fda4af"], angle: 135, blur: 0 } },
  { id: "graphite", label: "Grafito", bg: { kind: "gradient", colors: ["#0a0a0a", "#3f3f46"], angle: 135, blur: 0 } },
  { id: "dawn", label: "Alba", bg: { kind: "gradient", colors: ["#fef3c7", "#fda4af"], angle: 135, blur: 0 } },
  { id: "mint", label: "Menta", bg: { kind: "gradient", colors: ["#ecfeff", "#a7f3d0"], angle: 120, blur: 0 } },
  { id: "black", label: "Negro", bg: { kind: "solid", colors: ["#000000"], angle: 0, blur: 0 } },
  { id: "white", label: "Blanco", bg: { kind: "solid", colors: ["#f5f5f4"], angle: 0, blur: 0 } },
  { id: "blur", label: "Video difuminado", bg: { kind: "blur", colors: ["#000000"], angle: 0, blur: 0 } },
];

export const ANNOTATION_COLORS = ["#ffffff", "#fde047", "#fb923c", "#f87171", "#a78bfa", "#38bdf8", "#4ade80", "#111827"];

export const SPEEDS = [0.25, 0.5, 0.75, 1.5, 2, 3, 4, 6, 8];
