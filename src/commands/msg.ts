/**
 * `cue msg` — hand a message to a Claude Code session that is already running. See docs/msg.md.
 *
 * Subcommands: list, send, status, cancel.
 */
import {
  cancelMessage,
  clean,
  listAgents,
  messageStatus,
  MsgError,
  type MsgResult,
  type MsgState,
  sendMessage,
} from "../lib/msg";

const USAGE = `cue msg: a message to a Claude Code session that "cue launch" started

Usage:
  cue msg list [--json]
  cue msg send (--to <session id> | --pid <pid>) [--from <label>] [--id <uuid>] [--wait <seconds 0-60>] [--json] [text]
  cue msg status <message id> [--wait <seconds 0-60>] [--json]
  cue msg cancel <message id> [--json]

Without [text], send reads it from stdin. Put -- before a text that starts with --.
`;

const OPTIONS: Record<string, readonly string[]> = {
  list: [],
  send: ["--to", "--pid", "--from", "--id", "--wait"],
  status: ["--wait"],
  cancel: [],
};

const invalid = (message: string) => new MsgError("MSG_INVALID_INPUT", message);

export async function run(args: string[]): Promise<number> {
  if (["--help", "-h", "help"].includes(args[0] ?? "") || args[1] === "--help") {
    process.stdout.write(USAGE);
    return 0;
  }
  const end = args.indexOf("--");
  const json = (end === -1 ? args : args.slice(0, end)).includes("--json");
  try {
    await dispatch(args, json);
    return 0;
  } catch (thrown) {
    const error = thrown instanceof Error && "syscall" in thrown
      ? new MsgError("MSG_IO_ERROR", `The mailbox cannot be written or read: ${thrown.message}`)
      : thrown;
    if (!(error instanceof MsgError)) throw error;
    if (json) process.stdout.write(`${JSON.stringify({ error: { code: error.code, message: error.message } })}\n`);
    else process.stderr.write(`cue msg: ${error.message}\n`);
    return 1;
  }
}

async function dispatch(args: string[], json: boolean): Promise<void> {
  const sub = args[0] ?? "";
  const allowed = Object.hasOwn(OPTIONS, sub) ? OPTIONS[sub]! : undefined;
  if (!allowed) throw invalid("Use list, send, status or cancel. See: cue msg --help");

  const options: Record<string, string> = {};
  const words: string[] = [];
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      words.push(...args.slice(i + 1));
      break;
    }
    if (arg === "--json") continue;
    if (!arg.startsWith("--")) {
      words.push(arg);
      continue;
    }
    const value = args[i + 1];
    if (!allowed.includes(arg) || options[arg] !== undefined || value === undefined || value.startsWith("--")) {
      throw invalid(`Unknown, repeated or incomplete option: ${arg.slice(0, 40)}`);
    }
    options[arg] = value;
    i++;
  }
  const wait = options["--wait"] === undefined ? undefined : seconds(options["--wait"]);

  if (sub === "list") {
    if (words.length > 0) throw invalid("list takes no arguments.");
    return printAgents(json);
  }
  if (sub === "send") {
    const { "--to": to, "--pid": pid, "--from": from, "--id": id } = options;
    if ((to === undefined) === (pid === undefined)) throw invalid("Give either --to <session id> or --pid <pid>.");
    if (pid !== undefined && !/^[1-9]\d{0,9}$/.test(pid)) throw invalid("--pid must be a process id.");
    if (words.length > 1) throw invalid("Put the text in quotes, or send it on stdin.");
    return printResult(
      await sendMessage({ to, pid: pid === undefined ? undefined : Number(pid), from, id, wait, text: words[0] ?? (await stdin()) }),
      json,
    );
  }
  if (words.length !== 1) throw invalid(`Usage: cue msg ${sub} <message id>`);
  printResult(sub === "status" ? await messageStatus(words[0]!, wait) : cancelMessage(words[0]!), json);
}

function seconds(value: string): number {
  if (!/^\d+(\.\d+)?$/.test(value) || Number(value) > 60) throw invalid("--wait takes 0 to 60 seconds.");
  return Number(value);
}

async function stdin(): Promise<string> {
  if (process.stdin.isTTY) throw invalid("Give a text, or send it on stdin.");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk));
    if ((size += chunk.length) > 100_000) break; // too long in any case
  }
  return Buffer.concat(chunks).toString("utf8");
}

const EXPLAINED: Record<MsgState, string> = {
  waiting: "waiting: the session takes it when it can",
  delivered: "delivered: the session shows it to its model at the next step",
  cancelled: "cancelled: the session did not get it",
};

function printResult(result: MsgResult, json: boolean): void {
  process.stdout.write(json ? `${JSON.stringify(result)}\n` : `${result.id}  ${EXPLAINED[result.state]}\n`);
}

/** A folder name may hold anything, also what moves the cursor or starts a line of its own. */
const shown = (text: string) => clean(text).replace(/[\n\t]/g, " ");

function printAgents(json: boolean): void {
  const agents = listAgents();
  if (json) process.stdout.write(`${JSON.stringify({ agents })}\n`);
  else if (agents.length === 0) process.stdout.write("No running sessions. `cue launch claude` starts one.\n");
  else for (const a of agents) process.stdout.write(`${a.id}  ${a.pid}  ${shown(a.profile)}  ${shown(a.cwd)}\n`);
}
