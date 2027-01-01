---
summary: Cue profile resolution, runtime materialization, and agent execution.
read_when: Changing or debugging launch, profile resolution, or runtime isolation.
---

# cue launch flow

> **cue — Agent Profile Manager for Claude Code & Codex.** This doc explains the
> resolve → materialize → exec hot path that runs every time you type `claude`
> or `codex` in a shell where `cue shell install` has been run.

---


When you type `claude` or `codex` in a shell where `cue shell install` has
been run, the shim at `~/.local/bin/claude` (or `codex`) delegates immediately
to `cue launch <agent> "$@"`. This is the hot path:

```
~/.local/bin/claude
   └─exec──► cue launch claude $@
                  │
                  ▼
            1. resolve(cwd)       ← pick a profile name
                  │
                  ▼
            2. picker (first time) ← TUI opens if no profile resolved
                  │
                  ▼
            3. materialize(profile) ← build ~/.config/cue/runtime/<profile>/claude/
                  │
                  ▼
            4. exec real claude    ← with CLAUDE_CONFIG_DIR set
```

Interactive launches that spend more than 250 ms preparing the runtime show
a one-line loader on stderr. Elapsed seconds appear after three seconds.
Set `NO_COLOR` for plain text or `CUE_REDUCED_MOTION=1` for a static label.

After ten recorded session starts, eligible interactive launches add a
one-time request to the agent's guidance. The agent asks after the user's
task ends. Set `CUE_NO_STAR_PROMPT=1` to opt out. `cue star --yes` stars
`opencue/cuecards` through `gh`, and `cue star --no` records a decline.
`cue star --check` says whether this session may ask, and hands out that one
ask only once. Launch checks
eligibility locally and refreshes the guidance without rebuilding the runtime.

Use `cue feedback --message "<text>" [--kind bug|idea|praise|other] [--json]`
to save feedback locally and get its ID. To share, first run
`cue feedback --share <id> --dry-run` and show the user the redacted title and
body. Once they approve that exact text, `cue feedback --share <id> --yes`
posts it as an issue under their GitHub identity.

## Start an isolated GitGuardex task

In a GitGuardex-managed repository with `gx` on PATH:

```sh
cue work "Fix the checkout tests"
cue work "Fix the checkout tests" --task-id checkout-tests --agent claude --profile backend
```

`cue work` asks GitGuardex to create or reuse a task worktree without moving
changes from the source checkout. It starts Codex by default, carries the Cue
profile selected in the source directory (or `--profile`), and passes the title
as the initial prompt. With no explicit ID, the title determines the ID; supply
`--task-id` on the first invocation to keep that identity if the title changes.
Reuse the same ID and agent after the previous writer exits. GitGuardex owns
worktree reuse and file claims; the command does not transfer ownership, open
PRs, or merge. If Guardex is inactive or creation fails, no agent is launched.
Normal `claude`, `codex`, and `cue launch` calls do not create worktrees.

## Resolve precedence

Profile resolution stops at the first match, in this order:

1. `--cue-profile <name>` flag passed to `claude` (or `cue launch`).
2. `.cue.profile` file found by walking up from cwd; walk stops at the git
   repo root or `$HOME`, whichever comes first.
3. `~/.config/cue/repo-defaults.json` — a JSON map of git-repo-root absolute
   paths to profile names, consulted when cwd is inside a git repo.
4. `~/.config/cue/default-profile` — single-line file with a global default.
5. TUI picker — opens when none of the above matched.

## Picker

On a bare interactive `claude` or `codex` launch, the picker opens in the
terminal unless Cue automatically detects a project type such as KiCad. Arrow
keys navigate; Enter selects. By default the chosen profile is
written to `.cue.profile` in the current directory. Launches with agent arguments
keep resolving that pin automatically so scripts and one-shot commands do not
stop for input. Pass `--cue-profile <name>` to skip the picker for a bare launch,
or `--cue-pick` to force it for a launch that has arguments.

When `CUE_REAL_CODEX` configures a wrapper, a launch with only `--madmax` and
optional inline config flags (`-c=…` or `--config=…`) also counts as bare.
Prompts and subcommands such as `codex resume` keep their usual behavior.

In the default picker, press `/` to search profile names and descriptions.
Join keywords with `+` (for example, `vercel+postgres`) to require every term,
then use Space to add or remove the highlighted profile.
In the profile list, the chevron marks keyboard focus and the filled circle
marks selected profiles. The footer previews what Enter will launch; Enter does
nothing until at least one profile is selected.

