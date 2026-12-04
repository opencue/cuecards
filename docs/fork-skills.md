# Curated fork skills

Browse and filter the public bundled skill inventory and the two featured
NagyVikt forks at [Cuecards → Skills](https://cuecards.cc/skills). The web build
reads the checked-out Cue skills catalog, or the published `opencue/skills`
catalog in a web-only build. The list refreshes on the next web build rather
than relying on a manually copied inventory. Local-only skills are not listed.

The blog and motion forks are listed at pinned snapshots. The blog’s
browse-only listings use their own snapshot so a metadata refresh does not
promote a skill to the installable overlay or move an installable pin.
Only entries showing an install command are in the Cue overlay. To use those:

```sh
cue skills catalog
cue skills catalog "publishing calendar"
cue skills catalog install blog-calendar
cue use core+nagyvikt-skills
```

The [reviewed catalog](../web/src/skill-catalog.json) serves both the CLI and
website. It shows an editor-written summary and an immutable GitHub source link.
Installing is opt-in: Cue hands the selected commit and directory to its
standard skill installer, which installs for your user and offers profile
registration. No catalog entry changes default profiles.

Use the `nagyvikt-skills` extension to include the whole collection in a
project profile. Replace `core` with your existing profile to keep it active.

## Source updates

`Refresh external skill sources` runs nightly and can be started from Actions. It
compares Git tree hashes for the selected directories so unrelated fork
commits do not move their pins. It also discovers added, changed, and removed
browse-only blog skills by comparing their `SKILL.md` files. It reads new
descriptions as text and does not run fork content. Candidates adding
non-Markdown files to installable folders or changing the license require
manual handling.

The workflow also proposes updates for commit-pinned profile skills. It
requires a fast-forward and checks that every selected skill still exists.
Generated profiles and profiles or `repo:` entries marked
`# cue: hold-upstream` are report-only;
the local checker also skips files with uncommitted changes. To enroll a new
public repository, run `bun scripts/refresh-profile-sources.ts --seed-unpinned`
and review the proposed pins; add `--write` to apply them in your checkout.
The daily workflow reports on unpinned sources without enrolling them.
Archived or unavailable sources and unverifiable selections are not enrolled.

The central skill library's import manifest pins the original fork snapshots.
The workflow checks both the forks and their original upstream repositories and
reports changes to the imported entrypoints, companion folders or licenses.
The bundled copies are locally adapted, so it leaves those files and their
provenance pins unchanged. Central library updates still arrive via their
separate submodule PRs.

The run summary links to the source diffs. The built-in GitHub Actions bot opens
a PR after the catalog tests pass and merges it only after CI and independent
approval on the exact PR head. Review the skill text and references before
approving, and revise the catalog description if the skill's purpose changed.

Merged pins reach Cuecards with the site's next deployment and the CLI with
the next Cue release. After updating Cue, the opted-in profile resolves the
new approved commits on launch without reinstalling each skill. If you installed
an individual skill instead, run its install command again. The schedule never
rewrites local skills directly.

To check sources locally (read-only), run
`bun scripts/refresh-fork-skills.ts` with an authenticated `gh`.

To smoke-test a pin, call the Cue resolver in an empty temporary directory
with the full SHA and again with a unique prefix. Compare each installed
`blog-brief/SKILL.md` to GitHub's raw file at the full SHA:

```sh
pin="$(jq -r '.[0].commit' web/src/skill-catalog.json)"
tmp="$(mktemp -d)"
gh api -H 'Accept: application/vnd.github.raw+json' \
  "repos/NagyVikt/claude-blog/contents/skills/blog-brief/SKILL.md?ref=$pin" > "$tmp/expected"
export GH_CONFIG_DIR="${GH_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/gh}"
mkdir "$tmp/home"
for ref in "$pin" "$(printf '%.10s' "$pin")"; do
  mkdir "$tmp/$ref"
  HOME="$tmp/home" XDG_CONFIG_HOME="$tmp/home/.config" XDG_CACHE_HOME="$tmp/home/.cache" \
    DISABLE_TELEMETRY=1 PIN="$ref" DEST="$tmp/$ref" bun -e '
    import { npxFetchMany } from "./src/lib/resolver-npx";
    await npxFetchMany("NagyVikt/claude-blog", "git@" + process.env.PIN, ["blog-brief"], process.env.DEST);'
  cmp "$tmp/expected" "$tmp/$ref/blog-brief/SKILL.md" || break
done
```
