#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.10"
# dependencies = ["pyyaml==6.0.3"]
# ///
"""Run TraceDecay's open PRs (including drafts) in disposable Fabric Linux guests."""
from __future__ import annotations

import argparse
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
import json
import os
from pathlib import Path
import runpy
import shlex
import subprocess
import sys
import tarfile
import tempfile
import time

import yaml

if __package__:
    from . import fabric_pr_pool as pool
    from . import fabric_pr_span as span
else:
    import fabric_pr_pool as pool
    import fabric_pr_span as span

ROOT = Path(__file__).resolve().parents[1]
REPO = "ScriptedAlchemy/tracedecay"
OPEN_PRS = """
query($owner: String!, $name: String!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(first: 100, after: $endCursor, states: OPEN, orderBy: {field: CREATED_AT, direction: DESC}) {
      nodes { number headRefOid headRefName baseRefName isDraft headRepository { nameWithOwner } }
      pageInfo { hasNextPage endCursor }
    }
  }
}
"""
HOME = Path.home() / ".local/share/tracedecay/ci"
CHECKS = ("benchmark-harness", "gates", "dashboard", "linux-test", "clippy",
          "grammar-profiles", "shipped-cli")
IMAGE_SETUP = {"python3 -m pip install pyyaml==6.0.3"}
OOM_REPORT = """trap 'grep "^oom_kill " /proc/vmstat || true; df -h . || true' EXIT"""
LINUX_TEST_SETUP = """mount --rbind /dev /dev
mount -o remount,bind,ro /dev
mkdir /tmp/bazel /var/bazel
mount --bind /tmp/bazel /var/bazel
cat >> "$HOME/.bazelrc" <<'LINUX_TEST'
startup --output_user_root=/var/bazel
test:ci --run_under="/usr/bin/setpriv --bounding-set=-dac_override,-dac_read_search"
LINUX_TEST
"""


def output(*args, cwd=ROOT, **kwargs):
    return subprocess.check_output(args, cwd=cwd, text=True, **kwargs).rstrip("\n")


def prepare(roots, trusted_revision):
    commit = output("git", "rev-parse", "--verify", "--end-of-options", trusted_revision + "^{commit}")
    roots.mkdir(parents=True, exist_ok=True)
    for arch in ("arm64", "amd64"):
        with tempfile.TemporaryDirectory(dir=roots) as staging:
            archive = Path(staging) / f"{arch}.tar"
            with subprocess.Popen(["git", "archive", "--add-file=scripts/bazel/fabric-ci.Dockerfile", commit],
                                  cwd=ROOT, stdout=subprocess.PIPE) as context:
                with context.stdout:
                    subprocess.run(["docker", "buildx", "build", "--platform", f"linux/{arch}",
                                    "--output", f"type=tar,dest={archive}", "-f", "fabric-ci.Dockerfile", "-"],
                                   stdin=context.stdout, check=True)
            if context.returncode:
                raise subprocess.CalledProcessError(context.returncode, context.args)
            archive.chmod(0o600)
            archive.replace(roots / archive.name)


def open_prs():
    owner, name = REPO.split("/")
    pages = json.loads(output("gh", "api", "graphql", "--paginate", "--slurp",
                              "-f", f"query={OPEN_PRS}", "-f", f"owner={owner}", "-f", f"name={name}"))
    return {p["number"]: dict(head=p["headRefOid"], branch=p["headRefName"], base=p["baseRefName"],
                              draft=p["isDraft"], fork=(p["headRepository"] or {}).get("nameWithOwner") != REPO)
            for page in pages for p in page["data"]["repository"]["pullRequests"]["nodes"]}


def snapshot(directory, prs):
    history = directory / "history"
    output("git", "init", "--quiet", "--bare", "--template=", history)
    refs = {f"+refs/heads/{p['base']}:refs/heads/{p['base']}" for p in prs.values()}
    refs.update(f"+refs/pull/{n}/head:refs/pr/{n}" for n in prs)
    output("git", "fetch", "-q", "--no-write-fetch-head", "--no-tags", "--no-recurse-submodules",
           "--stdin", output("git", "remote", "get-url", "origin"),
           input="\n".join(sorted(refs)) + "\n", cwd=history)
    return history


def trusted_scope(git, base, head, fork):
    policy = "scripts/ci-change-scope.py"
    entry = git("ls-tree", base, "--", policy).split()
    if fork or not entry or entry[2] != git("hash-object", ROOT / policy):
        return True, True
    scope = runpy.run_path(str(ROOT / policy))
    names = git("diff", "--name-only", "--no-renames", "-z", f"{base}...{head}")
    paths = [(name, "") for name in names.split("\0") if name]
    grammar = scope.get("changed_paths_reach_grammar_profiles")
    return scope["changed_paths_reach_bazel"](paths, len(paths)), bool(grammar and grammar(paths, len(paths)))


