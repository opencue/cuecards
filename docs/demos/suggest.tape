Output docs/assets/profile-suggest.gif
Source docs/demos/session.tape
Set Height 760

# Off camera: a Next.js project, the npx skill cache, your Claude login copied
# (from $CLAUDE_CONFIG_DIR or ~/.claude) into the demo's temporary HOME (deleted on exit), one warm-up launch that
# makes no model call, and Claude Code's first-run screens marked as done.
# The nix-profile link lets inherited user hooks find their interpreter.
Hide
Type `printf '%s\n' '{"name":"shop","dependencies":{"next":"16.0.0","react":"19.0.0","tailwindcss":"4.0.0"}}' > package.json && git init -q` Enter
Type `mkdir -p "$demo/home/.cache/cue" "$demo/home/.claude" && cp -r "${XDG_CACHE_HOME:-$HOME/.cache}/cue/npx" "$demo/home/.cache/cue/" 2>/dev/null; cp "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/.credentials.json" "$demo/home/.claude/" || echo "SETUP: no Claude login to copy"; [ -e "$HOME/.nix-profile" ] && ln -s "$HOME/.nix-profile" "$demo/home/.nix-profile"` Enter
Type `cue launch claude --cue-profile nextjs --version >/dev/null 2>&1; python3 "${DEMO_CUE%/bin/cue}/docs/demos/claude-ready.py" "$demo/home" "$PWD" && test -s "$demo/home/.claude/.credentials.json" && rm -f .cue.profile && echo "SETUP_$((6*7))_OK"` Enter
Wait+Screen@180s /SETUP_42_OK/
Type "clear" Enter
Sleep 500ms
Show

Type "# cue reads the repo, suggests a profile, starts Claude Code with it" Enter
Sleep 400ms
Type "cat package.json" Enter
Sleep 1.5s
Type "cue launch claude" Enter
Wait+Screen@60s /Press Enter to launch/
Sleep 3.5s
Tab
Sleep 2.5s
Tab
Sleep 1.5s
Enter
Wait+Screen@60s /shift\+tab to cycle|\? for shortcuts/
Sleep 3s
Type "Read package.json, then tell me in two short lines: which framework is this, and which cue skills will you use?"
Sleep 1s
Enter
Sleep 40s
