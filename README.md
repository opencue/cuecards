<div align="center">

# cuecards

**Project profiles for Claude Code and Codex.**

Give each repository its own skills, MCP servers, and instructions.<br>
Run the coding agent you already use.

[Agent install](#install-with-an-agent) · [Manual install](#install) · [GitGuardex](https://github.com/opencue/gitguardex) · [Profile catalog](#the-catalog) · [Compare tools](#how-it-compares) · [Community](https://cuecards.cc)

[![npm version](https://img.shields.io/npm/v/cue-ai)](https://www.npmjs.com/package/cue-ai)
[![MIT license](https://img.shields.io/github/license/opencue/cuecards)](LICENSE)

</div>

## Why cue

| **Per-repo profiles** | **Your existing agent** | **Preview first** |
| --- | --- | --- |
| Pin a profile with the skills, MCP servers, and rules each repo needs. | Launch Claude Code or Codex with the selected profile. | See what the profile loads before pinning it. |

## Install with an agent

**Copy the prompt below** with the copy button in the top-right of the block.
Paste it into Claude Code, Codex, or another coding agent opened in your project.

```text
Install cue (https://github.com/opencue/cuecards) on this machine and set it up
for this project.

1. Check Node.js 20+, npm, and an installed Claude Code or Codex CLI. Stop and
   tell me if a prerequisite is missing.
2. Check whether cue is already on PATH (`command -v cue`, or `Get-Command cue`
   in PowerShell). If it is, skip to step 4.
3. Ask me before installing anything, then run: `npm install -g cue-ai`
4. Run `cue auto-detect --json`. Show me the profile suggestions it returns and what
   each one is for, and let me pick one — don't choose for me.
5. Explain the project, shim, and PATH changes below. Only after I approve,
   run `cue setup --profile <the one I picked> --yes`. That pins the profile,
   installs the shim that makes `claude`/`codex` load it, and — if needed —
   configures the shim directory on PATH (shell rc on Linux/macOS, Current User
   PATH on native Windows) so the shim takes effect. It will not enable telemetry and will not install
   third-party skills. If it exits non-zero, stop and show me the output
   instead of continuing to step 6.
6. If it prints PATH guidance, show it verbatim — the shims do nothing until that
   line is added.
7. Verify with `cue --version` and `cue current`. In a fresh shell, check
   whether `claude` or `codex` resolves to the Cue shim using `command -v`
   (or `Get-Command` in PowerShell). Report the pinned profile and the
   resolved path. Mention that `cue shell uninstall`
   undoes the shim, or `npm uninstall -g cue-ai` removes the CLI package.

Do not install anything without asking me first.
```

## Quick start
<a id="install"></a>

Requires Node.js 20+ and an existing [Claude Code](https://github.com/anthropics/claude-code)
or [Codex](https://github.com/openai/codex) installation. In an API repository:

```sh
npm install -g cue-ai
cue setup --profile backend
cue current --plan --agent claude
cue launch claude --cue-profile backend
```

- **Launch as usual.** Use `codex` in the last two commands if that's your agent.
  Setup pins the profile, installs launch shims, and can update your PATH. Once the
  shims are on PATH, run `claude` or `codex` as usual. Cue also runs on its own.
- **Preview a profile.** The plan explains the selection and lists local, missing,
  deferred, and remote resources. Try `cue current --plan --profile backend`
  before pinning anything. The preview installs and writes nothing.
- **Check for updates.** For global npm installations, interactive starts check
  at most once a day. Press `y` then Enter to update and resume the same command,
  or Enter to skip. CI, scripts, and previews do not prompt. Set
  `CUE_NO_UPDATE_CHECK=1` to turn the check off. Run `cue update --check` to see
  the installed and latest npm versions and release notes, or `cue update` to
  confirm and install the update.

[Install with an AI agent](setup/agent-prompt.md) · [macOS](setup/macos.md) · [Linux](setup/linux.md) · [Windows](setup/windows.md) · [Shell setup and removal](docs/shell-setup.md)

## Works best with GitGuardex

Cue decides **what each agent starts with** by loading a profile with skills,
MCP servers, and rules. GitGuardex coordinates **where agents work and how many
heavy jobs they can run at once**. [GitGuardex on GitHub](https://github.com/opencue/gitguardex)

<img src="https://raw.githubusercontent.com/opencue/cuecards/main/docs/assets/cue-gitguardex.svg" alt="Cue supplies profiles to agent sessions. GitGuardex manages worktrees, file locks, the memory queue, and the gated finish on the way to a PR." width="760">

- **Branches and checkouts.** Give each agent its own branch and isolated worktree.
- **Files.** Claim files before editing with `gx locks claim` so agents can see who owns the files they need.
- **RAM.** `gx run-heavy` queues builds and tests across sessions based on available memory. `gx mem-doctor` shows RAM, swap, and queue capacity.
- **Gated finish.** `gx branch finish --gate-review` requires AI review and passing CI before merge.

The `core` profile ships `heavy-queue-guard` for Claude Code's Bash tool. It blocks
unqueued `tsc`, `vitest`, `jest`, `vite build`, `next build`, and package-manager
`test`, `build`, or `typecheck` scripts and tells the agent to retry through `gx run-heavy`.
When five sessions try to run `tsc` at once, the queue admits jobs as memory allows.
Without `gx` on PATH, the hook fails open and commands run as usual.

```sh
npm install -g @imdeadpool/guardex
```

## Profile demos

<img src="https://raw.githubusercontent.com/opencue/cuecards/main/docs/assets/profile-flow.svg" alt="Cue launch: select a profile, prepare its runtime, then start the agent" width="760">

These recordings run the real Cue CLI. The Codex process is simulated: it
checks that Cue handed it a generated config, then prints a sample response.
The recordings use local resources only and make no model calls.

### Start with `core`

`cue launch codex --cue-profile core` skips the picker and starts with the
baseline profile.

<img src="https://raw.githubusercontent.com/opencue/cuecards/main/docs/assets/profile-core.gif" alt="Cue launches the core profile; simulated Codex confirms that config.toml was loaded" width="760" loading="lazy">

### Stack `backend` and `frontend`

`cue launch codex` opens the picker. Press `/` to search, Space to add or remove
a profile from the stack, and Enter to launch with the selection.

<img src="https://raw.githubusercontent.com/opencue/cuecards/main/docs/assets/profile-stack.gif" alt="Cue's picker combines backend and frontend, then simulated Codex confirms the resulting runtime" width="760" loading="lazy">

To re-record, [set up the development checkout](CONTRIBUTING.md), then run
`vhs docs/demos/core.tape` and `vhs docs/demos/stack.tape` from its root with
[VHS](https://github.com/charmbracelet/vhs).

## How it works

A **cuecard** is a reusable profile. For example, pin `backend` in an API repo
and `frontend` in a web app. Cue prepares each profile's runtime and starts
your existing agent with it. No daemon. [See the launch flow](docs/launch.md).

The picker can suggest profiles and skills from project signals; it installs
nothing. Set `CUE_PROFILE_ADVISOR=off` for local-only matches.

## The catalog

Start with `core` for a minimal baseline, `backend` for API work, or
`frontend` for UI work. Use `cue auto-detect` for a suggestion, or `cue list`
to browse available profiles. [See the full catalog](docs/data/profiles.md).

### Share a profile

```sh
cue export backend --portable --output team.cue.yaml
cue import team.cue.yaml                           # preview sources and changes
cue import team.cue.yaml --apply --name team-backend
```

Portable exports pin skill versions and omit profile environment settings.
Import previews do not write anything; applying never overwrites a profile.
Review the sources before using a shared profile.

## Skills and rules

Requires Cue 0.11.0 or newer.

```sh
cue discover search --skills-sh react   # find a skill without installing it
cue ruler --rulesync --check            # check a Rulesync project for drift
```

On the current source branch, `cue mcps search filesystem` searches the
official MCP Registry without installing or configuring a server.

[Integration setup and limits](docs/skill-and-rule-integrations.md) · [Independent review gate](docs/review-visibility.md)

## How it compares

| Use | When you want to… |
| --- | --- |
| **Cue** | Choose the context an agent starts with in each repository. |
| [HarnessKit](https://github.com/RealZST/HarnessKit#-kits) | Distribute a portable kit of skills, rules, and other project assets. |
| [Vercel Skills](https://github.com/vercel-labs/skills) | Find and install a standalone skill. |
| [MCP Registry](https://github.com/modelcontextprotocol/registry) | Find published MCP servers before choosing what to configure. |
| [Rulesync](https://github.com/dyoshikawa/rulesync) | Generate several agents' native config files from one project source. |

[Compare features across all projects](docs/alternatives.md#feature-comparison).

## Contributing

[Open an issue](https://github.com/opencue/cuecards/issues), submit a profile,
or run the CLI from source with `bun run src/index.ts --help` after
`bun install`.

[MIT license](LICENSE) · [Source and installation guide for coding agents](AGENTS.md)
