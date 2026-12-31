#!/usr/bin/env bash
# PreToolUse:Bash — the four Bash guards of the core profile in one process.
#
# Same rules, order, switches and messages as running these one after another:
#   bash-quality-preflight.sh, commit-message-guard.sh, careful-mode.sh, heavy-queue-guard.sh
# They stay for profiles that name them. Change a rule here AND there: bash-guards.test.ts compares both.
#
# Exit 0 = allow, exit 2 = block with stderr message (the first guard that objects speaks).
# No python3: exit 127, like the four scripts (a hook error, the command runs).
#
# Bash looks at the switches with builtins only, then becomes Python (exec), which reads the part below __PYTHON__.
set -u

command -v python3 >/dev/null 2>&1 || exit 127

careful=""
[[ -n "${HOME+x}" && -f "${HOME}/.config/cue/careful-mode" ]] && careful="${HOME}/.config/cue/careful-mode"

heavy=1
if [[ "${GUARDEX_HEAVY_QUEUE:-}" == "0" || "${GUARDEX_HEAVY_ACTIVE:-}" == "1" ]]; then
  heavy=""
elif ! command -v gx >/dev/null 2>&1 && [[ -z "${CUE_HEAVY_GUARD_FORCE:-}" ]]; then
  heavy=""
fi

# 1 in a UTF-8 locale, 2 in the C locale. Python may switch the C locale to UTF-8 by itself, so it cannot tell.
probe=$'\xc3\xa9'

# -I: a json.py or re.py in the project must not replace the module the guards use.
exec python3 -I -c 'import sys
exec(compile(open(sys.argv[1], encoding="utf-8").read().split("\n__PYTHON__\n", 1)[1], "bash-guards", "exec"))' \
  "$0" "${#probe}" "$careful" "$heavy"
exit 127
__PYTHON__
import json, os, re, sys

SCRIPT, PROBE, CAREFUL, HEAVY = sys.argv[1:5]
UTF8 = PROBE == "1"
# What [[:space:]] is to grep and bash (glibc). Python's \s differs: it takes the no-break space, for example.
SPACE = "[ \\t\\n\\r\\x0b\\x0c" + ("\u1680\u2000-\u2006\u2008-\u200a\u2028\u2029\u205f\u3000" if UTF8 else "") + "]"
UPPER_TO_LOWER = {c: c + 32 for c in range(65, 91)}  # tr works on ASCII only


def regex(ere):
    return re.compile(ere.replace("[[:space:]]", SPACE), re.ASCII)  # \b as in the C locale; found() does the rest


def is_letter(char):
    return UTF8 and char > "\x7f" and char.isalpha()


def found(ere, lines):
    """grep -qE: line by line. The parts around `.*` are looked for one after another, each at its earliest end,
    so that a long command cannot make Python backtrack past the time limit of the hook."""
    parts = []
    stages = ere.split(".*")
    for n, stage in enumerate(stages):
        if n < len(stages) - 1 and stage.endswith("+"):
            stage = stage[:-1]  # `.*` takes the other spaces
        parts.append(regex(stage))
    for line in lines:
        pos = 0
        for n, part in enumerate(parts):
            for m in part.finditer(line, pos):
                # `\b` beside a letter outside ASCII is no word edge.
                if stages[n].startswith(r"\b") and m.start() and is_letter(line[m.start() - 1]):
                    continue
                if stages[n].endswith((r"\b", r"\b)")) and is_letter(line[m.end():m.end() + 1]):
                    continue
                pos = m.end()
                break
            else:
                break
        else:
            return True
    return False


# A literal every match contains, and the pattern. The literal saves compiling the pattern for an ordinary command.
DENY = (
    ("rm", r"rm[[:space:]]+-rf?[[:space:]]+(/|~|\$HOME)([[:space:]]|$)"),
    ("rm", r"rm[[:space:]]+-rf?[[:space:]]+\*"),
    (":(){", r":\(\)\{.*\};:"),
    ("mkfs", r"mkfs(\.|[[:space:]])"),
    ("dd", r"dd[[:space:]]+if=.*of=/dev/sd"),
    ("chmod", r"chmod[[:space:]]+-R[[:space:]]+777[[:space:]]+/"),
    ("/dev/sd", r">[[:space:]]*/dev/sd[a-z]"),
    ("", r"(^|[^A-Za-z0-9_])(shutdown|reboot|halt|poweroff)([^A-Za-z0-9_]|$)"),
    ("--force", r"git[[:space:]]+push[[:space:]]+.*--force(-with-lease)?[[:space:]]+.*[[:space:]](main|master)"),
)