def deterministic_merge_commit(git, number, tree, base, head):
    stamp = git("show", "-s", "--format=%cI", head)
    env = os.environ.copy()
    for role in ("AUTHOR", "COMMITTER"):
        env.update({f"GIT_{role}_NAME": "Fabric CI", f"GIT_{role}_EMAIL": "ci@localhost",
                    f"GIT_{role}_DATE": stamp})
    return git("commit-tree", tree, "-p", base, "-p", head, "-m", f"Test PR #{number}", env=env)


def integrate(history, number, pr):
    def git(*args, **kwargs):
        return output("git", *args, cwd=history, **kwargs)

    head = git("rev-parse", f"refs/pr/{number}")
    if head != pr["head"]:
        return dict(problem="head moved during fetch")
    base = git("rev-parse", "refs/heads/" + pr["base"])
    merge = subprocess.run(["git", "merge-tree", "--write-tree", "--name-only", base, head],
                           capture_output=True, text=True, cwd=history)
    if merge.returncode == 1:
        return dict(base_sha=base, problem="merge conflict", detail=merge.stdout)
    merge.check_returncode()
    tree = merge.stdout.splitlines()[0]
    commit = deterministic_merge_commit(git, number, tree, base, head)
    git("update-ref", f"refs/ci/{number}", commit)

    bazel, grammar = trusted_scope(git, base, head, pr["fork"])
    checks = ["benchmark-harness", "gates"]
    if bazel or pr["draft"]:
        checks.extend(["dashboard", "linux-test", "clippy"])
    if grammar:
        checks.append("grammar-profiles")
    if pr["branch"].startswith("release-please--"):
        checks.append("shipped-cli")
    return dict(base_sha=base, commit=commit, tree=tree, checks=checks)


def shell_step(name, command, cwd="."):
    if "${{" in command:
        raise ValueError(f"Unresolved Actions expression in {name}")
    return f"echo {shlex.quote('+++ ' + name)}\n(cd {shlex.quote(cwd)} && exec bash -eo pipefail -c {shlex.quote(command)})"


def action_steps(action, read):
    for step in read(f".github/actions/{action}/action.yml")["runs"]["steps"]:
        if "run" in step and step.get("if") not in ("runner.os == 'Windows'", "runner.os == 'macOS'"):
            if step["run"].strip() in IMAGE_SETUP:
                continue
            yield shell_step(step["name"], step["run"])


def recipe(check, jobs, read=None, span=False):
    parts = []
    if check == "linux-test":
        parts.append(OOM_REPORT)
    install = "pnpm install --frozen-lockfile --store-dir=" + ('"$HOME/pnpm-store"' if span else "/opt/pnpm-store")
    if check == "gates":
        parts.append("unset TRACEDECAY_FABRIC_REVISION")
        if span:
            parts.extend(['mkdir -p "$HOME/bin"', 'export PATH="$HOME/bin:$PATH"'])
        binary = '"$HOME/bin/pnpm"' if span else "/usr/local/bin/pnpm"
        parts.append("ln -sf /usr/local/lib/node_modules/pnpm/node_modules/@pnpm/exe.linux-*/pnpm " + binary)
    if check == "shipped-cli":
        parts.extend([shell_step("Install workspace", install),
                      'export TAG="v$(cat version.txt)" VERIFY_INSTALL=true',
                      *action_steps("package-dashboard", read),
                      'export DEST=target/x86_64-unknown-linux-gnu/release CONFIG=release',
                      'export BUILD_CONFIG=release ADDON_DEST="$DEST"',
                      *action_steps("build-cli", read), *action_steps("build-sdk-addon", read),
                      'export BINARY="$PWD/$DEST/tracedecay" ADDON="$PWD/$DEST/tracedecay_sdk_node.node"',
                      'export ASSET_PREFIX="tracedecay-$TAG" PLATFORM=x86_64-linux ARCHIVE_FORMAT=tar.gz',
                      'export SOURCE_EPOCH="$(git show -s --format=%ct HEAD)" TRACEDECAY_BIN="$BINARY"',
                      *action_steps("package-release", read)])
    for step in jobs[check]["steps"]:
        uses = step.get("uses", "")
        if uses == "./.github/actions/setup-pnpm":
            parts.append(shell_step("Install workspace", install))
        elif uses == "./.github/actions/package-dashboard":
            parts.extend(['export TAG="v$(cat version.txt)" VERIFY_INSTALL=true',
                          *action_steps("package-dashboard", read)])
        elif "run" in step and not step.get("continue-on-error"):
            cmd = step["run"]
            if cmd.strip() == "python3 scripts/check-rusqlite-storage-boundary.py":
                parts.extend(['tools=("$PWD"/bazel-bin/scripts/gen_builds.runfiles/*cargo_host_tools/bin)',
                              'test -x "${tools[0]}/cargo"', 'export PATH="${tools[0]}:$PATH"'])
            if check == "linux-test":
                if "SHARD" in step.get("env", {}):
                    parts.append("export SHARD=fleet")
                if "${{ steps.targets.outputs.patterns }}" in cmd:
                    cmd = cmd.replace("${{ steps.targets.outputs.patterns }}", '"${targets[@]}"')
                    cmd = 'read -ra targets <<< "$(sed -n \'s/^patterns=//p\' "$GITHUB_OUTPUT")"\n' \
                          'test "${#targets[@]}" -gt 0\n' + cmd
                    if "prebuild" in step.get("if", ""):
                        cmd = 'grep -qx prebuild=false "$GITHUB_OUTPUT" && exit 0\n' + cmd
            parts.append(shell_step(step["name"], cmd, step.get("working-directory", ".")))
    if not any(step.get("run") and not step.get("continue-on-error") for step in jobs[check]["steps"]):
        raise ValueError(f"No required shell steps for {check}")
    return "\n".join(parts)


