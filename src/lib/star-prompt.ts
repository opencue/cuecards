import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readSessionEvents } from "./analytics";
import { configDir } from "./config-paths";

export const STAR_REPO = "opencue/cuecards";

function flagPath(): string {
  return join(configDir(), ".star-prompted");
}

export function hasStarResponse(): boolean {
  return existsSync(flagPath());
}

export function recordStarResponse(): void {
  mkdirSync(configDir(), { recursive: true });
  writeFileSync(flagPath(), new Date().toISOString());
}

/** Takes the one ask: true for a single caller, even when several sessions try at once. */
export function claimStarAsk(): boolean {
  mkdirSync(configDir(), { recursive: true });
  try {
    writeFileSync(flagPath(), new Date().toISOString(), { flag: "wx" });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

export function shouldAskForFeedback(interactive: boolean): boolean {
  return interactive && process.env.CUE_NO_STAR_PROMPT !== "1" && !hasStarResponse() &&
    readSessionEvents().filter(event => event.event === "start").length >= 10;
}

export const FEEDBACK_ASK_START = "\n<!-- cue:feedback-ask -->\n";
export const FEEDBACK_ASK_END = "<!-- /cue:feedback-ask -->\n";
export const FEEDBACK_ASK = FEEDBACK_ASK_START +
  "After the user's task, never mid-task, run `cue star --check` right before asking and continue only if it prints `ask`; " +
  "it does so once, for one session. " +
  "Say cue is asking once whether they want to star opencue/cuecards or send feedback. Act only on an explicit yes. " +
  "Run `cue star --yes` to star, or `cue star --no` if they decline or ignore the ask. " +
  "For feedback, save with `cue feedback --message`, show the exact `cue feedback --share <id> --dry-run` " +
  "preview, then share only after they approve that text. Record the response with `cue star --no`.\n" +
  FEEDBACK_ASK_END;
