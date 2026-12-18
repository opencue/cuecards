Output docs/assets/profile-suggest.gif
Source docs/demos/session.tape

# Off camera: a Next.js project, the npx skill cache, and a warm-up launch so
# the visible run starts from a prepared runtime.
Hide
Type `printf '%s\n' '{"name":"shop","dependencies":{"next":"16.0.0","react":"19.0.0","tailwindcss":"4.0.0"}}' > package.json && git init -q` Enter
Type `mkdir -p "$demo/home/.cache/cue" && cp -r "${XDG_CACHE_HOME:-$HOME/.cache}/cue/npx" "$demo/home/.cache/cue/" 2>/dev/null; clear` Enter
Type "cue launch codex" Enter
Wait+Screen@60s /Press Enter to launch/
Enter
Wait+Screen@60s /Sample/
Type `rm -f .cue.profile; clear` Enter
Sleep 500ms
Show

Type "# 03 / cue reads the repo and suggests a profile" Enter
Sleep 400ms
Type "cat package.json" Enter
Sleep 1.5s
Type "cue launch codex" Enter
Wait+Screen@30s /Press Enter to launch/
Sleep 3.5s
Tab
Sleep 2.5s
Tab
Sleep 1.5s
Enter
Wait+Screen@30s /Sample/
Sleep 2s
Type "cue current" Enter
Sleep 4.5s
