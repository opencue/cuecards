# Releasing cue-ai

The [publish workflow](workflows/publish-npm.yml) runs after successful **CI**
from a push or workflow dispatch on `main`. It publishes the tested commit only if it is still the
tip of `main`. No manual tag or `npm publish` is needed. The workflow installs
and runs the exact tarball before publishing it. It creates the matching GitHub
release only after downloading the same tarball from public npm, checking its
integrity, and installing and running it again.

The next version is a patch above npm's `latest`, unless `package.json` sets
a higher version. To make the next release a minor or major, raise that version
in a PR. Automatic patches update the manifest in the packaged artifact, not
in Git. If public verification times out while npm is processing the package,
rerun only the failed jobs; this repeats verification without publishing again.
If publishing itself fails due to an external setting, fix it and rerun the
failed jobs. A fix committed to `main` triggers its own release through CI.

## Bundled skill and MCP updates

[Dependabot](dependabot.yml) checks the `main` branches of `opencue/skills`
and `opencue/mcps` daily at 05:23 UTC, including weekends. These two pins are
excluded from Dependabot's default three-day delay. A PR bumps the
submodule commit, so the Cue checkout gets the full source and descriptions,
not just a version label. Review the upstream commit range before approving.
The daily merge step handles these two Dependabot gitlink PRs under the same
CI and exact-head review requirements as external updates.

This follows the two source repositories registered in `.gitmodules`.
The [external source workflow](workflows/refresh-fork-skills.yml) separately
checks the pinned fork catalog and GitHub skill pins in checked-in profiles
every day. It preserves profile contents other than the commit SHA. Generated
profiles, dirty files, non-fast-forward upstream history and profiles marked
`# cue: hold-upstream` are reported, not overwritten. Unpinned GitHub MCP
sources and MCP entries owned by the registry are also reported, not rewritten.
User-installed resources and vendored copies are not touched.

The workflow opens PRs as `github-actions[bot]` using its built-in
`GITHUB_TOKEN`; it needs no bot account or secret. GitHub Actions settings must
allow creating PRs. On a bot PR, use **Approve workflows to run** to start PR CI.
An independent reviewer with write access must approve the exact head. The
next scheduled or manual refresh run merges only after CI and the other checks
pass; it never uses an administrator bypass.

The bot dispatches CI on `main` after merging, because pushes from
`GITHUB_TOKEN` do not start push workflows. For profile changes it also
dispatches Deploy Landing Page. If a dispatch fails after merge, run the
affected workflow on `main` from Actions.

An npm-installed Cue gets the updated bundled skills, MCP definitions and
profile pins with the next stable `cue-ai` package update. For a machine already
updating the npm package on a timer, no Git pull or separate skill updater is
necessary. The new bundle is used when starting a new Cue session.

## One-time npm setup

In the [npm package settings](https://www.npmjs.com/package/cue-ai/access),
configure a [Trusted Publisher](https://docs.npmjs.com/trusted-publishers/):

| Setting | Value |
| --- | --- |
| Provider | GitHub Actions |
| Organization | `opencue` |
| Repository | `cuecards` |
| Workflow filename | `publish-npm.yml` |
| Environment | Leave blank |
| Allowed actions | Allow `npm publish` |

The workflow uses OIDC; it does not need an `NPM_TOKEN` secret.
