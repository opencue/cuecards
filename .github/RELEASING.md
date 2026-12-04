# Releasing cue-ai

The [publish workflow](workflows/publish-npm.yml) runs after successful **CI**
on a push to `main`. It publishes the tested commit only if it is still the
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
and `recodeee/mcps` daily at 05:23 UTC, including weekends. A PR bumps the
submodule commit, so the Cue checkout gets the full source and descriptions,
not just a version label. Review the upstream commit range before merging.
The normal CI and npm release process then picks up the new pins.

This follows the two source repositories registered in `.gitmodules`.
The [external source workflow](workflows/refresh-fork-skills.yml) separately
checks the pinned fork catalog and GitHub skill pins in checked-in profiles
every day. It preserves profile contents other than the commit SHA. Generated
profiles, dirty files, non-fast-forward upstream history and profiles marked
`# cue: hold-upstream` are reported, not overwritten. Unpinned GitHub MCP
sources and MCP entries owned by the registry are also reported, not rewritten.
User-installed resources and vendored copies are not touched.

To let the workflow open and merge PRs, configure `FORK_SKILLS_PR_TOKEN` as
a dedicated bot account's fine-grained token scoped to Cuecards with Contents
and Pull requests read/write, and Actions and Checks read. Without it, the job reports
changes only. The bot merges its source refresh PR on a subsequent daily or
manual run only after Cue CI passes and an independent reviewer with write
access approves that exact head. It never uses an administrator bypass.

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