On terminals at least 100 columns wide and 22 rows high, a side panel follows
keyboard focus and previews the profile's description, skills, and tools. It
shows only new resources when it can compare against the selected stack.

## Skill limit for stacked profiles

A composite selector (`a+b+c`, including a Default built from several parts)
may load at most **150 skills** in total. Every skill adds its frontmatter to
the agent's startup context and its files to the runtime dir, so a stack of a
dozen profiles makes the agent start slowly. Over the limit, `cue launch`
refuses with exit code 1 and lists the skills per profile, largest first, so
you can see which profile to drop. A single profile is never limited.

- `CUE_MAX_SKILLS=<n>` sets another limit; `CUE_MAX_SKILLS=off` (or `0`,
  `false`, `no`, `none`) disables it; any other value warns and keeps 150.
- Parts overlap (most inherit `core`), so the per-profile numbers add up to
  more than the total that is checked.

## Materialize

Given a resolved profile, cue builds (or reuses) a fully isolated config tree:

```
~/.config/cue/runtime/<profile>/claude/
├── .cue-hash       sha256(resolved profile JSON, sorted keys)
├── settings.json   enabledPlugins, mcpServers
├── CLAUDE.md       profile stamp + user's ~/.claude/CLAUDE.md appended
└── skills/         symlinks to skill dirs in resources/skills/
```

The hash is checked before any writes. If the profile hasn't changed since the
last run, materialize is a no-op (sub-millisecond). When the profile changes,
cue writes to a sibling `.tmp` directory and atomically swaps it in, so a
concurrent running session never sees a partial state.

With Authmux, Claude's runtime `projects/` link resolves directly to the
account's transcript directory, so another launch's temporary config can be
removed on exit without interrupting active sessions' transcript writes.

In an interactive terminal, Cue waits 250 ms before drawing a progress line.
That line updates in place, fits the terminal width, and is cleared before
warnings or agent output appear. Fast launches and non-interactive runs do not
show it.

For Codex the shape is identical under `runtime/<profile>/codex/` with
`CODEX_HOME` and a `config.toml` instead of `settings.json`.
When reopening an already-built Codex profile in a terminal, Cue uses the
local remote-skill cache instead of waiting for downloads. It warns about any
uncached skills. Cold or invalidated runtimes still fetch as usual. To fetch
missing skills on the next launch, run `CUE_NPX_FORCE=1 cue launch codex` from
the project (or rematerialize with `cue launch codex --rematerialize`).

The Codex `config.toml` inherits the top-level keys, `[features]`, the `[skills]`
table (e.g. `include_instructions`) and `[[skills.config]]` from
`~/.codex/config.toml`. Without `skills.include_instructions = true` Codex sends
no skill list at all, so the core profile sets it in its `codex:` block.
In a profile write it as a table (`codex: { skills: { include_instructions: true } }`);
dotted `skills.*` keys are rejected so inheritance precedence stays unambiguous.

Choose a model and reasoning effort in Codex once per profile and account.
Cue keeps that selection when refreshing skills, instructions or MCPs, even
on `--rematerialize`. A change to the **effective** model or effort defaults
in the base config or the profile resets the pair, so an old effort is not
silently paired with a new model. Cue records the generated defaults in
`.cue-codex-defaults.json` inside that runtime; it never writes the selection
back to `~/.codex/config.toml`. Existing configured profiles keep their current
selection on the first rebuild after upgrading. Edits to `~/.codex/AGENTS.md`
also refresh the generated instructions at the next launch.

Codex discovers your personal installs under `~/.agents/skills` automatically
in every profile, including symlinks. No second install or profile edit is
needed. Your own `[[skills.config]]` overrides still apply. Only install skills
you trust there; their descriptions count against Codex's context budget.

Repository `.agents/skills` stay disabled unless they resolve to the **same
file** as a personal or active profile skill. Sharing a name is not enough.
If you retarget a profile skill's own source link without any other change,
run `cue launch codex --rematerialize` once to refresh that list.

### Plugin versions, leftovers and timing

A rebuild does not copy a cached plugin version that Claude Code replaced over a day ago,
that no install refers to and that no running session uses.

`cue gc`, and the daily cleanup after a session, also delete unfinished builds
(`<agent>.tmp.*`) older than a day. A leftover with anything cue did not generate, such as
transcripts or session state, is kept. `cue gc --dry-run` lists what would go.

After a rebuild, cue prints where the time went. `CUE_TIMING=1` prints it on every launch:

