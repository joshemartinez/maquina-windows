import { useEffect, useState } from "react";
import { isReduced, type MascotMotion } from "./motion";

const QUERY = "(prefers-reduced-motion: reduce)";

/** true while the bot should move less: the choice, or the computer's "reduce motion" when the choice is "system" */
export function useReducedMotion(motion: MascotMotion): boolean {
  const [system, setSystem] = useState(() => (typeof window !== "undefined" && window.matchMedia ? window.matchMedia(QUERY).matches : false));
  useEffect(() => {
    if (!window.matchMedia) return;
    const mq = window.matchMedia(QUERY);
    const on = () => setSystem(mq.matches);
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return isReduced(motion, system);
}
