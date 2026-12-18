<div align="center">

# cuecards

**The right skills, MCP servers and rules for every repo, loaded automatically into Claude Code or Codex.**

[![npm version](https://img.shields.io/npm/v/cue-ai)](https://www.npmjs.com/package/cue-ai)
[![MIT license](https://img.shields.io/github/license/opencue/cuecards)](LICENSE)

</div>

<img src="https://raw.githubusercontent.com/opencue/cuecards/main/docs/assets/profile-stack.gif" alt="Cue's picker combines backend and frontend, then simulated Codex confirms the resulting runtime" width="760">

## Let your agent install it

Paste this into Claude Code or Codex inside your project:

```text
Install cue (https://github.com/opencue/cuecards) for this project.
Check Node.js 20+ and Claude Code or Codex first. Ask before installing anything.
Run `npm install -g cue-ai`, then `cue auto-detect --json`, and let me pick a profile.
After I approve, run `cue setup --profile <my pick> --yes`, show any PATH hint it prints,
and verify with `cue current`. Undo: `cue shell uninstall` / `npm uninstall -g cue-ai`.
```

## Or do it yourself

Needs Node.js 20+ and [Claude Code](https://github.com/anthropics/claude-code) or [Codex](https://github.com/openai/codex).

```sh
npm install -g cue-ai
cue launch claude --cue-profile core   # try it, nothing is pinned
cue setup --profile core               # make it this repo's default
```

After `setup`, plain `claude` / `codex` start with the profile.

## Commands you'll use

| Command | What it does |
| --- | --- |
| `cue launch [claude\|codex]` | Pick profiles (Space to stack, Enter to start) and launch |
| `cue auto-detect` | Suggest a profile for this repo |
| `cue current` | Show the pinned profile (`--plan` to preview what loads) |
| `cue list` | Browse profiles ([catalog](docs/data/profiles.md)) |
| `cue export` / `cue import` | Share a profile with your team |
| `cue discover search <q>` | Find skills without installing them |
| `cue update` | Update cue |

Start with `core`, `backend` (APIs) or `frontend` (UI). Profiles stack.

## How it works

A **cuecard** is a profile: skills, MCP servers and instructions. Cue reads
`.cue.profile` (or your pick), builds that agent's config, and starts the CLI
you already have. No daemon. [Launch flow](docs/launch.md)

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
