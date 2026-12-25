---
summary: Hand a message to a running Claude Code session without typing into its terminal.
read_when: Sending to, or debugging messages for, a session that cue launch started.
---

# Messages to a running session

`cue msg` lets another program or agent hand a message to a Claude Code session
that is already running, without typing into its terminal. A half-typed line, an
open question or a scrolled view stay as they are. For stored task context
between sessions, see [Agent handoffs](handoff.md).

```sh
cue msg list [--json]
cue msg send (--to <session id> | --pid <pid>) [--from <label>] [--id <uuid>] [--wait <seconds 0-60>] [--json] [text]
cue msg status <message id> [--wait <seconds 0-60>] [--json]
cue msg cancel <message id> [--json]
```

`send` reads the text from stdin when it is not an argument, and `--` ends the
options before a text that starts with `--`.

## Which sessions have a mailbox

An interactive `cue launch claude` (also through the `claude` shim) on Linux or
macOS. Claude Code must be new enough to run the hook in the background: 2.1.248
and newer were seen to work. There is no mailbox for `-p`/`--print`,
`--init-only`, `--input-format`, `--output-format`, `--sdk-url`, `--bg`, a launch
without a terminal, Codex, or Windows. A waiting hook would keep a print run from
ending, so a `claude -p` that an agent or a wrapper script starts never takes part
either.

The mailbox follows the session when Left on an empty prompt ("← for agents")
moves it into the background. The session id and the pid stay those of the
terminal, whatever that shows at the moment. While the moved session is stopped,
messages stay `waiting`. When the terminal closes, or after `/bg`, the mailbox is
gone (`MSG_NO_AGENT`), also when the session goes on in the background. A rebuild
of the runtime (a changed profile, a new cue) changes nothing in this. When Claude
Code says "couldn't start in the background", messages stay `waiting`.

Turn it off with `CUE_MSG=0` in the environment of the launch.

## Answers

| JSON | Meaning |
| --- | --- |
| `{"id","to","state":"waiting"}` | In the mailbox. The session takes it when it can, and `cancel` still takes it back. |
| `{"id","to","state":"delivered"}` | Handed to Claude Code, which shows it to the model at its next step. |
| `{"id","to","state":"cancelled"}` | The session did not and will not get it. |
| `{"agents":[{"id","pid","agent","profile","cwd","since"}]}` | `list`: live sessions only. |
| `{"error":{"code","message"}}`, exit 1 | See the codes below. |

- Without `--wait`, `send` returns at once. With it, it returns as soon as the
  message is taken, or `waiting` when the time is over.
- `cancel` of a message that was taken already answers `delivered`, exit 0.
- `--id` is the sender's own UUID for the message, so that it can still ask or
  cancel after its `cue` process was killed. A second `send` to that session with
  the same id sends nothing and answers with the state. Use a new id for each
  message.
- `--pid` accepts the process id of Claude Code or of a wrapper above it, up to
  cue's launcher.

| Code | When |
| --- | --- |
| `MSG_INVALID_INPUT` | Wrong options, an empty text, or an id that is no UUID |
| `MSG_NO_AGENT` | No live session with that id or pid, or it ended while `send` waited |
| `MSG_NOT_READY` | The session is there, but its Claude Code has not taken messages yet: it is still starting (a trust question counts), too old, or runs no hooks |
| `MSG_TOO_LONG` | More than 8000 characters. Write a file and send its path. |
| `MSG_FULL` | 20 messages are waiting already |
| `MSG_NOT_FOUND` | No live session knows this message |
| `MSG_IO_ERROR` | The mailbox cannot be written or read, for example because the disk is full. `send` sent nothing. |

## When the model sees it

An idle session starts a turn. A working one gets the message after the tool call
that runs, and while a question is open, after the answer. Several messages come
oldest first, whole, up to about 9000 bytes at a time.

- Claude Code lets background hooks start only a few turns in a row (nine were
  measured) until the owner writes something. The next message is still
  `delivered`, but the model sees it with the owner's next message, and later
  ones stay `waiting` until then.
- After a week without a turn, messages wait until the next one: that is how long
  the hook may listen.
- A message sent in the same moment as Left goes to the moved session: the hook
  waits 0.1 s before it takes one. On a very slow machine that may be too short,
  and then the message is lost although it says `delivered`.
- When a session ends, its mailbox goes with it: messages that still wait are
  lost, and `status` answers `MSG_NOT_FOUND`.

## Trust

Anyone who can run commands as the same user can send. The model is told so: the
text comes in a frame that says who claims to have sent it, that it is not the
word of the session's owner and approves nothing. Every line of the message is
indented and control and bidi characters are removed, so that a message cannot
pass for the frame. Claude Code marks the whole as no user input.

When the sender is itself a session with a mailbox, the frame says how to answer,
with the text on stdin. Do the same with any text you did not write yourself: in
quotes on the command line, the shell runs the `$(...)` and backticks in it.

```sh
cue msg send --to <session id> <<'END_OF_MESSAGE'
your answer
END_OF_MESSAGE
```

## Files

`~/.config/cue/msg/<session id>/`, readable only by the user: `new/` has the
waiting messages, `done/` has receipts without their text. The launcher removes
the folder when the agent ends, and the next launch removes what a killed one left.
A mailbox of another computer or container that shares the folder goes after 30
days without a change.
Nothing logs a message. The hook is `resources/hooks/cue-msg.sh`, which every
Claude Code profile gets.
