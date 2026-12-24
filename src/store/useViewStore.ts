import { create } from "zustand";

/** What fills the window under the top bar: the workspace canvas, or the chat with your bots. */
export type AppView = "workspace" | "bots" | "terminal";

const ALL_VIEWS: readonly AppView[] = ["workspace", "terminal", "bots"];
const KEY = "maquina_view_v1";

function load(): AppView {
  try {
    const saved = localStorage.getItem(KEY);
    return saved === "bots" || saved === "terminal" ? saved : "workspace";
  } catch {
    return "workspace";
  }
}

interface ViewState {
  view: AppView;
  availableViews: readonly AppView[];
  setView: (view: AppView) => void;
  toggle: () => void;
  /** goes up each time something asks to open the "Nuevo bot" form */
  newBotTick: number;
  /** opens the Bots view on the "Nuevo bot" form */
  openNewBot: () => void;
}

export const useViewStore = create<ViewState>((set, get) => ({
  view: load(),
  availableViews: ALL_VIEWS,
  setView: (view) => {
    if (!get().availableViews.includes(view)) return;
    try {
      localStorage.setItem(KEY, view);
    } catch {
      // storage full or blocked: the choice still holds for this session
    }
    set({ view });
  },
  toggle: () => {
    const { view, availableViews, setView } = get();
    if (view === "bots") {
      const other = availableViews.find((available) => available !== "bots");
      if (other) setView(other);
    } else {
      setView("bots");
    }
  },
  newBotTick: 0,
  openNewBot: () => {
    if (!get().availableViews.includes("bots")) return;
    get().setView("bots");
    set((s) => ({ newBotTick: s.newBotTick + 1 }));
  },
}));

export function applyInstalledComponents(selection: unknown) {
  if (!selection || typeof selection !== "object") return;
  const { terminal, spaces, bots } = selection as Partial<Record<"terminal" | "spaces" | "bots", unknown>>;
  if (typeof terminal !== "boolean" || typeof spaces !== "boolean" || typeof bots !== "boolean") return;
  const enabled = { terminal, workspace: spaces, bots };
  const availableViews = ALL_VIEWS.filter((view) => enabled[view]);
  if (availableViews.length === 0) return;
  const { view } = useViewStore.getState();
  useViewStore.setState({ availableViews, view: enabled[view] ? view : availableViews[0] });
}
