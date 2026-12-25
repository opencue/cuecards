#!/usr/bin/env bash
# Hands the messages in this session's mailbox to Claude Code. See docs/msg.md; the sending side is src/lib/msg.ts.
#
# An asyncRewake hook: it waits in the background, and what it writes to stderr before it exits with 2 reaches the model.
# SessionStart, UserPromptSubmit and Stop start it, and one waiter at a time is enough. Runs on bash 3.2 (macOS).
# Never logs a message.
[[ -n "${CUE_MSG_BOX:-}${CLAUDE_JOB_DIR:-}" ]] || exit 0
# Claude Code sets it since about 2.1.248. An older one may not know asyncRewake and would wait for this script.
[[ -n "${CLAUDE_CODE_MESSAGING_SOCKET:-}" ]] || exit 0
# Print mode in any form, also `claude hi | cat`: it would not end while this waits.
[[ "${CLAUDE_CODE_ENTRYPOINT:-}" != sdk* ]] || exit 0

exec 4>&2 2>/dev/null # only messages may reach the model, never an error of a command below
umask 077
export LC_ALL=C TZ=UTC # sort order, sizes in bytes, and the same start times as src/lib/msg.ts reads

# ps: one -o for each column, because macOS takes all that follows a "=" as a heading; -ww, because it cuts lines too.

# When a process started. A pid alone is not enough: it is used again after its process is gone.
started() {
  if [[ -r /proc/self/stat ]]; then
    local stat
    read -r stat <"/proc/$1/stat" || return 1
    set -- ${stat##*) }
    [[ "$1" != Z ]] && echo "${20}"
  else
    local at
    read -r at < <(ps -ww -o lstart= -p "$1") && echo "$at"
  fi
}

# The process that runs this hook, above the shells it may have put in between.
agent=$PPID tty=
while read -r up tty name < <(ps -ww -o ppid= -o tty= -o comm= -p "$agent"); do
  case "${name##*/}" in
    sh | bash | dash | zsh | ksh | fish) agent=$up ;;
    *) break ;;
  esac
done
me="$agent $(started "$agent")" || exit 0

# A field of the record that a running Claude Code keeps about itself: record <pid> <field>.
record() {
  local json want="\"$2\":\"([^\"]*)\"" try
  for try in 1 2 3 4 5; do
    json=$(<"$CLAUDE_CONFIG_DIR/sessions/$1.json") || return 1
    [[ "$json" == *"}" ]] && break # else it is being written at this moment
    sleep 0.02
  done
  [[ "$json" =~ $want ]] && echo "${BASH_REMATCH[1]}"
}

# "Left" on an empty prompt moves the session into a process of Claude Code's daemon, for good. The process that `cue
# launch` started stays as its window: its record names the job that has the session now (parkedJobId), and the record of
# the process that runs this job has it as jobId. The environment tells nothing there: the daemon and all it runs have
# the CUE_MSG_BOX of whichever session started the daemon. Once in its seat, a process needs no record any more.
seat=owner box=${CUE_MSG_BOX:-}
if [[ -n "${CLAUDE_JOB_DIR:-}" ]]; then
  job=$(record "$agent" jobId)
  [[ -z "$job" ]] || seat=moved box=
  for file in "${CLAUDE_CONFIG_DIR%/runtime/*}"/msg/*/owner; do
    holder=
    read -r holder <"${file%owner}moved"
    if [[ "$holder" == "$me" ]] ||
      { [[ -n "$job" ]] && read -r owner <"$file" && [[ "$(record "${owner%% *}" parkedJobId)" == "$job" ]]; }; then
      seat=moved box=${file%/owner}
    fi
  done
fi
[[ -n "$box" ]] && cd "$box/new" && cd .. || exit 0

# Is the session still in this process? What a mere window gets, no model sees. Without a record, a job that names this
# session tells (not in older versions). When nothing tells, it is here: most sessions never move.
here() {
  [[ "$seat" == owner ]] || return 0
  if [[ -f "$CLAUDE_CONFIG_DIR/sessions/$agent.json" ]]; then
    [[ -z "$(record "$agent" parkedJobId)" ]]
  else
    ! grep -qs "\"movedFromSessionId\": *\"${CLAUDE_CODE_SESSION_ID:-none}\"" "$CLAUDE_CONFIG_DIR"/jobs/*/state.json
  fi
}

# May this process be the one the mailbox belongs to? Only the Claude Code that `cue launch` started. One that an agent
# starts inherits the variable, and a waiter would keep a `claude -p` from ending.
may_own() {
  local json child up=$agent print=' (-p|--(print|init-only|sdk-url|input-format|output-format)(=[^ ]*)?) '
  read -r json <agent.json || [[ -n "$json" ]] || return 1
  [[ "$json" == '{"child":'* ]] || return 1
  child=${json#'{"child":'}
  child=${child%%,*}
  [[ "$agent" == "$child" ]] && return 0
  # The child is a wrapper around Claude Code. An agent's commands have no terminal, which tells a nested one.
  [[ "$tty" == *[a-z]* ]] || return 1
  [[ " $(ps -ww -o args= -p "$agent") " =~ $print ]] && return 1
  while [[ "$up" != "$child" ]]; do
    read -r up < <(ps -ww -o ppid= -p "$up") && ((up > 1)) || return 1
  done
}

event=${1:-} holder=
read -r holder <"$seat"
if [[ "$holder" != "$me" ]]; then
  # The first live one stays.
  [[ -n "$holder" && "$(started "${holder%% *}")" == "${holder#* }" ]] && exit 0
  [[ "$seat" == moved ]] || may_own || exit 0
  rm -f "$seat"
  echo "$me" >"$seat.$$"
  ln "$seat.$$" "$seat"
  rm -f "$seat.$$"
  event=start # one that waits already belongs to the process before
fi
here || exit 0

old=
read -r old <waiter
if [[ "$event" != start && -n "$old" && "$(ps -ww -o args= -p "$old")" == *cue-msg.sh* ]]; then exit 0; fi

# The bell is open before the first look at the messages, so a sender that comes in between is not missed.
bell="bell-$$"
trap 'rm -f "$bell"' EXIT
rm -f "$bell"
mkfifo "$bell" && exec 3<>"$bell" || exit 0
echo "$$" >"waiter.$$" && mv -f "waiter.$$" waiter || exit 0
if [[ -n "$old" && "$old" != "$$" && -p "bell-$old" ]]; then
  echo 1<>"bell-$old" # wakes the one before, which sees that it is replaced; <> does not block when nobody reads
  rm -f "bell-$old"
fi

while kill -0 "$agent" && read -r now <waiter && [[ "$now" == "$$" ]] && read -r now <"$seat" && [[ "$now" == "$me" ]]; do
  out=
  # In this order: what came after the session moved is never taken here. Claude Code writes that down some 20 ms after
  # the key, hence the pause.
  set -- new/*
  [[ "$seat" == moved || ! -f "$1" ]] || sleep 0.1
  here || exit 0
  for file; do
    [[ -f "$file" ]] || continue
    text="$(<"$file")"
    [[ -z "$out" ]] || ((${#out} + ${#text} <= 9000)) || break
    mv "$file" done/ || continue # cancelled at this moment: one rename wins
    : >"done/${file#new/}"       # a receipt without the text
    out="$out$text"$'\n\n'
  done
  if [[ -n "$out" ]]; then
    printf '%s' "$out" >&4
    exit 2
  fi
  read -r -t 5 -u 3 _
done
exit 0
