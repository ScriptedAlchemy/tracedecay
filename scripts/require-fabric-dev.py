#!/usr/bin/env python3
"""PreToolUse hook: refuse heavy development commands outside scripts/dev.

Registered in .claude/settings.json and .codex/hooks.json. Exits 2 with a
message when an agent starts cargo, Bazel or a pnpm build, test or type check
in the submitting machine's shell. Inactive on machines without `fabric`.

The command is tokenized with shlex, not interpreted. Shell `-c` strings,
`eval` arguments, subshells and command substitutions are checked like the
outer command, and leading wrappers such as env, nice, time, xargs and sudo
are skipped. A command shlex cannot tokenize is split on shell operators.
"""
import json
import os
import re
import shlex
import shutil
import sys

TOOLS = {"cargo", "bazel", "bazelisk", "rustc", "vitest", "tsc", "rsbuild"}
RUNNERS = {"pnpm", "npm", "npx", "yarn"}
HEAVY = {"test", "build", "typecheck", "check", "lint"} | TOOLS
SHELLS = {"sh", "bash", "zsh", "dash", "ksh", "fish"}
# Wrappers that run the rest of their arguments as a command, with the options
# that take a separate value.
WRAPPERS = {
    "env": {"-u", "--unset", "-C", "--chdir"},
    "nice": {"-n", "--adjustment"},
    "time": {"-f", "--format", "-o", "--output"},
    "nohup": set(),
    "command": set(),
    "builtin": set(),
    "exec": {"-a"},
    "xargs": {"-a", "--arg-file", "-d", "--delimiter", "-E", "-I", "-L", "--max-lines",
              "-n", "--max-args", "-P", "--max-procs", "-s", "--max-chars"},
    "sudo": {"-u", "--user", "-g", "--group", "-h", "--host", "-p", "--prompt", "-C",
             "--close-from", "-D", "--chdir", "-r", "--role", "-t", "--type", "-U",
             "--other-user", "-T", "--command-timeout", "-R", "--chroot"},
    "doas": {"-u", "-C"},
    "timeout": {"-s", "--signal", "-k", "--kill-after"},
    "stdbuf": {"-i", "--input", "-o", "--output", "-e", "--error"},
}
FIND_EXEC = {"-exec", "-execdir", "-ok", "-okdir"}
KEYWORDS = {"!", "{", "}", "if", "then", "else", "elif", "fi", "do", "done", "while", "until"}
REDIRECTS = {"<", ">", ">>", ">|", "<>", ">&", "<&", "&>", "&>>", "<<", "<<<", "<<-"}
ASSIGNMENT = re.compile(r"[A-Za-z_][A-Za-z0-9_]*=")
HEREDOC = re.compile(r"(?<!<)<<-?\s*(['\"]?)([A-Za-z0-9_.-]+)\1")
MAX_DEPTH = 8


def heredocs(command):
    """Remove here-document bodies, which are data rather than commands.
    Return the remaining text and the bodies whose substitutions still run."""
    lines, kept, live = command.split("\n"), [], []
    while lines:
        line = lines.pop(0)
        kept.append(line)
        for quote, delimiter in HEREDOC.findall(line):
            body = []
            while lines and lines[0].lstrip("\t") != delimiter:
                body.append(lines.pop(0))
            if lines:
                lines.pop(0)
            if not quote:
                live.append("\n".join(body))
    return "\n".join(kept), live


def closing(command, start):
    """Return the index of the parenthesis closing the one before start."""
    depth, index, quote = 1, start, None
    while index < len(command):
        char = command[index]
        if char == "\\":
            index += 1
        elif quote:
            quote = None if char == quote else quote
        elif char in "'\"":
            quote = char
        elif char == "(":
            depth += 1
        elif char == ")":
            depth -= 1
            if depth == 0:
                return index
        index += 1
    return index


def substitutions(command):
    """Yield the bodies of $(...), <(...), >(...) and `...` outside single quotes."""
    index, quoted = 0, False
    while index < len(command):
        char = command[index]
        if char == "\\":
            index += 2
            continue
        if char == "'" and not quoted:
            index = command.find("'", index + 1)
            if index == -1:
                return
        elif char == '"':
            quoted = not quoted
        elif char == "`":
            end = command.find("`", index + 1)
            end = len(command) if end == -1 else end
            yield command[index + 1:end]
            index = end
        elif char in "$<>" and command[index + 1:index + 2] == "(":
            end = closing(command, index + 2)
            yield command[index + 2:end]
            index = end
        index += 1


