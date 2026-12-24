import { create } from "zustand";

/** Width of the terminal's right panel (dragged by its edge) and its wide mode for editing. */

const KEY = "maquina_workbench_layout";
const read = (): { width: number; wide: boolean } => {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) || "{}");
    return { width: Math.min(1400, Math.max(320, Number(saved.width) || 436)), wide: !!saved.wide };
  } catch { return { width: 436, wide: false }; }
};

interface Layout {
  width: number;
  wide: boolean;
  setWidth: (width: number) => void;
  setWide: (wide: boolean) => void;
}

export const useWorkbenchLayout = create<Layout>((set, get) => {
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify({ width: get().width, wide: get().wide })); } catch { /* ignore */ } };
  return {
    ...read(),
    setWidth: (width) => { set({ width: Math.round(Math.min(1400, Math.max(320, width))) }); save(); },
    setWide: (wide) => { set({ wide }); save(); },
  };
});
