#!/usr/bin/env bash
# PreToolUse:Bash — send heavy local builds and tests through the shared queue.
# Exit 0 allows the call. Exit 2 blocks it with a retry template.
[[ "${GUARDEX_HEAVY_QUEUE:-}" == "0" || "${GUARDEX_HEAVY_ACTIVE:-}" == "1" ]] && exit 0
[[ "$OSTYPE" == linux* ]] || exit 0
type -P gx >/dev/null 2>&1 || exit 0

# Read the payload on a separate descriptor without putting it in the environment.
python3 -IS - 3<&0 2>/dev/null <<'PY'
import json
import os
import re
import sys
import time

PMS = {"pnpm", "npm", "yarn", "bun"}
HEAVY_SCRIPTS = {"test", "t", "build", "typecheck", "type-check", "tsc"}
RUN_SCRIPT = {"run", "run-script"}
DIR_FLAGS = {"-C", "--dir", "--prefix", "--cwd"}
WORKSPACE_FLAGS = {"--filter", "-F", "--workspace", "-w"}
INFO_FLAGS = {"--version", "-v", "--help", "-h"}
PREFIXES = {
    "command", "nice", "time", "env", "exec",
    "!", "{", "if", "elif", "then", "else", "while", "until", "do",
}
ASSIGNMENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
OPT_OUT = re.compile(r"(?<![\w-])no-heavy-queue(?![\w-])")
WORD_TEXT = re.compile(r'[^ \t\n;|&()<>\x60$\\\x27"]+')
DOUBLE_TEXT = re.compile(r'[^"\x60$\\]+')
REDIRECT = re.compile(r"(?:[0-9]+)?(?:<<<|<<-?|<>|>>|[<>]&|>\||[<>])|&>>?")
EXPANSION = "\0"


def shell_commands(source):
    # ponytail: scan literal shell syntax only. Never expand shell variables or
    # execute input. A complete Bash parser would be needed for dynamic commands.
    def scan(i, closing=None):
        commands, args, heredocs = [], [], []
        word = redirect = None
        bypass = False

        def finish_word():
            nonlocal word, redirect
            if word is None:
                return
            if redirect in ("<<", "<<-"):
                heredocs.append((word.replace(EXPANSION, ""), redirect == "<<-"))
            elif redirect is None:
                args.append(word)
            word = redirect = None

        def finish_command():
            nonlocal args
            finish_word()
            if args:
                commands.append(args)
                args = []

        def substitution(start):
            nonlocal bypass
            backtick = source[start] == "\x60"
            nested, skip, end = scan(start + (1 if backtick else 2), "\x60" if backtick else ")")
            commands.extend(nested)
            bypass |= skip
            return end

        while i < len(source):
            char = source[i]
            redir = REDIRECT.match(source, i) if word is None or char in "<>&" else None
            if source.startswith("\\\n", i):
                i += 2
            elif char in " \t":
                finish_word()
                i += 1
            elif word is None and char == "#":
                end = source.find("\n", i)
                end = len(source) if end < 0 else end
                bypass |= bool(OPT_OUT.search(source, i, end))
                i = end
            elif char == closing:
                finish_command()
                if heredocs:
                    raise ValueError("unclosed heredoc")
                return commands, bypass, i + 1
            elif source.startswith(("$(", "<(", ">("), i) or char == "\x60":
                i = substitution(i)
                word = (word or "") + EXPANSION
            elif redir:
                finish_word()
                text = redir.group()
                redirect = text.lstrip("0123456789")
                i = redir.end()
            elif char in ";|&()\n":
                finish_command()
                i += 1
                if char == "(":
                    nested, skip, i = scan(i, ")")
                    commands.extend(nested)
                    bypass |= skip
                if char == "\n" and heredocs:
                    for delimiter, strip_tabs in heredocs:
                        while i < len(source):
                            end = source.find("\n", i)
                            end = len(source) if end < 0 else end
                            line = source[i:end]
                            i = min(end + 1, len(source))
                            if (line.lstrip("\t") if strip_tabs else line) == delimiter:
                                break
                        else:
                            raise ValueError("unclosed heredoc")
                    heredocs.clear()
            else:
                word = word or ""
                if char == "'":
                    end = source.index("'", i + 1)
                    word += source[i + 1:end]
                    i = end + 1
                elif char == '"':
                    i += 1
                    while source[i] != '"':
                        text = DOUBLE_TEXT.match(source, i)
                        if text:
                            word += text.group()
                            i = text.end()
                        elif source[i] == "\\":
                            following = source[i + 1]
                            if following != "\n":
                                word += following if following in '"\\$\x60' else "\\" + following
                            i += 2
                        elif source.startswith("$(", i) or source[i] == "\x60":
                            i = substitution(i)
                            word += EXPANSION
                        else:
                            word += EXPANSION + "$"
                            i += 1
                    i += 1
                elif char == "\\":
                    word += source[i + 1]
                    i += 2
                elif char == "$":
                    word += EXPANSION + "$"
                    i += 1
                else:
                    text = WORD_TEXT.match(source, i)
                    word += text.group()
                    i = text.end()
        if closing or heredocs or redirect in ("<<", "<<-"):
            raise ValueError("unclosed shell input")
        finish_command()
        return commands, bypass, i

    commands, bypass, _ = scan(0)
    return commands, bypass


