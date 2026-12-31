#!/usr/bin/env bash
# Stop hook — scan the session transcript for skill SKILL.md references and
# append one skill_hit event per session/skill pair to
# ~/.config/cue/analytics.jsonl.
#
# Replaces the 50KB regex scrape in src/lib/analytics.ts:recordSkillUsage with
# a scan that catches skills mentioned anywhere in the session. Each Stop reads
# only what the transcript gained since the last one; the byte offset and the
# skills already written live in ~/.config/cue/skill-fire-state/<session>.
#
# No external deps (no jq). Reads the Stop payload from stdin.

set -euo pipefail

payload="$(cat -)"
log_dir="${HOME}/.config/cue"
log="${log_dir}/analytics.jsonl"
journal="${log_dir}/skill-resolve.jsonl"
mkdir -p "$log_dir"

# Extract fields from payload — best-effort, no jq.
extract() {
  printf '%s' "$payload" | grep -oE "\"$1\"[[:space:]]*:[[:space:]]*\"[^\"]*\"" | head -1 | sed "s/.*\"$1\"[[:space:]]*:[[:space:]]*\"//; s/\"$//" || true
}

session_id="$(extract session_id)"
transcript_path="$(extract transcript_path)"
cwd="$(pwd)"

# Determine the cue profile in this cwd (matches the resolution cue launch uses).
profile=""
if [[ -f .cue-profile ]]; then
  profile="$(head -1 .cue-profile | tr -d '[:space:]')"
fi
profile="${profile:-${CUE_PROFILE:-unknown}}"

# Without a transcript we have nothing to scan. Fail silent — this is an
# observability hook, not a gate.
if [[ -z "$transcript_path" || ! -r "$transcript_path" ]]; then
  exit 0
fi

# Escape a raw value for use inside a JSON string. Control characters are dropped.
json_str() {
  printf '%s' "$1" | tr -d '\000-\037' | sed 's/[\\"]/\\&/g'
}