BOOT = """set -euo pipefail
export CI=true RUNNER_OS=Linux GITHUB_WORKSPACE="$PWD" RUNNER_TEMP=/tmp
export GITHUB_OUTPUT=/tmp/outputs GITHUB_STEP_SUMMARY=/tmp/summary
export EVENT_NAME=pull_request DEFAULT_BRANCH=master CARGO_BAZEL_TIMEOUT=3600
export BASE_SHA=$1 HEAD_SHA=$2 TRACEDECAY_FABRIC_REVISION=$3
test "$(uname -m)" = "$4"
mv history .git
git --git-dir=.git config core.bare false
git checkout --quiet --detach "$3"
test "$(git rev-parse HEAD^1)" = "$1"
test "$(git rev-parse HEAD^2)" = "$2"
echo "Testing $(git rev-parse HEAD) on $(uname -m)"
df -h .
"""


def workflow(history, pr, selected, use_span=False, pooled=False):
    def read(path):
        blob = subprocess.check_output(["git", "show", f"{pr['commit']}:{path}"], cwd=history)
        return yaml.safe_load(blob)

    jobs = read(".github/workflows/ci.yml")["jobs"]
    if "grammar-profiles" not in jobs and "grammar-profiles" in pr["checks"]:
        pr["checks"].remove("grammar-profiles")
    packaged = subprocess.run(["git", "cat-file", "-e", f"{pr['commit']}:.github/actions/build-cli/action.yml"],
                              cwd=history, capture_output=True).returncode == 0
    if "shipped-cli" in pr["checks"] and not packaged:
        # Newer trees package the release through build-standalone, which this runner cannot reproduce yet.
        pr["checks"].remove("shipped-cli")
        pr["unsupported"] = ["shipped-cli"]
    pr["checks"] = [name for name in pr["checks"] if name in selected]
    scripts = {}
    for check in pr["checks"]:
        minutes = jobs[check]["timeout-minutes"]
        if type(minutes) is not int or minutes < 1:
            raise ValueError(f"Invalid timeout for {check}")
        if pooled and not pr.get("fork"):
            scripts[check] = (minutes, pool.setup(check) + recipe(check, jobs, read, True))
            continue
        shared = use_span and not pr.get("fork") and check in span.SHORT
        if check in ("linux-test", "grammar-profiles", "shipped-cli"):
            config = span.GUEST_SCRIPTS["work-disk"] + """echo "common --repository_cache=/opt/bazel-repo-cache" > "$HOME/.bazelrc"
"""
            if check == "linux-test":
                config += "sqlite3 --version\n" + LINUX_TEST_SETUP
            else:
                config += 'echo \'startup --output_user_root=/tmp/bazel\' >> "$HOME/.bazelrc"\n'
        elif shared:
            config = ('export RUNNER_TEMP="$TMPDIR" GITHUB_OUTPUT="$TMPDIR/outputs" GITHUB_STEP_SUMMARY="$TMPDIR/summary"\n'
                      'echo "startup --output_user_root=$HOME/bazel" > "$HOME/.bazelrc"\n'
                      'echo "common --repository_cache=$HOME/bazel-repo-cache" >> "$HOME/.bazelrc"\n')
        else:
            config = """echo 'common --repository_cache=/opt/bazel-repo-cache' > "$HOME/.bazelrc"\n"""
        scripts[check] = (minutes, BOOT + config + recipe(check, jobs, read, shared))
    return scripts


