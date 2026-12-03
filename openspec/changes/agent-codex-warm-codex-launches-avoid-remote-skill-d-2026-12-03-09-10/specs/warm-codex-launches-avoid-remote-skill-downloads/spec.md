## ADDED Requirements

### Requirement: Reuse warm Codex skill caches
Cue SHALL resolve remote skills from its cache without downloading them when interactively reopening the selected Codex profile with a materialized runtime, unless the user requests a fetch or rematerialization.

#### Scenario: The warm runtime is missing a remote skill
- **WHEN** a warm Codex profile's cache contains only some of its remote skills
- **THEN** Cue SHALL preserve the cached skills and warn that the uncached skills are unavailable
- **AND** it SHALL start Codex without invoking the network skill resolver.

#### Scenario: A launch needs to fetch skills
- **WHEN** the runtime is cold or invalidated, or the user explicitly requests a fetch
- **THEN** Cue SHALL use the normal remote skill resolution behavior, respecting explicit offline mode.