def quality(cmd, lines):
    for literal, ere in DENY:
        if literal in cmd and found(ere, lines):
            return (
                "cue:bash-quality-preflight blocked: command matches '" + ere + "'\n"
                "If you really mean it, ask the user first.\n"
            )


FILLERS = set(
    "wip fix fixes fixed update updates updated patch tweak tweaks misc changes cleanup refactor stuff things various".split()
)


def commit_message(cmd, lines):
    if "commit" not in cmd or not regex("[[:space:]]*git[[:space:]]+commit").match(cmd):
        return None
    if "--amend" in cmd or "--fixup" in cmd or "--squash" in cmd:
        return None
    if "-m" not in cmd and "--message" not in cmd:
        return None
    import shlex
    try:
        toks = shlex.split(cmd)
    except ValueError:
        return None
    msg = ""
    for i, t in enumerate(toks):
        if t in ("-m", "--message") and i + 1 < len(toks):
            msg = toks[i + 1]
            break
        if t.startswith("--message="):
            msg = t.split("=", 1)[1]
            break
        if t.startswith("-m") and len(t) > 2:
            msg = t[2:]
            break
    msg = msg.rstrip("\n")
    if not msg or "$(" in msg or "`" in msg:
        return None
    size = len(msg) if UTF8 else len(encoded(msg))
    if size < 15:
        return (
            "cue:commit-message-guard blocked: commit message is too short (" + str(size) + " chars):\n"
            '  "' + msg + '"\n'
            "Rewrite with a real subject — what changed and why.\n"
        )
    if re.sub("[.!?]", "", msg.translate(UPPER_TO_LOWER)).rstrip("\n") in FILLERS:
        return (
            'cue:commit-message-guard blocked: "' + msg + '" is a filler message.\n'
            "Say what changed: 'add X', 'fix Y crash on Z', etc.\n"
        )


BUILD_DIRS = {
    "node_modules", ".next", "dist", "__pycache__", ".cache", "build", ".turbo", "coverage", "target",
}


def safe_target(target):
    return target.startswith("-") or target.rsplit("/", 1)[-1] in BUILD_DIRS


def expand(word):
    """The names a glob stands for in this directory, by bash itself: `rm -rf *` is fine where only dist/ exists."""
    import subprocess
    try:
        r = subprocess.run(["bash", "-c", 'printf "%s\\0" $1', "expand", word], stdout=subprocess.PIPE, stdin=subprocess.DEVNULL)
    except (OSError, ValueError):
        return [word]
    return [os.fsdecode(n) for n in r.stdout.split(b"\0")[:-1]] if r.returncode == 0 else [word]


def recursive_delete(lines):
    if not found("rm[[:space:]]+(-[a-zA-Z]*r[a-zA-Z]*|--recursive)", lines):
        return False
    before = regex(".*rm[[:space:]]+(-[a-zA-Z]+[[:space:]]+)*")
    recursive = regex("--recursive[[:space:]]*")
    globs = []
    for line in lines:
        m = before.match(line)
        for target in re.split("[ \t]+", recursive.sub("", line[m.end():] if m else line, count=1)):
            if not target:
                continue
            if any(c in target for c in "*?[\\"):
                globs.append(target)
            elif not safe_target(target):
                return True
    return any(not safe_target(name) for target in globs for name in expand(target))