def minimum_size(args, check):
    if check == span.LIGHT:
        return 1, 1024
    if args.autosize and check in span.SHORT:
        return 4, 16384
    return args.cpus, args.memory_mib


def guest_size(args, check, machine):
    """Return the (cpus, memory_mib) request for one guest, or None when the machine cannot take it."""
    least = minimum_size(args, check)
    cpus, memory = span.room(machine)
    if least[0] > cpus or least[1] > memory:
        return None
    if not args.autosize:
        return least
    cpus, memory = span.offer(machine)
    return cpus, max(least[1], memory)


def host_key(machine):
    return machine.get("host") or machine["id"]


def provider_blocker(machine, roots, active, unavailable):
    host = host_key(machine)
    if host in unavailable:
        return "no confirmed guest exit"
    if host in active:
        return "queue guest active"
    if machine["state"] != "ready":
        return machine["state"]
    if machine.get("nativeAdmissionRefusal"):
        return "work disk refused"
    if "native-vm" not in machine["backends"]:
        return "no native VM"
    if machine["architecture"] not in roots:
        return f"missing {machine['architecture']} root"
    if not machine["freeSlots"]:
        return "no free slots"
    return None


def provider_offers(machines, roots, active, unavailable):
    offers = {}
    blockers = {}
    for machine in machines:
        reason = provider_blocker(machine, roots, active, unavailable)
        if reason:
            blockers[machine["name"]] = reason
        else:
            offers.setdefault(host_key(machine), []).append(machine)
    return offers, blockers


def check_blockers(args, task, machine, prs, recipes):
    n, check = task
    reasons = []
    if check == "shipped-cli" and machine["architecture"] != "amd64":
        reasons.append("needs AMD64")
    if not prs[n]["fork"] and not machine.get("directNetworking"):
        reasons.append("direct networking unavailable")
    if recipes[n][check][0] * 60 > machine["maxSeconds"]:
        reasons.append(f"job limit {machine['maxSeconds'] / 60:g}m")
    cpus, memory = span.room(machine)
    min_cpus, min_memory = minimum_size(args, check)
    if cpus < min_cpus:
        reasons.append("insufficient CPUs")
    if memory < min_memory:
        reasons.append("insufficient RAM")
    return reasons


def fleet_capacity(waiting, offers, blockers, args, prs, recipes, message):
    blockers = dict(blockers)
    eligible = []
    for aliases in offers.values():
        fits = []
        for machine in aliases:
            reasons = set()
            for task in waiting:
                task_reasons = check_blockers(args, task, machine, prs, recipes)
                if not task_reasons:
                    fits.append(machine)
                    break
                reasons.update(task_reasons)
            else:
                blockers[machine["name"]] = ", ".join(sorted(reasons))
        if fits:
            eligible.append(max(fits, key=lambda m: (m["freeCores"], m["freeMemoryMiB"])))
    eligible.sort(key=lambda m: m["name"])
    details = () if eligible else tuple(sorted(blockers.items()))
    notice = message if not eligible and not details else None
    state = len(waiting), tuple(m["id"] for m in eligible), details, notice
    checks = "check" if len(waiting) == 1 else "checks"
    line = f"Fleet capacity with {len(waiting)} {checks} waiting."
    if eligible:
        cpus = sum(m["freeCores"] for m in eligible)
        memory = sum(m["freeMemoryMiB"] for m in eligible)
        names = ", ".join(m["name"] for m in eligible)
        line += f" {cpus} CPUs and {memory / 1024:.1f} GiB free on {names}"
    else:
        why = ", ".join(f"{name} ({reason})" for name, reason in details)
        line += f" No eligible host. {why or message or 'No providers advertised.'}"
    return state, line


def outcome(records, report, provider, code):
    events = [json.loads(line) for line in records.splitlines()]
    result = {"state": "unknown"}
    if events and events[0].get("type") == "registered":
        result["job"] = events[0]["id"]
    if (len(events) != 2 or events[1].get("type") != "settled"
            or events[1]["id"] != result.get("job")):
        return result
    end = events[1]
    if end["state"] not in ("succeeded", "failed"):
        return {**result, "state": end["state"]}
    prefix = "fabric: receipt "
    receipts = [json.loads(line[len(prefix):]) for line in report.splitlines() if line.startswith(prefix)]
    if (len(receipts) != 1 or receipts[0]["provider"]["id"] != provider["id"]
            or receipts[0]["backend"]["kind"] != "native-vm"
            or end.get("exitCode") != code or (end["state"] == "succeeded") != (code == 0)):
        return result
    receipt = receipts[0]
    return dict(result, state=end["state"], exit=code, provider_job=receipt["job"],
                root=receipt["root"], timing=receipt["timings"])


