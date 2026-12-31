#!/usr/bin/env bash
id=1231-144905-cue-pr377-review-c-616b max=40
# A hook after each tool call: at the limit it asks the worker to hand over, and every 5 calls again. It never fails a call.
cat > /dev/null 2>&1   # what the hook is told is not used
(( max > 0 )) 2>/dev/null || exit 0
count=${TMPDIR:-/tmp}/fcc-cloud-steps-$id
printf . >> "$count" 2>/dev/null   # a byte for each call: calls that end together do not lose one
n=$(stat -c %s "$count" 2>/dev/null) || exit 0
(( n >= max && (n - max) % 5 == 0 )) || exit 0
printf '{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"STEP LIMIT: %d tool calls are used. Unless you are done within a few more calls, finish now: commit what you have in job/, then end as the brief says, but with FCC-CLOUD %s more as the first line and a handover as the body (what is done, what is left, where things are), the USAGE line last, and push. Another session goes on from there."}}\n' "$n" "$id"
exit 0
