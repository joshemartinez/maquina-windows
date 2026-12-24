import { useEffect } from "react";
import { startAgentPilot } from "./engine";

/** Mounted once by the app: checks, reviews, usage and quota notices after every agent turn (see engine.ts). */
export function useAgentPilot(): void {
  useEffect(() => startAgentPilot(), []);
}