```
[cue] ready in 8.1s · menus 4.2s · plugin copy 2.1s · plugin checks 0.4s · other 1.4s
```

### Remote skills and the MCP menu

When a repository in `skills.npx` no longer has one of the requested skills, the others are
still loaded. cue does not fetch the missing names again until a cooldown ends (6 hours at
first). A corrected name is fetched on the next launch, and `CUE_NPX_FORCE=1` retries at once.

The MCP menu does not open when every server it would list was down at the last
`cue mcps measure` and no active skill uses it. `--cue-pick-mcps` always opens it.

### User skills

Skills you keep outside cue's library (for example cloned from GitHub) can join
every profile: link each skill directory into `~/.config/cue/user-skills/`.

```bash
mkdir -p ~/.config/cue/user-skills
ln -s ~/src/founder-skills/skills/pricing-strategist ~/.config/cue/user-skills/
```

Every entry whose target holds a `SKILL.md` is linked into the runtime's flat
`skills/` dir for Claude Code and Codex alike. A profile skill with the same
name wins. Adding or removing a link rebuilds the runtime on the next launch.
The folder is machine-local; shipped profiles never reference it.

A profile takes every user skill unless it names the ones it wants:

```yaml
userSkills: [pricing-strategist]   # only this one; [] takes none
```

### Your own MCP servers

`~/.config/cue/mcps.json` adds servers to cue's catalog. It has the same shape as Claude Code's `.mcp.json`:

```json
{
  "mcpServers": {
    "my-server": {
      "type": "http",
      "url": "https://example.com/mcp",
      "headers": { "Authorization": "Bearer ${MY_TOKEN}" }
    }
  }
}
```

List the id under `mcps:` in a profile to load it. An entry replaces a shipped server with the same id, for Claude Code
and Codex. Write secrets as `${VAR}`, never as plain text.

Codex does not expand `${VAR}` itself. cue translates `Authorization: Bearer ${VAR}`, a header whose whole value is
`${VAR}`, and an `env` entry named after its variable (`"API_KEY": "${API_KEY}"`). Other references, for example inside
`url` or `args`, work in Claude Code only. So does a server with `"type": "sse"`: Codex has no SSE transport.

When `CUE_REAL_CODEX` wraps a materialized Codex launch in Oh My Codex, Cue
declares that it owns this runtime. An OMX version that supports
`OMX_DEFERRED_UPDATE_SETUP=external` still updates after you accept and exit,
but does not run `omx setup` over the Cue-generated config and skill symlinks.
Bypassed launches do not set this option.
On Unix, an absolute path to an `omx` wrapper also gets lifecycle hooks in the
generated Codex home so its HUD can show native Codex subagents. Use Codex's normal
`/hooks` review to trust the new hooks; Cue does not approve them for you.

## Loading another profile from a running agent

`cue summon <profile>` soft-loads the profile persona and readable skill
playbooks into the current Claude or Codex conversation and pins
`.cue.profile`. Add `--with-active` when the requested profile should augment,
rather than replace, the running profile:

```bash
cue summon coolify --with-active
cue summon coolify --with-active --json
```

MCP servers and native commands are fixed when the agent process starts, so
they cannot be injected honestly into that process. The command therefore
returns `reexec_cmd`: Claude uses native continuation under the materialized
profile; Codex starts a newly materialized profile with a prompt pointing to
the current rollout file (`resume_mode: transcript-handoff`). This preserves
the work context without claiming that a new profile's tools appeared inside
the already-running Codex process. Use `--agent claude|codex` only when automatic
detection from `CUE_AGENT` is unavailable.

## Per-profile memory (claude-mem)

cue ships the [claude-mem] plugin in `core`, so most profiles inherit
cross-session memory. By default claude-mem keys its entire store off one env
var (`CLAUDE_MEM_DATA_DIR`, default `~/.claude-mem`) and reaches its background
worker over a single TCP port — so every profile would share one memory pool,
*and* two profiles launched at once would cross-write through whichever worker
claimed the port first.