# ─── Per-session state ────────────────────────────────────────────────────
# Without a session id the transcript's file name identifies the session.
raw_key="${session_id:-$(basename "$transcript_path")}"
key="${raw_key//[^A-Za-z0-9_-]/_}"
if [[ "$key" != "$raw_key" || ${#key} -gt 100 ]]; then
  key="${key:0:100}-$(printf '%s' "$raw_key" | cksum | tr -dc '0-9')"
fi
state_dir="${log_dir}/skill-fire-state"
state="${state_dir}/${key}"
mkdir -p "$state_dir"

# Two Stop hooks for one session: the second one leaves. Whatever the first
# doesn't see is picked up at the next Stop. A lock a killed hook left behind
# is taken over after a minute.
lock="${state}.lock"
if ! mkdir "$lock" 2>/dev/null; then
  [[ -n "$(find "$lock" -maxdepth 0 -mmin +1 2>/dev/null)" ]] || exit 0
  rmdir "$lock" 2>/dev/null || exit 0
  mkdir "$lock" 2>/dev/null || exit 0
fi
trap 'rmdir "$lock" 2>/dev/null || true' EXIT

# State file: "v1 <offset>", transcript path, start of the transcript, one
# skill per line, "end". Anything else counts as damaged.
offset=0
known=$'\n'
old_path=""
old_head=""
valid=0
if [[ -r "$state" ]]; then
  {
    IFS=' ' read -r version old_offset || true
    IFS= read -r old_path || true
    IFS= read -r old_head || true
    while IFS= read -r line; do
      if [[ "$line" == "end" ]]; then valid=1; break; fi
      known+="${line}"$'\n'
    done
  } < "$state"
  if [[ $valid -eq 1 && "${version:-}" == "v1" && "${old_offset:-}" =~ ^[0-9]{1,15}$ ]]; then
    offset=$((10#$old_offset))
  else
    valid=0
    known=$'\n'
  fi
fi

size="$(wc -c < "$transcript_path")"
size=$((size))
# The start of the file tells a replaced transcript from one that only grew.
head_now=""
IFS= read -r -n 256 head_now < "$transcript_path" || true
if [[ "$transcript_path" != "$old_path" || "$head_now" != "$old_head" || $size -lt $offset ]]; then
  offset=0
fi
if [[ $valid -eq 1 && $size -eq $offset ]]; then
  exit 0
fi

# Skill IDs are `<category>/<slug>` and appear in the transcript as part of
# SKILL.md absolute paths injected at session start. Extract uniques.
# Pattern: `skills/<cat>/<slug>/SKILL.md` (the bit cue uses) — we don't
# anchor on `^` because the path is embedded in transcript JSON strings.
skills="$(tail -c "+$((offset + 1))" "$transcript_path" \
  | head -c "$((size - offset))" \
  | grep -oE 'skills/[a-z][a-z0-9-]*/[a-z][a-z0-9-]*/SKILL\.md' \
  | sed -E 's|skills/([a-z][a-z0-9-]*/[a-z][a-z0-9-]*)/SKILL\.md|\1|' \
  | sort -u || true)"

# A partial last line is read again next time, once it is complete.
# ($(…) strips a newline, so a non-empty last byte means the line is open.)
next_offset=$size
if [[ $size -gt 0 && -n "$(tail -c "+$size" "$transcript_path" | head -c 1)" ]]; then
  partial="$(head -c "$size" "$transcript_path" | tail -n 1 | wc -c)"
  next_offset=$((size - partial))
fi

# Missing or damaged state: the log still knows what this session already wrote.
if [[ $valid -eq 0 && -n "$skills" && -n "$session_id" && -r "$log" ]]; then
  sid_json="$(json_str "$session_id")"
  logged="$(grep -F "\"session_id\":\"${sid_json}\"" "$log" \
    | grep -F '"source":"hook"' \
    | sed -nE 's/.*"skill":"([^"]*)".*/\1/p' \
    | sort -u || true)"
  [[ -n "$logged" ]] && known+="${logged}"$'\n'
fi

new_skills=()
while IFS= read -r skill; do
  [[ -z "$skill" || "$known" == *$'\n'"$skill"$'\n'* ]] && continue
  new_skills+=("$skill")
done <<< "$skills"

if [[ ${#new_skills[@]} -gt 0 ]]; then
  ts="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
  agent="claude-code"

  # Capture the first user prompt of the session so description-optimizer can
  # correlate skill_hit events with the prompts that triggered them. Strategy:
  # find the first transcript line with `"type":"user"`, extract the first 200
  # chars of message content. Escapes are matched whole, so the cut can't
  # split one and the value stays valid inside a JSON string.
  first_prompt=""
  raw_prompt="$(grep -m1 '"type":"user"' "$transcript_path" 2>/dev/null \
    | sed -E 's/.*"message"[[:space:]]*:[[:space:]]*\{[^}]*"content"[[:space:]]*:[[:space:]]*"(([^"\\]|\\u[0-9a-fA-F]{4}|\\["\\/bfnrt]){0,200}).*/\1/' \
    || true)"
  if [[ -n "$raw_prompt" && "$raw_prompt" != *'"type":"user"'* ]]; then
    # Already JSON-escaped in the transcript; pass through verbatim.
    first_prompt="$raw_prompt"
  fi

  sid_json="$(json_str "$session_id")"
  cwd_json="$(json_str "$cwd")"
  profile_json="$(json_str "$profile")"

  # Append one skill_hit event per new skill. We include session_id (the
  # in-process recorder doesn't), which is what `cue profile evolve` uses to
  # group skills into co-firing sets, plus first_prompt for trigger-attribution.
  for skill in "${new_skills[@]}"; do
    printf '{"ts":"%s","event":"skill_hit","profile":"%s","agent":"%s","cwd":"%s","skill":"%s","session_id":"%s","first_prompt":"%s","source":"hook"}\n' \
      "$ts" "$profile_json" "$agent" "$cwd_json" "$skill" "$sid_json" "$first_prompt" >> "$log"
    printf '{"ts":"%s","id":"%s","cwd":"%s","profile":"%s","stage":"loaded"}\n' \
      "$ts" "$skill" "$cwd_json" "$profile_json" >> "$journal"
    known+="${skill}"$'\n'
  done
fi

# State is written after the rows: a crash in between repeats rows, never loses
# them. New sessions also clear out state nobody touched for 30 days.
if [[ ! -e "$state" ]]; then
  find "$state_dir" -mindepth 1 -maxdepth 1 -mtime +30 ! -path "$lock" -delete 2>/dev/null || true
fi
tmp="${state}.tmp"
{
  printf 'v1 %s\n%s\n%s' "$next_offset" "$transcript_path" "$head_now"
  printf '\n%s' "${known#$'\n'}"
  printf 'end\n'
} > "$tmp"
mv -f "$tmp" "$state"

exit 0
