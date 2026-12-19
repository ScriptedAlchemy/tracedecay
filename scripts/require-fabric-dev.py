#!/usr/bin/env python3
"""PreToolUse hook: refuse heavy development commands outside scripts/dev.

Registered in .claude/settings.json and .codex/hooks.json. Exits 2 with a
message when an agent starts cargo, Bazel or a pnpm build, test or type check
in the submitting machine's shell. Inactive on machines without `fabric`.
"""
import json
import os
import re
import shutil
import sys

TOOLS = {"cargo", "bazel", "bazelisk", "rustc", "vitest", "tsc", "rsbuild"}
RUNNERS = {"pnpm", "npm", "npx", "yarn"}
HEAVY = {"test", "build", "typecheck", "check", "lint", "vitest", "tsc", "rsbuild"}
PREFIXES = {"time", "env", "nice", "command", "exec", "nohup"}


def heavy_command(command):
    """Return the first simple command that should run through scripts/dev."""
    for segment in re.split(r"&&|\|\||[;|&\n()`]|\$\(", command):
        words = segment.split()
        while words:
            if re.match(r"[A-Za-z_][A-Za-z0-9_]*=", words[0]) or words[0] in PREFIXES:
                words = words[1:]
            elif words[0] == "timeout" and len(words) > 1:
                words = words[2:]
            else:
                break
        name = os.path.basename(words[0]) if words else ""
        if name in TOOLS or (name in RUNNERS and HEAVY.intersection(words[1:])):
            return " ".join(words)
    return None


def main():
    payload = json.load(sys.stdin)
    command = payload.get("tool_input", {}).get("command", "")
    if isinstance(command, list):
        command = " ".join(command)
    heavy = heavy_command(command) if isinstance(command, str) else None
    if heavy and shutil.which("fabric"):
        rerun = "scripts/dev bazel ... (Rust builds go through Bazel)" if heavy.startswith("cargo") \
            else f"scripts/dev {heavy}"
        print("Development commands run on the Fabric fleet, not this machine's shell. "
              f"Rerun as:\n  {rerun}\nSee docs/remote-execution.md.", file=sys.stderr)
        sys.exit(2)


if __name__ == "__main__":
    main()