def unprefix(args):
    while args and (ASSIGNMENT.match(args[0]) or args[0] in PREFIXES):
        args = args[1:]
    if args[:1] == ["timeout"]:
        args = [arg for arg in args[1:] if not arg.startswith("-")][1:]
    return args


def queued(args):
    return (
        len(args) > 3 and os.path.basename(args[0]) == "gx"
        and args[1:3] == ["run-heavy", "--"]
    )


def heavy_binary(args):
    if not args:
        return False
    name, rest = os.path.basename(args[0]), args[1:]
    if INFO_FLAGS.intersection(rest):
        return False
    if name in {"tsc", "vitest", "jest", "vue-tsc"}:
        return not (name == "vitest" and rest[:1] == ["list"])
    return name in {"vite", "next", "nuxt", "astro"} and "build" in rest[:2]


def bash_script(args):
    args = iter(args)
    for arg in args:
        if arg in {"--rcfile", "--init-file", "-o", "+o", "-O", "+O"}:
            next(args, None)
        elif arg in {"--", "-"} or not arg.startswith(("-", "+")):
            return None
        elif arg.startswith("-") and not arg.startswith("--") and "c" in arg[1:]:
            script = next(args, "")
            return next(args, "") if script == "--" else script
    return None


def script_already_queued(cwd, name):
    if cwd is None:
        return False
    try:
        with open(os.path.join(cwd, "package.json"), encoding="utf-8") as file:
            manifest = json.load(file)
        body = manifest.get("scripts", {}).get(name, "")
        if not isinstance(body, str):
            return False
        commands, _ = shell_commands(body)
    except (OSError, ValueError, TypeError, AttributeError, IndexError, RecursionError):
        return False
    return bool(commands) and (
        commands[0][:2] == ["node", "scripts/heavy-lock.mjs"]
        or any(queued(unprefix(args)) for args in commands)
    )


def package_args(args, cwd):
    workspace = False
    while args and args[0].startswith("-"):
        flag, equals, value = args[0].partition("=")
        args = args[1:]
        if flag in DIR_FLAGS | WORKSPACE_FLAGS:
            if not equals:
                value, *args = args or [""]
            if flag in DIR_FLAGS:
                if not value or EXPANSION in value:
                    cwd = None
                elif os.path.isabs(value):
                    cwd = value
                elif cwd is not None:
                    cwd = os.path.join(cwd, value)
            else:
                workspace = True
        elif flag in {"-r", "--recursive", "--workspaces"} or flag.startswith("-F"):
            workspace = True
    return args, None if workspace else cwd


