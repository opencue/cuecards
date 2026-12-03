## Why

- Reopening a built Codex profile can stall before Codex starts when a remote skill is missing from Cue's cache.

## What Changes

- Reuse cached remote skills on interactive Codex launches of the already selected profile when its runtime is still materialized.
- Keep download behavior for cold launches and explicit retries.

## Impact

- An uncached skill is reported as unavailable. Installed skills, MCP settings, profile selection, and Claude launches are unchanged.
