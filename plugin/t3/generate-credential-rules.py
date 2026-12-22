#!/usr/bin/env python3
"""Generate the JavaScript credential rules from the privacy crate's documents.

Native hooks run without the addon. They read the same vendored catalogue and
supplement as `tracedecay-privacy`, translated here from RE2 to JavaScript.
Run it after either document changes. `--check` only compares.
"""
import json
from pathlib import Path
import re
import sys
import tomllib

PLUGIN = Path(__file__).resolve().parent
RULES = PLUGIN.parents[1] / "crates/tracedecay-privacy/src/rules"
OUTPUT = PLUGIN / "src/core/credentialRules.ts"
ASSIGNMENT_PREAMBLE = r"(?i)[\w.-]{0,50}?"
# A few upstream rules repeat their optional context prefix. The copy matches
# the same secrets, but a backtracking engine retries every split between them.
REPEATED_PREAMBLE = r"[\w.-]{0,50}?(?i:[\w.-]{0,50}?"
INLINE_FLAGS = re.compile(r"\(\?([is]*)(?:-([is]+))?([:)])")


def javascript(source):
    """RE2 to JavaScript. Raises instead of guessing at an unknown construct."""
    source = source.replace(REPEATED_PREAMBLE, REPEATED_PREAMBLE[len(r"[\w.-]{0,50}?"):])
    ignore_case = source.startswith(("(?i)", "(?is)"))
    out = []
    # Each open group: whether `.` crosses lines, and the parentheses to close.
    groups = [[False, 0]]
    index = 0
    while index < len(source):
        rest = source[index:]
        if rest[0] == "\\":
            if rest[1] == "z":
                out.append(r"(?![\s\S])")
            elif rest[1].isalpha() and rest[1] not in "bBdDnrsStwWx":
                raise ValueError(f"unsupported escape \\{rest[1]}")
            else:
                out.append(rest[:2])
            index += 2
        elif rest[0] == "[":
            end = 2 if rest[1] == "^" else 1
            out.append(rest[:end])
            if rest[end] == "]":
                out.append(r"\]")
                end += 1
            while rest[end] != "]":
                if rest.startswith("[:", end):
                    if not rest.startswith("[:alnum:]", end):
                        raise ValueError("unsupported character class")
                    out.append("0-9A-Za-z")
                    end += len("[:alnum:]")
                else:
                    size = 2 if rest[end] == "\\" else 1
                    out.append(rest[end:end + size])
                    end += size
            out.append("]")
            index += end + 1
        elif flags := INLINE_FLAGS.match(rest):
            on, off, close = flags.group(1), flags.group(2) or "", flags.group(3)
            dot_all = (groups[-1][0] or "s" in on) and "s" not in off
            modifier = f"(?{'i' * ('i' in on)}{'-i' * ('i' in off)}:"
            if close == ":":
                out.append(modifier)
                groups.append([dot_all, 1])
            else:
                # An inline flag lasts until its enclosing group ends. The
                # leading one becomes the expression's own flag.
                groups[-1][0] = dot_all
                if index > 0 and modifier != "(?:":
                    out.append(modifier)
                    groups[-1][1] += 1
            index += flags.end()
        elif rest[0] == "(":
            opening = re.match(r"\(\?P<\w+>|\((?!\?)", rest)
            if not opening:
                raise ValueError("unsupported group")
            out.append(opening.group().replace("?P", "?"))
            groups.append([groups[-1][0], 1])
            index += opening.end()
        elif rest[0] == ")":
            out.append(")" * groups.pop()[1])
            index += 1
        else:
            dot = r"[\s\S]" if groups[-1][0] else r"[^\n]"
            out.append(dot if rest[0] == "." else rest[0])
            index += 1
    if len(groups) != 1:
        raise ValueError("unbalanced group")
    return ["".join(out) + ")" * groups[0][1], "i" if ignore_case else ""]


def allowlists(owner):
    """Path criteria cannot match a message, so an AND over one never excuses."""
    found = []
    for entry in owner.get("allowlists", []) + [owner[key] for key in ("allowlist",) if key in owner]:
        regexes, stopwords = entry.get("regexes", []), entry.get("stopwords", [])
        every = entry.get("condition", "").upper() == "AND"
        if not (regexes or stopwords) or (every and ("paths" in entry or "path" in entry)):
            continue
        found.append({
            "every": every, "target": entry.get("regexTarget", "secret"),
            "regexes": [javascript(regex) for regex in regexes],
            "stopwords": [word.lower() for word in stopwords],
        })
    return found


def translate(document, rule, shared):
    kind = rule.get("kind") if document == "supplement" else (
        "private_key" if rule["id"] == "private-key"
        else "credential_assignment" if rule["regex"].startswith(ASSIGNMENT_PREAMBLE)
        else "known_credential")
    if kind not in ("private_key", "bearer_token", "known_credential", "credential_assignment"):
        raise ValueError("unknown kind")
    try:
        regex = javascript(rule["regex"])
    except ValueError as error:
        raise ValueError(f"{rule['id']}: {error}") from error
    result = {"id": rule["id"], "kind": kind, "regex": regex,
              "keywords": [word.lower() for word in rule.get("keywords", [])], "allowlists": allowlists(rule),
              "documentAllowlist": shared}
    for source, target in (("entropy", "entropy"), ("secretGroup", "secretGroup"),
                           ("assignment_min_len", "assignmentMinLength")):
        if source in rule:
            result[target] = rule[source]
    return result


def generate():
    supplement = tomllib.loads((RULES / "supplement.toml").read_text())
    vendored = tomllib.loads((RULES / "vendor/gitleaks/gitleaks.toml").read_text())
    rules = [translate("supplement", rule, False) for rule in supplement["rules"]
             if "observation" in rule["profiles"]]
    rules += [translate("vendored", rule, True) for rule in vendored["rules"] if "regex" in rule]
    if len({rule["id"] for rule in rules}) != len(rules):
        raise ValueError("duplicate rule id")
    lines = "".join(f"  {json.dumps(rule, ensure_ascii=False)},\n" for rule in rules)
    return f"""// Generated by plugin/t3/generate-credential-rules.py from
// crates/tracedecay-privacy/src/rules. Do not edit.
// Provider rules: gitleaks, MIT, Copyright (c) 2019 Zachary Rice.
export type RuleRegex = readonly [source: string, flags: string];
export interface RuleAllowlist {{
  readonly every: boolean;
  readonly target: string;
  readonly regexes: readonly RuleRegex[];
  readonly stopwords: readonly string[];
}}
export interface CredentialRule {{
  readonly id: string;
  readonly kind: string;
  readonly regex: RuleRegex;
  readonly keywords: readonly string[];
  readonly allowlists: readonly RuleAllowlist[];
  readonly documentAllowlist: boolean;
  readonly entropy?: number;
  readonly secretGroup?: number;
  readonly assignmentMinLength?: number;
}}
export const documentAllowlists: readonly RuleAllowlist[] = {json.dumps(allowlists(vendored), ensure_ascii=False)};
export const credentialRules: readonly CredentialRule[] = [
{lines}];
"""


if __name__ == "__main__":
    expected = generate()
    if sys.argv[1:] == ["--check"]:
        if not OUTPUT.is_file() or OUTPUT.read_text() != expected:
            sys.exit(f"{OUTPUT.name} is stale. Run python3 plugin/t3/generate-credential-rules.py.")
    elif sys.argv[1:]:
        sys.exit("Usage: generate-credential-rules.py [--check]")
    else:
        OUTPUT.write_text(expected)