def execute(stage, folder, pr, script, provider, root, minutes, cpus, memory):
    arch = provider["architecture"]
    machine = {"amd64": "x86_64", "arm64": "aarch64"}[arch]
    folder.mkdir()
    (folder / "check.sh").write_text(script)
    if not pr["fork"]:
        script = span.provider_setup(provider["id"]) + script
    start = time.monotonic()
    project = ["--project", str(stage), "--no-profile"]
    input_path = Path(os.devnull)
    if arch == "amd64":
        project = ["--no-project", "--stdin"]
        input_path = stage.parent / "history.tar"
        script = "set -e\ncd /workspace\ntar --no-same-owner -xf -\n" + script
    with input_path.open("rb") as source, (folder / "records").open("w+") as record, (folder / "report").open("w+") as report, \
            (folder / "log").open("w") as log:
        command = ["fabric", "run", *project, "--on", provider["id"],
                   "--network", "isolated" if pr["fork"] else "direct", "--root", str(root),
                   "--platform", "linux/" + arch, "--cpus", str(cpus),
                   "--memory-mib", str(memory), "--timeout", f"{minutes}m",
                   "--record-fd", str(record.fileno()), "--report-fd", str(report.fileno()),
                   "--", "bash", "-c", script, "ci", pr["base_sha"], pr["head"], pr["commit"], machine]
        proc = subprocess.run(command, stdin=source, stdout=log, stderr=subprocess.STDOUT,
                              pass_fds=(record.fileno(), report.fileno()))
        record.seek(0)
        report.seek(0)
        result = outcome(record.read(), report.read(), provider, proc.returncode)
    result.update(provider=provider["name"], arch=arch, request=dict(cpus=cpus, memory_mib=memory),
                  seconds=round(time.monotonic() - start, 1))
    temporary = folder / "result.tmp"
    temporary.write_text(json.dumps(result, indent=2) + "\n")
    temporary.replace(folder / "result.json")
    return result


def confirmed_retry(result):
    if result.get("pool"):
        # A pool check reports its own exit, and running it again changes nothing outside its guest.
        return result["state"] in ("failed", "unknown")
    missing_report = result.get("span") and result["state"] == "unknown"
    if not result.get("job") or (not missing_report and result["state"] not in ("failed", "queued", "refused")):
        return False
    recorded = json.loads(output("fabric", "inspect", result["job"], "--json"))
    if recorded["id"] != result["job"] or not recorded.get("finished"):
        return False
    if missing_report:
        receipt = recorded.get("receipt") or {}
        return (recorded["state"] == "failed" and recorded.get("mode") == "span"
                and receipt.get("kind") == "span" and (recorded.get("exitCode") or 0) > 0
                and receipt.get("exit", {}).get("status") == recorded["exitCode"]
                and any(m["provider"]["name"] == result["provider"] for m in receipt.get("members", [])))
    if result.get("span"):
        return (result["state"] == "failed" and result.get("exit", 0) > 0
                and recorded["state"] == "succeeded" and recorded.get("exitCode") == 0)
    if result["state"] == "failed":
        receipt = recorded.get("receipt") or {}
        return (recorded["state"] == "failed" and recorded.get("mode") == "fleet"
                and result.get("exit", 0) > 0 and recorded.get("exitCode") == result["exit"]
                and bool(result.get("provider_job")) and receipt.get("job") == result["provider_job"]
                and receipt.get("provider", {}).get("name") == result["provider"]
                and receipt.get("backend", {}).get("kind") == "native-vm")
    return recorded["state"] == result["state"]


def retain_checks(directory, prs, previous_runs, retry):
    seen = set()
    for previous in previous_runs:
        plan = json.loads((previous / "plan.json").read_text())
        before = plan["prs"]
        for n, pr in prs.items():
            if before.get(str(n), {}).get("commit") != pr.get("commit"):
                continue
            for check in pr.get("checks", []):
                key = f"{n}-{check}"
                prior = previous / key
                if key in seen or not prior.is_dir():
                    continue
                result = prior / "result.json"
                recorded = json.loads(result.read_text()) if result.is_file() else {}
                # A pool guest ends with its controller, so a pool check without a verdict has to run again.
                if (plan.get("pool") and not recorded) or (recorded.get("pool") and recorded["state"] == "unknown"):
                    continue
                seen.add(key)
                if key in retry and result.is_file() and confirmed_retry(recorded):
                    print(f"retrying {key}", flush=True)
                    continue
                (directory / key).symlink_to(prior.resolve(), target_is_directory=True)
                print(f"retaining {key}", flush=True)


