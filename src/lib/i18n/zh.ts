import { build } from "./build.ts";
import shell from "./parts/shell.ts";
import settings from "./parts/settings.ts";
import studio from "./parts/studio.ts";
import director from "./parts/director.ts";
import widgets from "./parts/widgets.ts";
import voice from "./parts/voice.ts";
import misc from "./parts/misc.ts";
import bots from "./parts/bots.ts";
import terminal from "./parts/terminal.ts";
import integrations from "./parts/integrations.ts";
import marketplace from "./parts/marketplace.ts";
import desktop from "./parts/desktop.ts";
import workbench from "./parts/workbench.ts";
import terminalextras from "./parts/terminalextras.ts";
import terminalpilot from "./parts/terminalpilot.ts";
import spaces from "./parts/spaces.ts";
import phoneNotes from "./parts/phoneNotes.ts";
import androidApps from "./parts/androidApps.ts";
import interfaceTexts from "./parts/interface.ts";

/** Spanish text -> Simplified Chinese. A key with {name} placeholders matches any text there. */
const zh: Record<string, string> = build([shell, settings, studio, director, widgets, voice, misc, bots, terminal, integrations, marketplace, desktop, workbench, terminalextras, terminalpilot, spaces, phoneNotes, androidApps, interfaceTexts], 2);
export default zh;