def careful_mode(cmd, lines):
    if recursive_delete(lines):
        return (
            "cue:careful blocked: recursive delete of a non-build path.\n"
            "Ask the user first or run a non-recursive rm. To disable: rm " + CAREFUL + "\n"
        )
    lower = [line.translate(UPPER_TO_LOWER) for line in lines]
    if found("drop[[:space:]]+(table|database)", lower):
        return "cue:careful blocked: SQL DROP TABLE/DATABASE. Confirm with the user first.\n"
    if found(r"\btruncate[[:space:]]+(table[[:space:]]+)?[a-z_]", lower):
        return "cue:careful blocked: SQL TRUNCATE deletes all rows. Confirm with the user first.\n"
    if found(r"git[[:space:]]+push[[:space:]]+.*(-f\b|--force\b|--force-with-lease\b)", lines):
        return "cue:careful blocked: git force-push. Other contributors may lose work.\n"
    if found("git[[:space:]]+reset[[:space:]]+--hard", lines):
        return "cue:careful blocked: git reset --hard discards uncommitted changes.\n"
    if found(r"git[[:space:]]+(checkout|restore)[[:space:]]+\.", lines):
        return "cue:careful blocked: git checkout/restore '.' discards uncommitted changes.\n"
    if found(r"kubectl[[:space:]]+delete\b", lines):
        return "cue:careful blocked: kubectl delete removes cluster resources. Confirm with the user.\n"
    if found("docker[[:space:]]+(rm[[:space:]]+-f|system[[:space:]]+prune)", lines):
        return "cue:careful blocked: docker force-remove/prune deletes containers/images.\n"


def heavy_queue(cmd):
    import shlex

    if not cmd.strip() or "run-heavy" in cmd or "no-heavy-queue" in cmd:
        return None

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

    if "<<" in cmd:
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
        return None

    example = hits[0]
    return (
        "⏳ heavy-queue-guard: this runs a heavy build/test (" + example + ").\n"
        "Several agent sessions share this machine's RAM — run it through the shared gx memory queue:\n"
        "  gx run-heavy -- " + example + "\n"
        "Whole command: gx run-heavy -- bash -c " + shlex.quote(cmd) + "\n"
        "(`gx mem-doctor` shows queue state; add `# no-heavy-queue` to bypass once.)\n"
    )


def encoded(text):
    return text.encode(sys.stdout.encoding, sys.stdout.errors)


def command_of(text):
    try:
        return json.loads(text).get("tool_input", {}).get("command", "")
    except Exception:
        return ""


def shell_text(raw):
    """The command as the first three scripts saw it: printed by Python into a bash variable."""
    try:
        text = str(command_of(raw.decode(sys.stdin.encoding, sys.stdin.errors)))
        encoded(text)
    except ValueError:  # bytes or lone surrogates that this locale cannot carry
        return ""
    return text.replace("\0", "").rstrip("\n")


def heavy_text(raw):
    # The script handed the payload over in one environment variable. Linux refuses more than 128 KB there.
    raw = raw.replace(b"\0", b"").rstrip(b"\n")
    if sys.platform.startswith("linux") and len("HQG_PAYLOAD=") + len(raw) + 1 > 131072:
        return ""
    cmd = command_of(os.fsdecode(raw))
    return cmd if isinstance(cmd, str) else ""


def old_script(name, raw):
    """A guard broke here (a bug): ask the script it came from. Without that, block rather than wave through."""
    import subprocess
    for folder in (os.path.dirname(SCRIPT), os.path.dirname(os.path.realpath(SCRIPT))):
        path = os.path.join(folder, name)
        if os.path.isfile(path):
            r = subprocess.run(["bash", path], input=raw, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
            return r.stderr.decode("utf-8", "surrogateescape") if r.returncode == 2 else None
    return "cue:bash-guards blocked: " + name + " could not check this command. Tell the user.\n"


def main():
    raw = sys.stdin.buffer.read().replace(b"\0", b"")  # as bash does in $(cat)
    cmd = shell_text(raw)
    lines = cmd.split("\n")
    guards = []
    if cmd:
        guards.append(("bash-quality-preflight.sh", lambda: quality(cmd, lines)))
        guards.append(("commit-message-guard.sh", lambda: commit_message(cmd, lines)))
        if CAREFUL:
            guards.append(("careful-mode.sh", lambda: careful_mode(cmd, lines)))
    if HEAVY:
        guards.append(("heavy-queue-guard.sh", lambda: heavy_queue(heavy_text(raw))))
    for name, guard in guards:
        try:
            message = guard()
        except Exception:
            message = old_script(name, raw)
        if message:
            # The queue guard's script let stderr escape what is no text; the others printed the bytes as they came.
            errors = "backslashreplace" if name == "heavy-queue-guard.sh" else "surrogateescape"
            sys.stderr.buffer.write(message.encode("utf-8", errors))
            sys.stderr.flush()
            sys.exit(2)


main()
