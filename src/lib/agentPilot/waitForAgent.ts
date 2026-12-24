import { keySequence, trustAnswer } from "../agentLaunch";
import { writePtyData } from "../tauriBridge";
import { agentHasDrawn } from "./handoff";
import { paneScreen } from "./runtime";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Waits until the new agent has drawn its own screen (not just its command line in the shell) and the screen has
 * stopped changing, at most `max` ms. Returns false when it never got there: the brief must not land in the shell.
 */
export async function waitForAgent(paneId: string, command: string, agentId: string, max = 90_000): Promise<boolean> {
  const started = Date.now();
  let last = "";
  let still = 0;
  let trusted = 0;
  while (Date.now() - started < max) {
    await sleep(500);
    const lines = paneScreen(paneId, 40);
    const screen = lines.join("\n");
    // a folder the agent has not seen yet: it asks first whether to trust it (the brief must not land in that question)
    const keys = trusted < 2 ? trustAnswer(screen) : null;
    if (keys) { trusted++; await writePtyData(paneId, keySequence(keys)); still = 0; last = ""; await sleep(1200); continue; }
    still = screen && screen === last ? still + 500 : 0;
    last = screen;
    if (Date.now() - started >= 2500 && still >= 1500 && agentHasDrawn(lines, command, agentId)) return true;
  }
  return false;
}
