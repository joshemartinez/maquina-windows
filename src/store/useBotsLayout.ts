import { create } from "zustand";

/** A section of the bots sidebar that the user made, with the bots they put in it */
export interface BotSection {
  id: string;
  name: string;
  agents: string[];
}

interface Layout {
  pinned: string[];
  hidden: string[];
  sections: BotSection[];
  /** the order the user dragged bots into, for the bots in the automatic groups (by project) */
  order: string[];
}

/** Where a dragged bot lands: the pinned bots, one of the user's sections, or an automatic group */
export type BotDropTarget = { kind: "pinned" } | { kind: "section"; id: string } | { kind: "project" };

interface BotsLayoutState extends Layout {
  togglePin: (agentId: string) => void;
  setHidden: (agentId: string, hidden: boolean) => void;
  /** Makes a section (with a bot in it, when given) and returns its id */
  createSection: (name: string, agentId?: string) => string;
  renameSection: (id: string, name: string) => void;
  deleteSection: (id: string) => void;
  /** Puts a bot in a section, or takes it out of every section (null) */
  moveTo: (agentId: string, sectionId: string | null) => void;
  /**
   * Drops a bot into a group, right before `beforeId` (or last). `groupIds` is the group's list as it is shown, used to
   * keep the order of an automatic group. Pinning or putting it in a section takes it out of wherever it was.
   */
  place: (agentId: string, target: BotDropTarget, beforeId: string | null, groupIds: string[]) => void;
}

const insertBefore = (list: string[], id: string, beforeId: string | null) => {
  const rest = list.filter((x) => x !== id);
  const at = beforeId ? rest.indexOf(beforeId) : -1;
  return at < 0 ? [...rest, id] : [...rest.slice(0, at), id, ...rest.slice(at)];
};

const KEY = "maquina:bots-layout:v1";

function load(): Layout {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (v && Array.isArray(v.pinned) && Array.isArray(v.hidden) && Array.isArray(v.sections)) return { ...v, order: Array.isArray(v.order) ? v.order : [] };
  } catch {
    /* a broken layout starts clean */
  }
  return { pinned: [], hidden: [], sections: [], order: [] };
}

function save(l: Layout) {
  try {
    localStorage.setItem(KEY, JSON.stringify({ pinned: l.pinned, hidden: l.hidden, sections: l.sections, order: l.order }));
  } catch {
    /* private window: the layout holds for this session */
  }
}

/** How the bots sidebar is arranged on this device: pinned bots, hidden bots and the user's own sections. */
export const useBotsLayout = create<BotsLayoutState>((set, get) => {
  const update = (f: (l: Layout) => Partial<Layout>) => {
    set((s) => f(s));
    save(get());
  };
  return {
    ...load(),
    togglePin: (id) => update((l) => ({ pinned: l.pinned.includes(id) ? l.pinned.filter((x) => x !== id) : [...l.pinned, id] })),
    setHidden: (id, hidden) =>
      update((l) => ({
        hidden: hidden ? [...l.hidden.filter((x) => x !== id), id] : l.hidden.filter((x) => x !== id),
        pinned: hidden ? l.pinned.filter((x) => x !== id) : l.pinned,
      })),
    createSection: (name, agentId) => {
      const id = `sec-${Math.random().toString(36).slice(2, 10)}`;
      update((l) => ({
        sections: [...l.sections.map((s) => ({ ...s, agents: s.agents.filter((a) => a !== agentId) })), { id, name: name.trim().slice(0, 40) || "Sección", agents: agentId ? [agentId] : [] }],
      }));
      return id;
    },
    renameSection: (id, name) => update((l) => ({ sections: l.sections.map((s) => (s.id === id ? { ...s, name: name.trim().slice(0, 40) || s.name } : s)) })),
    deleteSection: (id) => update((l) => ({ sections: l.sections.filter((s) => s.id !== id) })),
    place: (agentId, target, beforeId, groupIds) =>
      update((l) => {
        const out = l.sections.map((s) => ({ ...s, agents: s.agents.filter((a) => a !== agentId) }));
        if (target.kind === "pinned") return { pinned: insertBefore(l.pinned, agentId, beforeId), sections: out };
        const pinned = l.pinned.filter((x) => x !== agentId);
        if (target.kind === "section") {
          return { pinned, sections: out.map((s) => (s.id === target.id ? { ...s, agents: insertBefore(s.agents, agentId, beforeId) } : s)) };
        }
        // an automatic group: its shown order, with the bot moved, leads the saved order
        const arranged = insertBefore(groupIds, agentId, beforeId);
        return { pinned, sections: out, order: [...arranged, ...l.order.filter((x) => !arranged.includes(x))] };
      }),
    moveTo: (agentId, sectionId) =>
      update((l) => ({
        sections: l.sections.map((s) => ({ ...s, agents: s.id === sectionId ? [...s.agents.filter((a) => a !== agentId), agentId] : s.agents.filter((a) => a !== agentId) })),
      })),
  };
});