def schedule(stage, directory, prs, recipes, roots, args):
    pending = []
    results = {}
    for n, pr in prs.items():
        for check in pr.get("checks", []):
            key = f"{n}-{check}"
            if not (directory / key).exists():
                pending.append((n, check))
    pending.sort(key=lambda item: (item[1] != "shipped-cli", not prs[item[0]]["draft"]))
    running = {}
    unavailable = set()
    grouped = []
    idle_since = None
    last_capacity = None
    if args and args.span:
        grouped = [(n, c) for n, c in pending if not prs[n]["fork"] and c in span.SHORT]
        pending = [task for task in pending if task not in grouped]
    with ThreadPoolExecutor() as executor:
        while pending or grouped or running:
            if pending or grouped:
                status = json.loads(output("fabric", "status", "--json"))
                machines = status["machines"]
                if args.provider:
                    machines = [m for m in machines if m["name"] in args.provider or m["id"] in args.provider]
                    unknown = set(args.provider) - {v for m in machines for v in (m["name"], m["id"])}
                    if unknown:
                        raise ValueError(f"Unknown Fabric providers: {sorted(unknown)}")
                active = {host for _, hosts in running.values() for host in hosts}
                offers, blockers = provider_offers(machines, roots, active, unavailable)
                capacity, line = fleet_capacity(pending + grouped, offers, blockers, args, prs, recipes,
                                                status.get("message"))
                if capacity != last_capacity:
                    print(line, flush=True)
                    last_capacity = capacity
                while grouped:
                    idle = [m for host, aliases in offers.items() if host not in active for m in aliases]
                    minimum = (4, 16384) if args.autosize else (args.cpus, args.memory_mib)
                    tasks = span.batch(grouped, idle, recipes, *minimum)
                    if not tasks:
                        break
                    for task in tasks:
                        grouped.remove(task)
                    size = None if args.autosize else (args.cpus, args.memory_mib)
                    future = executor.submit(span.execute, stage, directory, tasks, prs, recipes,
                                             roots["arm64"], size)
                    hosts = {host_key(m) for m in tasks.values()}
                    running[future] = (None, hosts)
                    active.update(hosts)
                for host, aliases in offers.items():
                    if host in active:
                        continue
                    left = None
                    for n, check in pending + grouped:
                        task = n, check
                        if left is None:
                            m = max((m for m in aliases if not check_blockers(args, task, m, prs, recipes)),
                                    key=lambda m: (span.room(m), m["maxSeconds"]), default=None)
                            if m is None:
                                continue
                            left = dict(m)
                        elif not left["freeSlots"]:
                            break
                        elif check_blockers(args, task, left, prs, recipes):
                            continue
                        minutes, script = recipes[n][check]
                        if (n, check) in grouped:
                            grouped.remove((n, check))
                            minutes, script = workflow(stage / "history", dict(prs[n]), [check])[check]
                            recipes[n][check] = minutes, script
                        else:
                            pending.remove((n, check))
                        key = f"{n}-{check}"
                        cpus, memory = guest_size(args, check, left)
                        print(f"start {key} on {m['name']} ({m['architecture']}, {cpus} CPUs, {memory} MiB)", flush=True)
                        future = executor.submit(execute, stage, directory / key, prs[n], script,
                                                 m, roots[m["architecture"]], minutes, cpus, memory)
                        running[future] = (key, {host})
                        left["freeSlots"] -= 1
                        left["freeCores"] -= cpus
                        left["freeMemoryMiB"] -= memory
                        left["freeGuestBudgetMiB"] -= memory
            if not running:
                if not args or not (pending or grouped) or not args.wait_minutes:
                    break
                if idle_since is None:
                    idle_since = time.monotonic()
                remaining = args.wait_minutes * 60 - (time.monotonic() - idle_since)
                if remaining <= 0:
                    break
                time.sleep(min(30, remaining))
                continue
            idle_since = None
            done, _ = wait(running, timeout=60 if pending or grouped else None, return_when=FIRST_COMPLETED)
            for future in done:
                key, hosts = running.pop(future)
                if key is None:
                    try:
                        batch = future.result()
                    except (OSError, ValueError, KeyError, tarfile.TarError) as error:
                        unavailable.update(hosts)
                        print(f"Missing Span results: {error}", file=sys.stderr, flush=True)
                        continue
                    if not batch or any(result["state"] not in ("succeeded", "failed") for result in batch.values()):
                        unavailable.update(hosts)
                    results.update(batch)
                    for name, result in batch.items():
                        print(f"{result['state']} {name} {result.get('job')}", flush=True)
                    continue
                try:
                    result = future.result()
                except (OSError, ValueError, KeyError) as error:
                    result = dict(state="unknown", error=str(error))
                if result["state"] not in ("succeeded", "failed"):
                    unavailable.update(hosts)
                results[key] = result
                print(f"{result['state']} {key} {result.get('job', '')} {result.get('seconds', '-')}s",
                      flush=True)
    for n, check in pending + grouped:
        results[f"{n}-{check}"] = {"state": "unavailable"}
    return collect_settled(stage, directory, prs, recipes, results, args)