To keep each role's memory clean, `cue launch` injects a per-profile overlay
into the child environment (right before exec'ing the agent):

```
CLAUDE_MEM_DATA_DIR        ~/.claude-mem/profiles/<profile>
CLAUDE_MEM_CHROMA_ENABLED  false   # SQLite-only — no Chroma daemon, no :8000
CLAUDE_MEM_WORKER_PORT     30000 + 2·slot
CLAUDE_MEM_SERVER_PORT     30000 + 2·slot + 1
```

Ports come from a small cue-owned registry at `~/.claude-mem/cue-ports.json`
that assigns each profile the lowest free slot on first launch, so concurrent
profiles never collide. The logic lives in `src/lib/claude-mem-env.ts`.

**New profiles start with empty memory** by design — that is the isolation. To
carry your existing global history into one profile instead, seed it:

```bash
cue mem seed <profile>          # copy ~/.claude-mem into the profile's store
cue mem status                  # data dir, ports, DB size, worker state
cue mem ports                   # the slot registry (flags any collision)
cue mem path <profile>          # print a profile's CLAUDE_MEM_DATA_DIR
```

Opt out for a shell with `CUE_CLAUDE_MEM_ISOLATE=0` (claude-mem then uses its
own default store). cue also stands down automatically if you set any of
`CLAUDE_MEM_DATA_DIR` / `CLAUDE_MEM_WORKER_PORT` / `CLAUDE_MEM_SERVER_PORT`
yourself, so hand-managed setups win.

[claude-mem]: https://github.com/thedotmack/claude-mem

## Profile icons (emoji + Kitty inline images)

Each profile can declare two icon fields:

- `icon: "🦊"` — a 1-2 char emoji shown in any terminal (the picker label)
- `iconImage: "logo.png"` — a path (relative to the profile dir) to a real
  PNG/JPG logo. Rendered inline via the [Kitty graphics protocol] when the
  picker detects a Kitty terminal; otherwise falls back to the emoji.

[Kitty graphics protocol]: https://sw.kovidgoyal.net/kitty/graphics-protocol/

### Detection

Cue tries, in order:

1. `CUE_KITTY=1` env var — explicit opt-in (recommended for tmux setups)
2. `CUE_DISABLE_KITTY_IMAGES=1` — explicit opt-out
3. `TERM=xterm-kitty` or `KITTY_WINDOW_ID` set — direct Kitty
4. `KITTY_PID`, `TERM_PROGRAM=kitty`, `LC_TERMINAL=kitty`
5. Inside tmux/screen: walk `/proc/<pid>/comm` parent chain looking for a
   `kitty` process (works only when not detached behind a tmux server)

### tmux setup

When inside tmux, two things are required for Kitty images to render:

1. **`set -g allow-passthrough on`** in `~/.tmux.conf` (default in tmux 3.3+).
   This forwards graphics-protocol escapes from cue down to the terminal —
   but **note**: tmux's passthrough is one-way. Terminal responses (used by
   the auto-probe) do *not* reliably travel back, so the probe usually
   times out inside tmux even when Kitty is the actual frontend.
2. **Set `CUE_KITTY=1` explicitly** so cue skips the probe and trusts the
   signal:
   ```bash
   # in ~/.bashrc (set unconditionally if you primarily use Kitty)
   export CUE_KITTY=1

   # also tell tmux to expose it to existing panes
   tmux set-environment -g CUE_KITTY 1
   ```
   If you also use non-Kitty terminals occasionally, override per-session
   with `CUE_DISABLE_KITTY_IMAGES=1 claude` to force emoji fallback.

If the wrapped passthrough sequence renders as garbage in your terminal, set
`CUE_DISABLE_KITTY_IMAGES=1` to fall back to emoji icons.

## Multi-account / credentials persistence

When `CLAUDE_CONFIG_DIR` is set in the environment **before** launching cue
(typically via a shell alias like `claude-account2`), cue treats this as
*account-alias mode*:

1. The path in `CLAUDE_CONFIG_DIR` is the **credentials source**.
2. cue copies `.credentials.json` from there into the materialized runtime so
   you don't have to log in again.
3. cue reads the source's `settings.json` and merges the profile's plugins +
   MCPs on top — preserving `permissions`, `trustedDirectories`, and
   `skipAutoPermissionPrompt` from the account.
4. Both files are refreshed on every launch (even on cache hit) so switching
   accounts on the same profile doesn't leak settings between accounts.
5. The picker is **always shown** in account-alias mode, with the previously
   pinned profile on top — so each session can use a different profile
   without losing the auth.

Example alias:

```bash
alias claude-account2="CLAUDE_CONFIG_DIR=$HOME/.claude-accounts/account2 cue launch claude"
```

The detection compares `realpath(CLAUDE_CONFIG_DIR)` against
`realpath($HOME/.claude)` — so trailing slashes and symlinks don't accidentally
trigger account-alias mode.