def simple_commands(command):
    """Split command into lists of words, one per simple command, or None if
    shlex cannot tokenize it."""
    lexer = shlex.shlex(command.replace("\n", ";"), posix=True, punctuation_chars=True)
    lexer.whitespace_split = True
    lexer.commenters = ""
    try:
        tokens = list(lexer)
    except ValueError:
        return None
    commands, words, redirect = [], [], False
    for token in tokens:
        if redirect:
            redirect = False
        elif token in REDIRECTS:
            redirect = True
            if words and words[-1].isdigit():
                words.pop()
        elif token and set(token) <= set("();<>|&"):
            commands.append(words)
            words = []
        else:
            words.append(token)
    commands.append(words)
    return commands


def strip_wrappers(words):
    """Drop assignments, keywords and wrapper commands in front of the command
    word. Return None when the command only looks a name up."""
    while words:
        word = os.path.basename(words[0])
        if ASSIGNMENT.match(words[0]) or words[0] in KEYWORDS:
            words = words[1:]
            continue
        if word not in WRAPPERS:
            return words
        takes_value, rest = WRAPPERS[word], words[1:]
        while rest and rest[0].startswith("-") and rest[0] != "-":
            option = rest.pop(0)
            if option == "--":
                break
            if word == "command" and option in {"-v", "-V"}:
                return None
            if word == "env" and option in {"-S", "--split-string"} and rest:
                rest = shlex.split(rest[0]) + rest[1:] if rest[0] else rest[1:]
            elif option.split("=")[0] in takes_value and "=" not in option and rest:
                rest.pop(0)
        if word == "timeout" and rest:
            rest = rest[1:]
        words = rest
    return words


def shell_script(words):
    """Return the -c string of a shell invocation, or None."""
    rest, inline = words[1:], False
    while rest:
        option = rest.pop(0)
        if option == "--":
            break
        if not option.startswith(("-", "+")):
            return option if inline else None
        if option in {"-o", "+o", "-O", "+O"} and rest:
            rest.pop(0)
        elif option.startswith("-") and not option.startswith("--") and "c" in option:
            inline = True
    return rest[0] if inline and rest else None


def heavy_command(command, depth=0):
    """Return the first simple command that should run through scripts/dev."""
    if depth > MAX_DEPTH:
        return command if TOOLS.intersection(re.findall(r"[\w.-]+", command)) else None
    command, bodies = heredocs(command)
    for inner in [*substitutions(command), *(part for body in bodies for part in substitutions(body))]:
        found = heavy_command(inner, depth + 1)
        if found:
            return found
    commands = simple_commands(command)
    if commands is None:
        commands = [segment.split() for segment in re.split(r"&&|\|\||[;|&\n()`]|\$\(", command)]
    for words in commands:
        words = strip_wrappers(words)
        if not words:
            continue
        name = os.path.basename(words[0])
        if name in TOOLS or (name in RUNNERS and HEAVY.intersection(words[1:])):
            return " ".join(words)
        nested = []
        if name in SHELLS:
            nested = [shell_script(words) or ""]
        elif name == "eval":
            nested = [" ".join(words[1:])]
        elif name == "find":
            nested = [shlex.join(words[i + 1:]) for i, word in enumerate(words) if word in FIND_EXEC]
        for inner in nested:
            found = heavy_command(inner, depth + 1)
            if found:
                return found
    return None


def main():
    payload = json.load(sys.stdin)
    command = payload.get("tool_input", {}).get("command", "")
    if isinstance(command, list):
        command = shlex.join(str(word) for word in command)
    heavy = heavy_command(command) if isinstance(command, str) else None
    if heavy and shutil.which("fabric"):
        rerun = "scripts/dev bazel ... (Rust builds go through Bazel)" if heavy.startswith("cargo") \
            else f"scripts/dev {heavy}"
        print("Development commands run on the Fabric fleet, not this machine's shell. "
              f"Rerun as:\n  {rerun}\nSee docs/remote-execution.md.", file=sys.stderr)
        sys.exit(2)


if __name__ == "__main__":
    main()
