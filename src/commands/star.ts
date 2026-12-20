import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { claimStarAsk, hasStarResponse, recordStarResponse, STAR_REPO } from "../lib/star-prompt";

const REPO_URL = `https://github.com/${STAR_REPO}`;
const USAGE = `Usage: cue star [--yes | --no | --check]\n${REPO_URL}\n`;

export async function run(args: string[]): Promise<number> {
  let choice = args[0];
  if (args.length === 1 && (choice === "--help" || choice === "-h")) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (args.length > 1 || (choice && !["--yes", "--no", "--check"].includes(choice))) {
    process.stderr.write(USAGE);
    return 1;
  }
  if (choice === "--check") {
    // Sessions of one profile share a guidance file, so each launch also marks
    // its own child env. Only a marked session may ask, and only the first one.
    process.stdout.write(
      hasStarResponse() ? "skip: already asked\n"
        : process.env.CUE_FEEDBACK_ASK === "1" ? (claimStarAsk() ? "ask: this is the one ask\n" : "skip: already asked\n")
          : "skip: no response recorded, but this session was not asked to prompt\n",
    );
    return 0;
  }
  if (!choice) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      process.stderr.write(USAGE);
      return 1;
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = await rl.question(`Star ${REPO_URL}? y/N > `);
      choice = /^y(es)?$/i.test(answer.trim()) ? "--yes" : "--no";
    } finally {
      rl.close();
    }
  }

  if (choice === "--yes") {
    const result = spawnSync("gh", ["api", "-X", "PUT", `user/starred/${STAR_REPO}`], {
      stdio: "ignore", timeout: 10000,
    });
    if (result.status !== 0) {
      process.stderr.write(`Could not star the repo. Star manually at ${REPO_URL}\n`);
      return 1;
    }
  }
  recordStarResponse();
  if (choice === "--yes") process.stdout.write("Starred! Thanks for supporting cue.\n");
  return 0;
}