def run_pool(stage, directory, prs, recipes, roots, args):
    """Queue same-repository checks on persistent guests. Forks keep their own isolated guests."""
    def machines():
        found = json.loads(output("fabric", "status", "--json"))["machines"]
        if args.provider:
            unknown = set(args.provider) - {v for m in found for v in (m["name"], m["id"])}
            if unknown:
                raise ValueError(f"Unknown Fabric providers: {sorted(unknown)}")
            found = [m for m in found if m["name"] in args.provider or m["id"] in args.provider]
        return found

    forks = {n: pr for n, pr in prs.items() if pr["fork"]}
    results = schedule(stage, directory, forks, recipes, roots, args) if any(p.get("checks") for p in forks.values()) else {}
    results.update(pool.run(stage, directory, prs, recipes, roots, args, machines))
    return collect_settled(stage, directory, prs, recipes, results, args)


def collect_settled(stage, directory, prs, recipes, results, args):
    for n, pr in prs.items():
        for check in pr.get("checks", []):
            key = f"{n}-{check}"
            if key in results:
                continue
            folder = directory / key
            path = folder / "result.json"
            result = json.loads(path.read_text()) if path.is_file() else {"state": "unknown"}
            if result["state"] == "succeeded":
                shared, pooled = bool(result.get("span")), bool(result.get("pool"))
                expected = recipes[n][check][1]
                if (shared, pooled) != (args.span, getattr(args, "pool", False) and not pr["fork"]):
                    expected = workflow(stage / "history", dict(pr), [check], shared, pooled)[check][1]
                if not (folder / "check.sh").is_file() or (folder / "check.sh").read_text() != expected:
                    result["state"] = "stale"
            results[key] = result
    return results