## Project loadout (skill filtering)

On profiles with ≥ 25 local skills, launch classifies each skill against the
project's signals (nested `package.json` dependencies, framework/tool markers
from `project-scanner`, plus the skill ref's `when:` condition) and
materializes only the matching **full** set. The rest are **deferred**:
excluded from the skills dir — which removes their always-on frontmatter
cost — but listed in one generated `cue-deferred-skills` index skill the agent
can consult to Read any deferred skill's real SKILL.md on demand.

The split persists per project in `~/.config/cue/loadouts.json` and is
recomputed when the profile's skill set or the project's signals change.
Because the MCP step runs after the loadout, skill→MCP `needed` sets — and
the interactive MCP toggle's initial suggestion — become project-aware too.
On the interactive profile card, **press Enter** to launch the shown stack.
If the Claude Code MCP toggle also opens, **press Enter** to accept the
current MCP selection. A remembered selection normally skips that step.

Controls: `--cue-full` (this launch loads everything), `CUE_LOADOUT=off`
(disable globally), `cue loadout` (show skill IDs grouped by availability),
`cue loadout keep|defer <id…>`,
`cue loadout on|off`, `cue loadout reset`.

## Bypass paths

- `claude --cue-profile frontend` — skip resolve, use `frontend` directly.
- `claude --cue-pick` — always open the picker (ignore pin files).
- `claude --cue-pick-mcps` — re-open the MCP toggle even with a remembered
  choice. `CUE_ALWAYS_PICK_MCPS=1` does this on every interactive launch —
  the "ask me about MCPs, never about the profile" setup (pair it with
  `CUE_ALWAYS_PICK` unset). Unlike the flag, it stays closed when every listed
  server was last found down and no skill needs one.
- `CUE_BYPASS=1 claude` — exec the real binary directly; no resolve, no
  materialize, no profile.
- Absolute path (`/usr/local/bin/claude`) — bypasses the shim entirely via PATH.

### What `CUE_BYPASS=1` does, exactly

`cue launch` short-circuits before anything else: it locates the real binary
(the same PATH walk as a normal launch, skipping cue's shims) and execs it with
the agent's own arguments, returning the child's exit code. Nothing is resolved,
no picker opens, no runtime is materialized, `CLAUDE_CONFIG_DIR` / `CODEX_HOME`
are left alone.

Edges worth knowing:

- **Exactly `1`.** `CUE_BYPASS=true` is not a bypass.
- **cue's own flags are still stripped**, not forwarded — `--cue-profile`,
  `--cue-pick`, `--dry-run` and friends are cue's vocabulary, and the agent
  would choke on them. Under a bypass they simply do nothing.
- **The recursion counter still applies.** `CUE_LAUNCHING` is incremented on the
  child, so a shim that somehow execs back into cue is still bounded by
  `MAX_LAUNCH_DEPTH` instead of forking without end.
- **It is inherited.** Every process under a bypassed session sees the flag, so
  nested `claude` calls bypass too. That is the point when cue's own internals
  spawn a classifier; it is worth remembering when debugging interactively.

See the full spec at
[docs/superpowers/specs/2026-05-22-cue-agent-profile-manager-design.md](./superpowers/specs/2026-05-22-cue-agent-profile-manager-design.md).

## Memory while a session runs

On Linux and macOS cue starts the agent and then replaces its own Node process with a small Perl program, with the same
process id and name. It waits for the agent, starts Node for a moment when a login file changes, and once more at the
end to bring logins home and clean up. A HUP or TERM goes on to the agent, and the clean-up waits until the agent has
really ended. Node waits itself, as on Windows, when it is older than 22.15, when there is no
Perl, or with `CUE_LAUNCH_WAITER=0`.

## MCP servers that start on first use

In Claude Code runtimes, `codegraph`, `context7` and `ego-browser` are started by `bin/cue-mcp-lazy`. It answers the
start-up questions (server info, tool list) from what the server said last time and starts the real server on the first
call. After 10 idle minutes it stops the server; the next call starts it again. An unused server then takes about 8 MB
instead of 50–100 MB. The first session with a new server, version or setting starts it right away to learn its tools.
With MCP 2026-07-28 it also keeps the client's open subscription and hands it to every server it starts.

`CUE_LAZY_MCP=0` at launch turns this off; `CUE_LAZY_MCP=context7,my-server` chooses other servers. Leave out servers
that must run from the start, such as `context-mode`, whose hooks check for it. Needs Python 3; without it the servers
start as before.