def has_heavy(source, cwd):
    try:
        commands, bypass = shell_commands(source)
    except (ValueError, IndexError, RecursionError):
        return False
    if bypass:
        return False
    for command in commands:
        args = unprefix(command)
        if not args or queued(args):
            continue
        head, rest = os.path.basename(args[0]), args[1:]
        if head in {"cd", "pushd", "popd"}:
            # A conditional cd can change which package manifest a later job uses.
            cwd = None
        elif head == "bash":
            script = bash_script(rest)
            if script and EXPANSION not in script and has_heavy(script, cwd):
                return True
        elif head in {"npx", "bunx", "pnpx"}:
            if heavy_binary([arg for arg in rest if not arg.startswith("-")]):
                return True
        elif head in PMS:
            rest, package_dir = package_args(rest, cwd)
            verb = rest[0] if rest else ""
            if verb in {"exec", "dlx", "x"}:
                if heavy_binary([arg for arg in rest[1:] if not arg.startswith("-")]):
                    return True
                continue
            explicit_script = verb in RUN_SCRIPT
            if explicit_script:
                rest, package_dir = package_args(rest[1:], package_dir)
            elif head == "bun" and verb in {"build", "test"}:
                # These are Bun builtins. Only "bun run" invokes the scripts.
                return True
            name = rest[0] if rest else ""
            if name in HEAVY_SCRIPTS or name.split(":", 1)[0] in {"build", "test"}:
                if name == "t" and not explicit_script and head in {"npm", "pnpm"}:
                    name = "test"
                if not script_already_queued(package_dir, name):
                    return True
            elif not explicit_script and heavy_binary(rest):
                return True
        elif heavy_binary(args):
            return True
    return False


def queue_usable():
    for directory in os.get_exec_path():
        gx = os.path.abspath(os.path.join(directory, "gx"))
        if os.path.isfile(gx) and os.access(gx, os.X_OK):
            break
    else:
        return False
    runtime = os.environ.get("XDG_RUNTIME_DIR", "")
    cache = None
    if os.path.isabs(runtime):
        info = os.stat(gx)
        key = f"{info.st_dev:x}-{info.st_ino:x}-{info.st_mtime_ns:x}-{info.st_size:x}"
        cache = os.path.join(runtime, f"cue-heavy-queue-{key}")
        try:
            if 0 <= time.time() - os.stat(cache).st_mtime < 86400:
                with open(cache, "rb") as file:
                    usable = file.read(2)
                if usable in (b"0", b"1"):
                    return usable == b"1"
        except OSError:
            pass

    import subprocess

    try:
        usable = subprocess.run(
            [gx, "run-heavy", "--help"], stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=2,
        ).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        usable = False
    if cache is not None:
        import tempfile

        try:
            with tempfile.NamedTemporaryFile(dir=runtime, delete=False) as pending:
                try:
                    pending.write(b"1" if usable else b"0")
                    pending.close()
                    os.replace(pending.name, cache)
                finally:
                    if os.path.exists(pending.name):
                        os.unlink(pending.name)
        except OSError:
            pass
    return usable


try:
    with os.fdopen(3) as payload_stream:
        payload = json.load(payload_stream)
    source = payload["tool_input"]["command"]
    cwd = payload.get("cwd") or os.getcwd()
    if isinstance(source, str) and "\0" not in source and has_heavy(source, cwd) and queue_usable():
        sys.exit(2)
except (OSError, ValueError, TypeError, KeyError, IndexError, RecursionError):
    pass
PY

if [[ $? == "2" ]]; then
    printf '%s\n' \
        'heavy-queue-guard: run this heavy build or test through the shared memory queue:' \
        '  gx run-heavy -- <your heavy command>' \
        'Use gx mem-doctor to inspect the queue, or add a # no-heavy-queue comment to bypass it once.' >&2
    exit 2
fi
exit 0