def summarize(prs, results, live, tips):
    for n, pr in prs.items():
        checks = {c: results[f"{n}-{c}"] for c in pr.get("checks", [])}
        pr["results"] = checks
        current = (live or {}).get(n, {})
        if not checks and not pr.get("problem"):
            pr["state"] = "skipped"
        elif live is None:
            pr["state"] = "incomplete"
        elif (current.get("head") != pr["head"] or current.get("base") != pr["base"]
                or current.get("draft") != pr.get("draft")
                or tips.get("refs/heads/" + pr["base"]) != pr.get("base_sha")
                or tips.get(f"refs/pull/{n}/head") != pr["head"]):
            pr["state"] = "stale"
        elif pr.get("problem"):
            pr["state"] = "blocked"
        elif any(r["state"] == "failed" for r in checks.values()):
            pr["state"] = "failed"
        elif all(r["state"] == "succeeded" for r in checks.values()):
            pr["state"] = "succeeded"
        else:
            pr["state"] = "incomplete"
        print(f"#{n} {pr['state']} " + " ".join(f"{c}={r['state']}" for c, r in checks.items()))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--prepare", metavar="TRUSTED_REV", help="build both Linux archives and exit")
    parser.add_argument("--dry-run", action="store_true", help="resolve merges and checks without starting guests")
    parser.add_argument("--pr", action="append", type=int, help="limit to an open PR, repeatable")
    parser.add_argument("--check", choices=CHECKS, action="append", help="run only this applicable job, repeatable")
    parser.add_argument("--roots", type=Path, default=HOME, help="directory of arm64.tar and/or amd64.tar")
    parser.add_argument("--provider", action="append", help="limit scheduling to this Fabric name or ID, repeatable")
    parser.add_argument("--span", action="store_true",
                        help="share ARM64 guests for short jobs and give each guest its machine's full offer")
    parser.add_argument("--cpus", type=int, help="fixed CPUs per guest (4; --span autosizes from at least 8)")
    parser.add_argument("--memory-mib", type=int,
                        help="fixed RAM per guest (16384; with --span, 4096 per CPU when only --cpus is set)")
    parser.add_argument("--pool", action="store_true",
                        help="boot one guest per machine with its full offer and queue every check on them")
    parser.add_argument("--solo", action="store_true",
                        help="with --pool, give every machine its own guest instead of sharing a Span")
    parser.add_argument("--wait-minutes", type=int, default=15, help="wait for free providers when the queue is idle")
    parser.add_argument("--resume", type=Path, action="append", help="keep started checks for unchanged merges, repeatable")
    parser.add_argument("--retry", action="append", default=[], metavar="PR-CHECK",
                        help="replace a confirmed failure or admission refusal on resume")
    args = parser.parse_args()
    if args.pool and args.span:
        parser.error("--pool already shares guests. Use it without --span")
    if args.solo and not args.pool:
        parser.error("--solo needs --pool")
    args.pool_span = not args.solo
    args.autosize = (args.span or args.pool) and args.cpus is None and args.memory_mib is None
    if args.cpus is None:
        args.cpus = 8 if args.span else 4
    if args.memory_mib is None:
        args.memory_mib = args.cpus * span.MIB_PER_CPU if args.span else 16384
    if args.retry and not args.resume:
        parser.error("--retry needs --resume")
    if min(args.cpus, args.memory_mib) <= 0 or args.wait_minutes < 0:
        parser.error("resources must be positive")
    if args.prepare:
        if args.dry_run or args.pr or args.check or args.resume:
            parser.error("use --prepare separately from a sweep")
        prepare(args.roots, args.prepare)
        return 0
    live = open_prs()
    if args.pr and set(args.pr) - live.keys():
        parser.error(f"Not open: {sorted(set(args.pr) - live.keys())}")
    prs = {n: pr for n, pr in live.items() if not args.pr or n in args.pr}
    if not prs:
        print("No open PRs")
        return 0
    print(f"Resolving {len(prs)} PRs, drafts: {sum(p['draft'] for p in prs.values())}", flush=True)
    recipes = {}
    with tempfile.TemporaryDirectory(prefix="fabric-ci-") as staging:
        stage = Path(staging) / "input"
        history = snapshot(stage, prs)
        for n, pr in prs.items():
            pr.update(integrate(history, n, pr))
            if "checks" in pr:
                try:
                    recipes[n] = workflow(history, pr, args.check or CHECKS, args.span, args.pool)
                except (KeyError, TypeError, ValueError, yaml.YAMLError, subprocess.CalledProcessError) as error:
                    pr.pop("checks")
                    pr["problem"] = f"Cannot plan Linux workflow: {error}"
            print(f"#{n}{' draft' if pr['draft'] else ''} {pr['branch']} -> {pr['base']} "
                  f"{pr.get('commit', '')[:12]} {pr.get('problem') or ' '.join(pr['checks'])}"
                  + (f" (GitHub only: {' '.join(pr['unsupported'])})" if pr.get("unsupported") else ""), flush=True)
        if args.dry_run:
            return int(any("problem" in pr for pr in prs.values()))
        if not any(p.get("checks") for p in prs.values()):
            parser.error("no runnable checks")
        roots = {a: (args.roots / f"{a}.tar").resolve() for a in ("arm64", "amd64")
                 if (args.roots / f"{a}.tar").is_file()}
        if not roots:
            parser.error(f"No images in {args.roots}. Run scripts/fabric_pr_ci.py --prepare TRUSTED_REV")
        if args.span and "arm64" not in roots:
            parser.error("--span needs an ARM64 guest root")
        plan = json.dumps(dict(prs=prs, span=args.span, pool=args.pool, autosize=args.autosize,
                               cpus=args.cpus, memory_mib=args.memory_mib),
                          sort_keys=True, indent=2)
        HOME.mkdir(parents=True, exist_ok=True)
        directory = Path(tempfile.mkdtemp(prefix=time.strftime("%Y%m%d-%H%M%S-"), dir=HOME))
        (directory / "plan.json").write_text(plan)
        retain_checks(directory, prs, args.resume or [], args.retry)
        print(f"Results: {directory}", flush=True)
        if "amd64" in roots or args.span or args.pool:
            with tarfile.open(stage.parent / "history.tar", "w") as archive:
                archive.add(history, arcname="history")
        if args.pool:
            results = run_pool(stage, directory, prs, recipes, roots, args)
        else:
            results = schedule(stage, directory, prs, recipes, roots, args)
    refs = {f"refs/pull/{n}/head" for n in prs} | {"refs/heads/" + p["base"] for p in prs.values()}
    try:
        live = open_prs()
        tips = {ref: sha for sha, ref in (line.split() for line in output("git", "ls-remote", "origin", *refs).splitlines())}
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        print(f"Could not verify current PRs: {error}", file=sys.stderr)
        live, tips = None, {}
    summarize(prs, results, live, tips)
    (directory / "summary.json").write_text(json.dumps(prs, indent=2) + "\n")
    return int(any(p["state"] not in ("succeeded", "skipped") for p in prs.values()))


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as exc:
        sys.exit(str(exc))
