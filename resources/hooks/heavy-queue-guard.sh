#!/usr/bin/env bash
# PreToolUse:Bash — route heavy local builds/tests through the shared gx memory queue.
#
# Several agent sessions on one machine each start tsc / vitest / jest / vite build
# (1-2 GB apiece) at the same moment and the box runs out of RAM (earlyoom and the
# harness then kill whatever is biggest — usually someone else's work).
# `gx run-heavy -- <cmd>` (gitguardex) already provides a machine-wide adaptive
# queue: flock slots sized to RAM, each job in a systemd scope with a MemoryHigh cap.
# Nothing made agents use it. This hook does: a heavy command that is not already
# wrapped is blocked (exit 2) with the exact wrapped command to run instead.
#
# Fail-open: no gx on PATH, GUARDEX_HEAVY_QUEUE=0, already inside a queued job
# (GUARDEX_HEAVY_ACTIVE=1), unparsable payload → allow.
# One-off bypass: put `# no-heavy-queue` in the command.
#
# Exit 0 = allow, exit 2 = block with stderr message.
set -uo pipefail

[[ "${GUARDEX_HEAVY_QUEUE:-}" == "0" || "${GUARDEX_HEAVY_ACTIVE:-}" == "1" ]] && exit 0
command -v gx >/dev/null 2>&1 || [[ -n "${CUE_HEAVY_GUARD_FORCE:-}" ]] || exit 0

payload="$(cat -)"
HQG_PAYLOAD="$payload" python3 - <<'PY'
import json, os, re, shlex, sys

try:
    cmd = json.loads(os.environ.get("HQG_PAYLOAD") or "{}").get("tool_input", {}).get("command", "") or ""
except Exception:
    sys.exit(0)
if not cmd.strip() or "run-heavy" in cmd or "no-heavy-queue" in cmd:
    sys.exit(0)

PMS = {"pnpm", "npm", "yarn", "bun"}
HEAVY_SCRIPTS = {"test", "t", "build", "typecheck", "type-check", "tsc"}
VALUE_FLAGS = {"--filter", "-F", "-C", "--dir", "--prefix", "--workspace", "-w", "--cwd"}
INFO_FLAGS = {"--version", "-v", "--help", "-h"}
PREFIXES = {"command", "nice", "time", "env", "exec"}


def words(seg):
    try:
        return shlex.split(seg, comments=True)
    except ValueError:
        return seg.split()


def heavy_binary(toks):
    if not toks:
        return False
    b = os.path.basename(toks[0])
    rest = toks[1:]
    if any(t in INFO_FLAGS for t in rest):
        return False
    if b in {"tsc", "vitest", "jest", "vue-tsc"}:
        return not (b == "vitest" and rest[:1] in (["list"],))
    if b in {"vite", "next", "nuxt", "astro"}:
        return "build" in rest[:2]
    return False


def heavy(seg):
    toks = words(seg)
    while toks and (re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", toks[0]) or toks[0] in PREFIXES):
        toks = toks[1:]
    if toks[:1] == ["timeout"]:
        toks = [t for t in toks[1:] if not t.startswith("-")][1:]
    if not toks:
        return False
    head = os.path.basename(toks[0])
    if head in {"npx", "bunx", "pnpx"}:
        return heavy_binary([t for t in toks[1:] if not t.startswith("-")])
    if head not in PMS:
        return heavy_binary(toks)
    i, rest = 1, toks[1:]
    while i < len(toks):
        t = toks[i]
        if t in VALUE_FLAGS:
            i += 2
            continue
        if t.startswith("-"):
            i += 1
            continue
        break
    rest = toks[i:]
    if not rest:
        return False
    if rest[0] in {"run", "run-script"}:
        rest = [t for t in rest[1:] if not t.startswith("-")]
        return bool(rest) and rest[0] in HEAVY_SCRIPTS
    if rest[0] in {"exec", "dlx", "x"}:
        return heavy_binary([t for t in rest[1:] if not t.startswith("-")])
    if rest[0] in HEAVY_SCRIPTS:
        return True
    return heavy_binary(rest)


# A here-document's body is text handed to a program (a file written with `cat > f <<'E'`, a brief for a worker,
# a script for a browser): this shell does not run it, so it is not scanned. Careful on purpose; the body stays when
#   - a shell stands anywhere on its line (`bash <<EOF`, `cat <<EOF | ssh host sh`, sudo, source): it does run;
#   - the closing line is not found, or `<<` stands in quotes or a comment, or is `<<<`: it is no here-document;
#   - the delimiter is unquoted and a line holds $( or a backtick: bash runs that part.
HEREDOC = re.compile(r"(?<!<)<<(?!<)(-?)[ \t]*(\\?)(['\"]?)([^\s;&|<>()'\"\\$`]+)\3")
SHELL_WORD = re.compile(r"(?:^|[\s;|&(/])(?:(?:ba|z|da|k|fi)?sh|sudo|su|source|eval|\$\{?SHELL\}?|\.)(?=[\s;|&)<]|$)")


def in_code(line, pos):
    """False when `pos` is inside quotes or after a comment sign."""
    quote = None
    for k, c in enumerate(line[:pos]):
        if quote:
            if c == quote:
                quote = None
        elif c in "'\"":
            quote = c
        elif c == "#" and (k == 0 or line[k - 1].isspace()):
            return False
    return quote is None


def without_heredoc_bodies(text):
    out, lines, i = [], text.split("\n"), 0
    while i < len(lines):
        start = i
        line = lines[i]
        while line.endswith("\\") and i + 1 < len(lines):
            i += 1
            line = line[:-1] + " " + lines[i]
        i += 1
        out.extend(lines[start:i])
        for m in HEREDOC.finditer(line):
            if not in_code(line, m.start()):
                continue
            tabs, quoted, end = m.group(1), bool(m.group(2) or m.group(3)), m.group(4)
            close = next((n for n in range(i, len(lines)) if (lines[n].lstrip("\t") if tabs else lines[n]) == end), None)
            if close is None:
                break
            body = lines[i:close]
            if SHELL_WORD.search(line):
                out.extend(body)
            elif not quoted:
                out.extend(b for b in body if "$(" in b or "`" in b)
            out.append(lines[close])
            i = close + 1
    return "\n".join(out)


cmd = without_heredoc_bodies(cmd)

# Split into simple commands on shell operators outside quotes.
segments, buf, quote, i = [], "", None, 0
while i < len(cmd):
    c = cmd[i]
    if quote:
        buf += c
        if c == quote:
            quote = None
    elif c in "'\"":
        quote = c
        buf += c
    elif c in ";|&\n()`" or cmd.startswith("$(", i):
        segments.append(buf)
        buf = ""
    else:
        buf += c
    i += 1
segments.append(buf)

hits = [s.strip() for s in segments if s.strip() and heavy(s)]
if not hits:
    sys.exit(0)

example = hits[0]
sys.stderr.write(
    "⏳ heavy-queue-guard: this runs a heavy build/test (" + example + ").\n"
    "Several agent sessions share this machine's RAM — run it through the shared gx memory queue:\n"
    "  gx run-heavy -- " + example + "\n"
    "Whole command: gx run-heavy -- bash -c " + shlex.quote(cmd) + "\n"
    "(`gx mem-doctor` shows queue state; add `# no-heavy-queue` to bypass once.)\n"
)
sys.exit(2)
PY
