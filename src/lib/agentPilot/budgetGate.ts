import { useAgentPilotStore } from "../../store/useAgentPilotStore";
import { budgetLevel, dayKey, spendOn } from "./usage";

/** True when the space spent its daily budget and asked Maquina to stop acting by itself (fixes, reviews, queued
 * tasks). Kept apart from the runtime so the terminal controller can ask without importing it. */
export function automationPaused(workspaceId: string): boolean {
  if (!workspaceId) return false;
  const state = useAgentPilotStore.getState();
  const budget = state.budgets[workspaceId];
  if (!budget?.pauseAutomation) return false;
  return budgetLevel(spendOn(state.ledger, dayKey(Date.now()), workspaceId), budget).level === "over";
}
