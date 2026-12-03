## Definition of Done

This change is complete only when **all** of the following are true:

- Every checkbox below is checked.
- The agent branch reaches `MERGED` state on `origin` and the PR URL + state are recorded in the completion handoff.
- If any step blocks (test failure, conflict, ambiguous result), append a `BLOCKED:` line under section 4 explaining the blocker and **STOP**. Do not tick remaining cleanup boxes; do not silently skip the cleanup pipeline.

## Handoff

- Handoff: branch `agent/codex/warm-codex-launches-avoid-remote-skill-d-2026-12-03-09-10`; scope: interactive warm Codex remote-skill resolution. Keep the existing sandbox through the verified PR and cleanup.

## 1. Specification

- [x] 1.1 Finalize proposal scope and acceptance criteria for `agent-codex-warm-codex-launches-avoid-remote-skill-d-2026-12-03-09-10`.
- [x] 1.2 Define normative requirements in `specs/warm-codex-launches-avoid-remote-skill-downloads/spec.md`.

## 2. Implementation

- [x] 2.1 Skip remote skill fetching on a warm same-profile Codex launch unless explicitly requested.
- [x] 2.2 Cover partial-cache reuse without invoking the installer.

## 3. Verification

- [ ] 3.1 Run targeted project verification commands.
- [x] 3.2 Run `openspec validate agent-codex-warm-codex-launches-avoid-remote-skill-d-2026-12-03-09-10 --type change --strict`.
- [x] 3.3 Run `openspec validate --specs` (this checkout has no published specs).

## 4. Cleanup (mandatory; run before claiming completion)

- [ ] 4.1 Run the cleanup pipeline: `gx branch finish --branch agent/<your-name>/<branch-slug> --base main --via-pr --wait-for-merge --cleanup`. This handles commit -> push -> PR create -> merge wait -> worktree prune in one invocation.
- [ ] 4.2 Record the PR URL and final merge state (`MERGED`) in the completion handoff.
- [ ] 4.3 Confirm the sandbox worktree is gone (`git worktree list` no longer shows the agent path; `git branch -a` shows no surviving local/remote refs for the branch).
