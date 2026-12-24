import { useEffect } from "react";
import { useTeamStore } from "../../store/useTeamStore";
import { obaIds, prewarmObaBots, usePrewarmRunner } from "./prewarmAvatars";

/** Keeps the team's bots worked out ahead in the main window, including ones added later. Mount once, at the root. */
export function useAvatarPrewarm() {
  usePrewarmRunner();
  useEffect(() => {
    // read outside React: the root must not draw again every time a bot changes status
    const queueTeam = () => prewarmObaBots(obaIds(useTeamStore.getState().agents.map((a) => a.avatar)));
    queueTeam();
    let lastAgents = useTeamStore.getState().agents;
    return useTeamStore.subscribe((s) => {
      if (s.agents === lastAgents) return;
      lastAgents = s.agents;
      queueTeam();
    });
  }, []);
}
