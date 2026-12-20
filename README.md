<div align="center">

# cuecards

**A per-project runtime for Claude Code and Codex.**<br>Every repo starts its agent with exactly the skills, MCP servers and rules it needs.

[![npm version](https://img.shields.io/npm/v/cue-ai)](https://www.npmjs.com/package/cue-ai)
[![MIT license](https://img.shields.io/github/license/opencue/cuecards)](LICENSE)

</div>

<img src="https://raw.githubusercontent.com/opencue/cuecards/main/docs/assets/profile-suggest.gif" alt="In a Next.js repo, cue launch claude suggests core + nextjs from package.json; Tab cycles the suggestions, Enter accepts, then real Claude Code starts in that runtime, reads package.json and names the cue skills it will use" width="760">

<sub>cue reads the repo and suggests a profile (Tab = next suggestion). Enter accepts it and starts Claude Code with exactly those skills. [Stacking profiles demo](docs/assets/profile-stack.gif)</sub>

## Cue is a runtime

Your agent CLI reads one global config. Cue gives every profile its **own runtime**:
a separate config home built from that profile's skills, MCP servers, hooks and
instructions, plus your supported user config (user skills, base hooks). At launch it
points the real `claude` / `codex` at it (`CLAUDE_CONFIG_DIR` / `CODEX_HOME`). Each repo
picks its profile; repos on the same profile and agent (and account) share that runtime, and your global
config stays untouched.

```text
cd my-api && claude
  └─ cue: resolve profile  (.cue.profile → "backend")
  └─ cue: build runtime    ~/.config/cue/runtime/backend/claude/
        ├── CLAUDE.md       profile instructions + @~/.claude/CLAUDE.md
        ├── skills/         only this profile's skills
        ├── settings.json   hooks, permissions
        └── .claude.json    MCP servers
  └─ exec the real claude with CLAUDE_CONFIG_DIR set
```

The runtime is reused while its inputs stay the same and rebuilt when they change
(`--rematerialize` forces it). No daemon. [Launch flow in detail](docs/launch.md)

## Install with an agent

Paste this into Claude Code, Codex or any coding agent in your project. It asks before changing anything.

<details>
<summary>Show the install prompt</summary>

```text
Install cue (https://github.com/opencue/cuecards) on this machine and set it up
for this project.

1. Check Node.js 20+, npm, and an installed Claude Code or Codex CLI. Stop and
   tell me if a prerequisite is missing.
2. Check whether cue is already on PATH (`command -v cue`, or `Get-Command cue`
   in PowerShell). If it is, skip to step 4.
3. Ask me before installing anything, then run: `npm install -g cue-ai`
4. Run `cue auto-detect --json`. Show me the profile suggestions it returns
   and what each one is for, and let me pick one — don't choose for me.
5. Explain the project, shim, and PATH changes below. Only after I approve,
   run `cue setup --profile <the one I picked> --yes`. That pins the profile,
   installs the shim that makes `claude`/`codex` load it, and — if needed —
   configures the shim directory on PATH (shell rc on Linux/macOS, Current User
   PATH on native Windows) so the shim takes effect. It will not
   enable telemetry and will not install third-party skills. If it exits
   non-zero, stop and show me the output instead of continuing to step 6.
6. If it prints PATH guidance, show it verbatim — the shims do nothing
   until that line is added.
7. Verify with `cue --version` and `cue current`. In a fresh shell, check
   whether `claude` or `codex` resolves to the Cue shim using `command -v`
   (or `Get-Command` in PowerShell). Report the pinned profile and the
   resolved path. Mention that `cue shell uninstall`
   undoes the shim, or `npm uninstall -g cue-ai` removes the CLI package.

Do not install anything without asking me first.
```

</details>

## Quick start

Needs Node.js 20+ and [Claude Code](https://github.com/anthropics/claude-code) or [Codex](https://github.com/openai/codex).

```sh
npm install -g cue-ai
cue launch codex --cue-profile core    # or: cue launch claude …  (try it, nothing is pinned)
cue setup --profile core               # pin it for this repo + install the claude/codex shim
```

Follow any PATH hint `setup` prints and open a new shell. From then on plain `claude` /
`codex` start through cue with the pinned profile (`cue current` shows it).

## Commands you'll use

| Command | What it does |
| --- | --- |
| `cue launch [claude\|codex]` | Pick profiles (Space to stack, Enter to start) and launch |
| `cue star [--yes\|--no\|--check]` | Star the repository, decline the prompt, or check whether a response is recorded |
| `cue feedback --message "<text>"` | Save feedback locally and print its ID |
| `cue auto-detect` | Suggest a profile for this repo |
| `cue current` | Show the pinned profile (`--plan` to preview what loads) |
| `cue list` | Browse profiles ([catalog](docs/data/profiles.md)) |
| `cue export` / `cue import` | Share a profile with your team |
| `cue discover search <q>` | Find skills without installing them |
| `cue update` | Update cue |

<a id="the-catalog"></a>
Start with `core`, `backend` (APIs) or `frontend` (UI). Profiles stack.

## More

[macOS](setup/macos.md) · [Linux](setup/linux.md) · [Windows](setup/windows.md) ·
[Shell setup](docs/shell-setup.md) · [Skills and rules](docs/skill-and-rule-integrations.md) ·
[Compared to others](docs/alternatives.md) · [Contributing](CONTRIBUTING.md) ·
[For coding agents](AGENTS.md) · [Community](https://cuecards.cc)

<a href="https://www.star-history.com/?repos=opencue%2Fcuecards&amp;type=date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=opencue/cuecards&amp;type=Date&amp;theme=dark">
    <img alt="GitHub Star History for opencue/cuecards" src="https://api.star-history.com/svg?repos=opencue/cuecards&amp;type=Date" width="500">
  </picture>
</a>
