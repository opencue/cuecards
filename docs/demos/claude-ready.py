#!/usr/bin/env python3
"""Mark the demo runtime's Claude Code as onboarded and the demo folder as trusted.

Usage: claude-ready.py <demo-home> <project-dir>. Only touches files under the
demo's temporary HOME, never the real ~/.claude.
"""
import glob, json, os, sys

home, project = sys.argv[1], sys.argv[2]
paths = glob.glob(os.path.join(home, ".config/cue/runtime/*/claude/.claude.json"))
if not paths:
    sys.exit("claude-ready: no runtime .claude.json under the demo HOME; did the warm-up launch fail?")
for path in paths:
    with open(path) as f:
        data = json.load(f)
    data["hasCompletedOnboarding"] = True
    data["theme"] = "dark"
    proj = data.setdefault("projects", {}).setdefault(project, {})
    proj["hasTrustDialogAccepted"] = True
    proj["hasCompletedProjectOnboarding"] = True
    with open(path, "w") as f:
        json.dump(data, f, indent=2)
