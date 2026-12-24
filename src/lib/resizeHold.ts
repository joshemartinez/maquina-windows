import { create } from "zustand";

/**
 * True while a window is being resized by its edge. A native webview (the Browser widget's page) is a separate OS
 * surface: once the pointer is over it the app stops getting mouse events, so a resize that crosses the page would
 * stall. The browser hides its page for the length of the drag.
 */
export const useResizeHold = create<{ resizing: boolean; set: (resizing: boolean) => void }>((set) => ({
  resizing: false,
  set: (resizing) => set({ resizing }),
}));
