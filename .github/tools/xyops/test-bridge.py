#!/usr/bin/env python3
"""Test what the xyOps bridge starts and stops, with fake GitHub and xyOps answers."""

import contextlib
import getpass
import importlib.machinery
import importlib.util
import itertools
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest.mock import patch
from pathlib import Path

spec = importlib.util.spec_from_file_location("bridge", Path(__file__).with_name("bridge.py"))
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)
spec = importlib.util.spec_from_file_location("ci_admit", Path(__file__).with_name("ci-admit.py"))
ci_admit = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ci_admit)


loader = importlib.machinery.SourceFileLoader("fleet_worker", str(Path(__file__).with_name("fleet-worker.py")))
worker = importlib.util.module_from_spec(importlib.util.spec_from_loader("fleet_worker", loader))
loader.exec_module(worker)

TRACEDECAY = "ScriptedAlchemy/tracedecay"
T3CODE = "ScriptedAlchemy/t3code"
LINUX_STATUS = "xyOps / T3 Linux tests"
MAC_STATUS = "xyOps / Mac tests"
T3_MOBILE = bridge.REPOSITORIES[T3CODE]["events"]["t3mobile"]
T3_IOS = bridge.REPOSITORIES[T3CODE]["events"]["t3ios"]


def pull(number, sha, user=bridge.OWNER_ID, repository=TRACEDECAY, base="master"):
    return {"number": number, "user": {"id": user}, "base": {"ref": base, "sha": "base-sha"},
            "head": {"sha": sha, "repo": repository and {"full_name": repository}}}


AT_ONCE = bridge.AT_ONCE
REPOSITORIES = bridge.REPOSITORIES


class Services:
    """GitHub and xyOps with just enough state to run whole turns."""

    def __init__(self):
        self.pulls, self.masters, self.jobs, self.statuses, self.fail = [], ["m1"], {}, [], False
        self.unavailable_repos = set()
        self.unavailable_events = set()
        self.t3_pulls = []
        self.t3_main = ["older", "t3-main"]
        self.reported = []
        self.files = {}
        self.dispatched = []
        self.combined = {}
        self.labels = []
        self.runs = []
        self.run_queries = 0
        self.cancelled_runs = []
        self.checks = []
        self.history = []
        self.releases = {}
        self.merged = {}

    @property
    def master(self):
        return self.masters[-1]

    @master.setter
    def master(self, sha):
        self.masters.append(sha)

    def github(self, repository, path, **fields):
        if repository in self.unavailable_repos:
            raise RuntimeError("Repository is down")
        if path.startswith("actions/workflows/fork-ci.yml/runs?"):
            self.run_queries += 1
            return {"workflow_runs": self.runs}
        if path.endswith("/force-cancel"):
            self.cancelled_runs.append((path, fields))
            return {}
        if match := re.fullmatch(r"actions/workflows/(.+)/runs\?per_page=10", path):
            return {"workflow_runs": self.releases.get(match[1], [])}
        if path.startswith("actions/runs/"):
            return {"jobs": self.checks}
        if path.startswith("issues/"):
            self.labels.append((path, fields))
            return []
        if re.fullmatch(r"pulls/[0-9]+", path):
            return self.t3_pulls[0]
        if path == "dispatches":
            self.dispatched.append((repository, fields))
            return None
        if path.startswith("statuses/"):
            if self.fail:
                raise RuntimeError("GitHub is down")
            self.statuses.append((path[9:], fields["state"]))
            self.reported.append((repository, path[9:], fields["context"], fields["state"]))
            return {"created_at": "2026-12-01T00:00:00Z"}
        if "/status?" in path:
            return {"statuses": self.combined.get(path.split("/")[1], [])}
        if "/files?" in path:
            return self.files.get(int(path.split("/")[1]), [])
        if path.startswith("commits?"):
            commits = []
            branch = self.t3_main if repository == T3CODE else self.masters
            for before, sha in zip([None, *branch], branch):
                merged = self.merged.get(sha)
                commits += [{"sha": merged, "parents": []}] if merged else []
                commits.append({"sha": sha, "parents": [{"sha": parent} for parent in (before, merged) if parent]})
            return commits[::-1]
        if repository == T3CODE:
            return self.t3_pulls if path.startswith("pulls") else {"sha": self.t3_main[-1]}
        return self.pulls if path.startswith("pulls") else {"sha": self.master}

    def xyops(self, call, body=None):
        if call.startswith("run_event"):
            if body["id"] in self.unavailable_events:
                raise RuntimeError("Event unavailable")
            key = f"j{len(self.jobs) + 1}"
            self.jobs[key] = {"final": False, "params": body["params"], "event": body["id"],
                              "input": body.get("input")}
            return {"id": key}
        if call.startswith("get_active_jobs"):
            return {"rows": [{"id": key, **job} for key, job in self.jobs.items() if not job["final"]]}
        if call.startswith("search_jobs"):
            if self.history is None:
                raise RuntimeError("Search unavailable")
            return {"rows": [{"elapsed": seconds} for seconds in self.history]}
        if call.startswith("abort_job"):
            self.jobs[body["id"]].update(final=True, code="abort")
            return {}
        if call.split("=")[1] not in self.jobs:
            raise bridge.Missing(call)
        return {"job": self.jobs[call.split("=")[1]]}


class BridgeTests(unittest.TestCase):
    def setUp(self):
        self.services = Services()
        bridge.pull_paths.cache_clear()
        bridge.durations.clear()
        self.addCleanup(setattr, bridge, "releasing", set())
        self.touched = []
        ssh = patch.object(bridge.subprocess, "run", lambda command, **_: self.touched.append(command[-1]))
        ssh.start()
        self.addCleanup(ssh.stop)
        # Only the tests of these limits use them.
        for name, replacement in (("github", self.services.github), ("xyops", self.services.xyops), ("AT_ONCE", ()),
                                  ("print", lambda *_, **__: None)):
            override = patch.object(bridge, name, replacement, create=True)
            override.start()
            self.addCleanup(override.stop)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.state = Path(folder.name) / "state.json"
        config = bridge.REPOSITORIES[TRACEDECAY]
        existing_events = {name: event for name, event in config["events"].items() if name != "tdlinuxci"}
        catalog = patch.object(bridge, "REPOSITORIES", {TRACEDECAY: {**config, "events": existing_events}})
        catalog.start()
        self.addCleanup(catalog.stop)

    def add_events(self):
        override = patch.object(bridge, "REPOSITORIES", {
            TRACEDECAY: {
                "branch": "master",
                "events": {
                    "t3linux": {"status": LINUX_STATUS, "required": False},
                    "mac": {"status": MAC_STATUS, "required": True},
                },
            },
            T3CODE: {
                "branch": "main", "events": {"t3-ci": {"status": "T3 CI", "required": True}},
            },
        })
        override.start()
        self.addCleanup(override.stop)

    def turn(self):
        bridge.turn(self.state)

    def running(self):
        return [job["params"]["ref"] for job in self.services.jobs.values() if not job["final"]]

    def test_only_the_owners_own_branches_run(self):
        self.services.pulls = [
            pull(1, "own"), pull(2, "fork", repository="someone/tracedecay"), pull(3, "deleted", repository=None),
            pull(4, "other", user=7),
        ]
        self.turn()
        self.assertEqual(self.running(), ["m1", "own"])

    def test_path_filtered_events_only_start_eligible_pull_requests(self):
        self.services.pulls = [pull(1, "plugin"), pull(2, "irrelevant"), pull(3, "fork", repository="fork/tracedecay")]
        self.services.files = {
            1: [{"filename": "docs/note.md", "previous_filename": "plugin/old.json"}],
            2: [{"filename": "plugins/note.md"}],
            3: [{"filename": "plugin/new.json"}],
        }
        self.turn()
        filtered = [job for job in self.services.jobs.values() if job["event"] == "tdpluginvalidation"]
        self.assertEqual([job["params"] for job in filtered], [{"ref": "plugin", "merge": "master"}])

    def test_t3_linux_runs_only_the_owners_pull_requests(self):
        config = {"status": "T3 Code CI", "required": True, "pull_requests_only": True}
        with patch.object(bridge, "REPOSITORIES", {
            T3CODE: {"branch": "main", "events": {"t3forklinux": config}},
        }):
            self.services.t3_pulls = [
                pull(1, "own", repository=T3CODE, base="main"),
                pull(2, "fork", repository="someone/t3code", base="main"),
                pull(3, "other", user=7, repository=T3CODE, base="main"),
            ]
            self.turn()
            self.assertEqual(self.running(), ["own"])

    def t3_run(self, **result):
        config = {"status": "Linux", "required": True, "pull_requests_only": True}
        override = patch.object(bridge, "REPOSITORIES", {
            T3CODE: {"branch": "main", "events": {"t3forklinux": config}},
        })
        override.start()
        self.addCleanup(override.stop)
        pr = pull(3, "a", repository=T3CODE, base="main")
        pr["head"]["ref"] = "work"
        pr["labels"] = [{"name": "t3-linux-ready"}]
        self.services.t3_pulls = [pr]
        self.turn()
        self.services.jobs["j1"].update(final=True, **result)

    def test_t3_expired_unassigned_job_runs_once_on_github_and_requires_fork_check(self):
        self.t3_run(code="abort", description="Maximum queue wait time exceeded (1 minute).")
        self.turn()
        self.turn()
        self.assertEqual(len(self.services.jobs), 1)
        self.assertEqual(self.services.labels, [
            ("issues/3/labels/t3-linux-ready", {"method": "DELETE"}),
            ("issues/3/labels", {"labels[]": "t3-linux-ready"}),
        ])
        run = dict(id=123, head_sha="a", head_branch="work", head_repository={"full_name": T3CODE},
                   created_at="2026-12-01T00:00:01Z", status="completed", conclusion="success",
                   display_title="T3 Linux PR 3", pull_requests=[pull(3, "a", repository=T3CODE, base="main")])
        self.services.runs = [{**run, "head_sha": "old"}, {**run, "created_at": "2025-01-01T00:00:00Z"}]
        self.turn()
        self.assertFalse(json.loads(self.state.read_text())["j1"]["done"])
        self.services.runs = [run]
        self.services.checks = [{"name": "Fork Check", "conclusion": "success"},
                                {"name": "Checks and build", "conclusion": "success"}]
        self.turn()
        self.assertEqual(self.services.reported[-1], (T3CODE, "a", "Linux", "success"))
        self.assertTrue(json.loads(self.state.read_text())["j1"]["passed"])

    def test_t3_queue_full_does_not_treat_skipped_gate_as_pass(self):
        self.t3_run(code="abort", description="Job queue is maxed out")
        self.turn()
        self.services.runs = [dict(id=123, head_sha="a", head_branch="work", head_repository={"full_name": T3CODE},
                                   created_at="2026-12-01T00:00:01Z", status="completed", conclusion="success",
                                   display_title="T3 Linux PR 3", pull_requests=[pull(3, "a", repository=T3CODE, base="main")])]
        self.services.checks = [{"name": "Fork Check", "conclusion": "skipped"}]
        self.turn()
        self.assertEqual(self.services.reported[-1], (T3CODE, "a", "Linux", "failure"))

    def test_t3_overflow_adopts_existing_hosted_suite_without_relabeling(self):
        self.t3_run(code="abort", description="Maximum queue wait time exceeded (90 seconds).")
        run = dict(id=123, head_sha="a", head_branch="work", head_repository={"full_name": T3CODE},
                   created_at="2026-11-01T00:00:00Z", status="queued", conclusion=None,
                   display_title="Original title", pull_requests=[pull(3, "a", repository=T3CODE, base="main")])
        self.services.runs = [run]
        self.services.checks = [{"name": "Checks and build", "conclusion": "success"}]
        self.turn()
        self.assertEqual(self.services.labels, [])
        self.assertFalse(json.loads(self.state.read_text())["j1"]["done"])
        run.update(status="completed", conclusion="success")
        self.services.checks.append({"name": "Fork Check", "conclusion": "success"})
        self.turn()
        self.assertTrue(json.loads(self.state.read_text())["j1"]["passed"])

    def test_t3_ignored_label_never_dispatches_the_full_suite(self):
        self.t3_run(code="abort", description="Maximum queue wait time exceeded (90 seconds).")
        self.turn()
        run = dict(id=123, head_sha="a", head_branch="work", head_repository={"full_name": T3CODE},
                   created_at="2026-12-01T00:00:00Z", status="completed", conclusion="skipped",
                   display_title="Original title", pull_requests=[pull(3, "a", repository=T3CODE, base="main")])
        self.services.runs = [run]
        self.turn()
        self.turn()
        self.assertEqual(self.services.labels[-1], ("issues/3/labels", {"labels[]": "t3-linux-ready"}))
        self.assertEqual(len(self.services.labels), 2)
        self.assertFalse(json.loads(self.state.read_text())["j1"]["done"])

    def test_t3_manual_suite_preempts_private_launch_through_completion(self):
        config = {"status": "Linux", "required": True, "pull_requests_only": True}
        pr = pull(3, "a", repository=T3CODE, base="main")
        pr["head"]["ref"] = "work"
        self.services.t3_pulls = [pr, pull(4, "b", repository=T3CODE, base="main")]
        run = dict(id=101, head_sha="a", head_branch="work", head_repository={"full_name": T3CODE},
                   status="queued", conclusion=None, display_title="Manual", pull_requests=[pr])
        self.services.runs = [run]
        with patch.object(bridge, "REPOSITORIES", {T3CODE: {"branch": "main", "events": {"t3forklinux": config}}}):
            self.turn()
            self.assertEqual(self.services.run_queries, 1)
            self.assertEqual(self.running(), ["b"])
            run.update(status="completed", conclusion="success")
            self.services.checks = [{"name": name, "conclusion": "success"} for name in ("Checks and build", "Fork Check")]
            self.turn()
            self.turn()
            self.assertEqual(self.running(), ["b"])
            self.assertEqual(self.services.labels, [])
            self.assertTrue(json.loads(self.state.read_text())["github-101"]["passed"])

    def test_pending_manual_suite_releases_only_the_old_final_gate(self):
        config = {"status": "Linux", "required": True, "pull_requests_only": True}
        pr = pull(3, "a", repository=T3CODE, base="main")
        pr["head"]["ref"] = "work"
        self.services.t3_pulls = [pr, pull(4, "shared", user=7, repository="other/repo", base="main")]
        run = dict(id=101, head_sha="a", head_branch="work", head_repository={"full_name": T3CODE},
                   status="pending", conclusion=None, display_title="Manual", pull_requests=[pr])
        old = dict(run, id=100, status="queued", head_sha="obsolete", pull_requests=[])
        self.services.runs = [run, old, dict(old, id=99, head_sha="shared"),
                              dict(old, id=98, head_branch="other"), dict(old, id=102),
                              dict(old, id=97, head_repository={"full_name": "other/repo"})]
        self.services.checks = [{"name": "Fork Check", "status": "queued"},
                                {"name": "Server tests", "status": "in_progress"}]
        with patch.object(bridge, "REPOSITORIES", {T3CODE: {"branch": "main", "events": {"t3forklinux": config}}}):
            self.turn()
            self.assertEqual(self.services.cancelled_runs, [])
            self.services.checks[1]["status"] = "completed"
            self.turn()
            self.assertEqual(self.services.cancelled_runs, [("actions/runs/100/force-cancel", {"method": "POST"})])
            self.assertEqual(self.running(), [])

    def test_t3_pending_replacement_wins_over_cancelled_run_without_relabeling(self):
        self.t3_run(code="abort", description="Job queue is maxed out")
        run = dict(id=101, head_sha="a", head_branch="work", head_repository={"full_name": T3CODE},
                   created_at="2026-12-01T00:00:01Z", status="pending", conclusion=None,
                   display_title="Manual", pull_requests=[pull(3, "a", repository=T3CODE, base="main")])
        self.services.runs = [dict(run, id=100, status="completed", conclusion="cancelled"), run]
        self.services.checks = [{"name": "Changes", "conclusion": None}]
        self.turn()
        self.assertEqual(self.services.labels, [])
        self.assertEqual(json.loads(self.state.read_text())["j1"]["hosted_run"], 101)
        run.update(status="completed", conclusion="success")
        self.services.checks = [{"name": "Fork Check", "conclusion": "success"}]
        self.turn()
        self.assertEqual(self.services.reported[-1][-1], "failure")

    def test_t3_unassociated_or_other_base_runs_do_not_suppress_ci(self):
        self.t3_run(code=0, server="ubuntu")
        run = dict(id=101, head_sha="a", head_branch="work", head_repository={"full_name": T3CODE},
                   status="pending", conclusion=None, display_title="Manual", pull_requests=[])
        self.services.runs = [run, dict(run, pull_requests=[pull(3, "a", repository=T3CODE, base="other")])]
        self.turn()
        self.assertEqual(self.services.labels[-1][1], {"labels[]": "t3-linux-ready"})

    def test_t3_local_pass_only_requests_remaining_checks(self):
        self.t3_run(code=0, server="ubuntu")
        self.turn()
        self.turn()
        self.assertEqual(len(self.services.labels), 2)
        self.assertEqual(json.loads(self.state.read_text())["j1"]["route"], "local")

    def test_t3_closed_pr_releases_only_its_own_unfinished_fork_check(self):
        self.t3_run(code="abort", description="Job queue is maxed out")
        self.turn()
        run = dict(id=42, head_sha="a", head_branch="work", head_repository={"full_name": T3CODE},
                   created_at="2026-12-01T00:00:01Z", status="queued", conclusion=None,
                   display_title="T3 Linux PR 3", pull_requests=[self.services.t3_pulls[0]])
        self.services.runs = [run]
        self.turn()
        self.services.t3_pulls = []
        run["pull_requests"] = []
        self.services.runs += [dict(run, id=43, head_sha="b"), dict(run, id=44, status="completed"),
                               dict(run, id=45, head_repository={"full_name": "other/repo"}),
                               dict(run, id=46, head_branch="other")]
        self.turn()
        self.turn()
        self.assertEqual(self.services.cancelled_runs, [("actions/runs/42/force-cancel", {"method": "POST"})])

    def test_t3_shared_commit_keeps_its_hosted_run(self):
        self.t3_run(code=0, server="ubuntu")
        self.turn()
        self.services.runs = [dict(id=77, head_sha="a", head_branch="work", head_repository={"full_name": T3CODE},
                                   status="queued", display_title="T3 Linux PR 3", pull_requests=[])]
        self.services.t3_pulls = [pull(7, "a", user=7, repository="other/repo", base="main")]
        self.turn()
        self.assertEqual(self.services.cancelled_runs, [])

    def test_t3_failed_tests_never_overflow(self):
        self.t3_run(code=1, server="ubuntu")
        self.turn()
        self.assertEqual(self.services.labels, [])
        self.assertEqual(self.services.reported[-1], (T3CODE, "a", "Linux", "failure"))

    def test_t3_stale_queue_expiry_never_triggers_another_revision(self):
        self.t3_run(code="abort", description="Maximum queue wait time exceeded (1 minute).")
        self.services.t3_pulls[0]["head"]["sha"] = "new"
        self.turn()
        self.assertEqual(self.services.labels, [])
        self.assertEqual(self.running(), ["new"])

    def test_sdk_file_globs_match_only_the_configured_directory(self):
        patterns = (".github/tools/remote-canary/package*.json",)
        self.assertTrue(bridge.matches_paths((".github/tools/remote-canary/package-lock.json",), patterns))
        self.assertFalse(bridge.matches_paths((".github/tools/remote-canary/package/lock.json",), patterns))

    def test_sdk_conformance_waits_until_a_pull_request_is_ready(self):
        draft = pull(8, "sdk")
        draft["draft"] = True
        self.services.pulls = [draft]
        self.services.files = {8: [{"filename": "sdks/typescript/package.json"}]}
        self.turn()
        self.assertFalse(any(job["event"] == "tdsdkconformance" for job in self.services.jobs.values()))
        draft["draft"] = False
        self.turn()
        self.assertTrue(any(job["event"] == "tdsdkconformance" for job in self.services.jobs.values()))

    def test_a_push_stops_the_older_job_and_starts_one(self):
        self.services.pulls = [pull(1, "a")]
        self.turn()
        self.services.pulls = [pull(1, "b")]
        self.turn()
        self.turn()
        self.assertEqual(self.running(), ["m1", "b"])
        self.assertIn(("a", "error"), self.services.statuses)

    def test_moving_a_pull_request_to_another_base_tests_it_again(self):
        self.services.pulls = [pull(1, "same", base="parent")]
        self.turn()
        self.services.pulls = [pull(1, "same", base="master")]
        self.turn()
        runs = [(job["params"]["merge"], job.get("code"))
                for job in self.services.jobs.values() if job["event"] == "t3linux" and job["params"]["ref"] == "same"]
        self.assertEqual(runs, [("parent", "abort"), ("master", None)])

    def test_an_optional_job_waits_until_the_job_before_it_passes(self):
        events = {"first": {"status": "First", "required": True, "pull_requests_only": True},
                  "second": {"status": "Second", "required": False, "pull_requests_only": True, "after": "first"}}
        with patch.object(bridge, "REPOSITORIES", {TRACEDECAY: {"branch": "master", "events": events}}):
            self.services.pulls = [pull(1, "good"), pull(2, "bad")]
            self.turn()
            self.turn()
            self.assertEqual([job["event"] for job in self.services.jobs.values()], ["first", "first"])
            for job in self.services.jobs.values():
                job.update(final=True, code=0 if job["params"]["ref"] == "good" else 1)
            self.turn()
            self.turn()
        second = [job["params"]["ref"] for job in self.services.jobs.values() if job["event"] == "second"]
        self.assertEqual(second, ["good"])

    def test_merges_into_the_base_do_not_restart_a_pull_request(self):
        event = {"status": "Linux", "required": True}
        catalog = {TRACEDECAY: {"branch": "master", "events": {
            "plain": event, "tdlinuxci": {**event, "pull_metadata": True}}}}
        with patch.object(bridge, "REPOSITORIES", catalog):
            request = pull(1, "a")
            self.services.pulls = [request]
            for merge in range(5):
                request["base"]["sha"] = self.services.master = f"m{merge}"
                self.turn()
        jobs = [job for job in self.services.jobs.values() if job["params"]["ref"] == "a"]
        self.assertEqual([(job["event"], job["final"]) for job in jobs], [("plain", False), ("tdlinuxci", False)])

    def test_a_retry_request_runs_a_finished_job_once_more(self):
        self.services.pulls = [pull(1, "a"), pull(2, "b")]
        self.turn()
        for job in self.services.jobs.values():
            job.update(final=True, code=1)
        self.turn()
        failed, = [key for key, job in self.services.jobs.items() if job["params"]["ref"] == "a"]
        retry = self.state.parent / "retry"
        retry.mkdir()
        (retry / failed).touch()
        (retry / "unknown").touch()
        self.turn()
        self.turn()
        self.assertEqual(self.running(), ["a"])
        self.assertEqual(list(retry.iterdir()), [])

    def test_retargeting_a_pr_cannot_reuse_an_unscoped_result(self):
        self.services.pulls = [pull(1, "a", base="integration")]
        self.state.write_text(json.dumps({"old": {"event": "t3linux", "target": "#1", "sha": "a", "done": True}}))
        self.turn()
        self.assertEqual(json.loads(self.state.read_text())["old"]["base"], "master")
        self.assertIn("a", self.running())

    def test_closing_a_pull_request_stops_its_job(self):
        self.services.pulls = [pull(1, "a")]
        self.turn()
        self.services.pulls = []
        self.turn()
        self.assertEqual(self.running(), ["m1"])

    def test_a_non_interruptible_event_finishes_before_running_the_new_commit(self):
        event = {"status": MAC_STATUS, "required": False, "cancel_superseded": False}
        catalog = {T3CODE: {"branch": "main", "events": {"mac": event}}}
        with patch.object(bridge, "REPOSITORIES", catalog):
            self.services.t3_pulls = [pull(1, "a", repository=T3CODE, base="main")]
            self.turn()
            self.services.t3_pulls = [pull(1, "b", repository=T3CODE, base="main")]
            self.turn()
            self.assertEqual(self.running(), ["t3-main", "a"])
            self.services.jobs["j2"].update(final=True, code=0)
            self.turn()
            self.assertEqual(self.running(), ["t3-main", "b"])
            self.assertIn((T3CODE, "a", MAC_STATUS, "success"), self.services.reported)
            self.services.t3_pulls = []
            self.turn()
            self.assertEqual(self.running(), ["t3-main"])

    def test_mobile_native_runs_main_and_only_affected_owner_pull_requests(self):
        affected = pull(1, "swift", repository=T3CODE, base="main")
        affected["head"]["ref"] = "add-swift"
        self.services.t3_pulls = [
            affected,
            pull(2, "docs", repository=T3CODE, base="main"),
            pull(3, "fork", repository="fork/t3code", base="main"),
        ]
        self.services.files = {
            1: [{"filename": "apps/mobile/modules/t3-native-controls/ios/Module.swift"}],
            2: [{"filename": "apps/mobile/README.md"}],
            3: [{"filename": "apps/mobile/modules/t3-native-controls/ios/Module.swift"}],
        }
        config = {T3CODE: {"branch": "main", "events": {"t3mobile": T3_MOBILE}}}
        with patch.object(bridge, "REPOSITORIES", config):
            self.turn()
        self.assertEqual([job["params"] for job in self.services.jobs.values()], [
            {"ref": "t3-main", "merge": ""},
            {"ref": "swift", "merge": "main", "head_ref": "add-swift"},
        ])

    def test_the_mac_canary_runs_for_the_same_paths_as_its_workflow(self):
        workflow = Path(__file__).parents[2] / "workflows/td-remote-t3-bazel.yml"
        trigger = workflow.read_text().split("  workflow_dispatch:")[0]
        patterns = bridge.REPOSITORIES[TRACEDECAY]["events"]["tdmac"]["pr_paths"]
        self.assertEqual(re.findall(r'^      - "(.+)"$', trigger, re.M), list(patterns))
        for path in ("dashboard/scripts/bramblewick-index/a/b.mjs", "MODULE.bazel.lock", "pnpm-lock.yaml"):
            self.assertTrue(bridge.matches_paths((path,), patterns), path)
        for path in ("dashboard/scripts/bramblewick-index.mjs", "dashboard/scripts/other/a.mjs", "docs/Cargo.toml"):
            self.assertFalse(bridge.matches_paths((path,), patterns), path)

    def test_the_terrain_check_runs_for_the_same_paths_as_its_workflow(self):
        workflow = Path(__file__).parents[2] / "workflows/bramblewick-terrain.yml"
        trigger = workflow.read_text().split("  workflow_dispatch:")[0]
        patterns = bridge.REPOSITORIES[TRACEDECAY]["events"]["tdbramblewickterrain"]["pr_paths"]
        self.assertEqual(re.findall(r"^      - '(.+)'$", trigger, re.M), list(patterns))

    def test_ios_interactions_wait_for_the_gates_label(self):
        labelled, plain, unrelated = (pull(number, f"head-{number}", repository=T3CODE, base="main") for number in (1, 2, 3))
        labelled["labels"] = unrelated["labels"] = [{"name": "run-ci"}, {"name": "t3-ios-ready"}]
        plain["labels"] = [{"name": "run-ci"}]
        self.services.t3_pulls = [labelled, plain, unrelated]
        self.services.files = {1: [{"filename": "apps/mobile/src/App.tsx"}], 2: [{"filename": "apps/mobile/src/App.tsx"}],
                               3: [{"filename": "docs/README.md"}]}
        config = {T3CODE: {"branch": "main", "events": {"t3ios": T3_IOS}}}
        with patch.object(bridge, "REPOSITORIES", config):
            self.turn()
            self.assertEqual(self.running(), ["head-1"])
            plain["labels"] = [{"name": "t3-ios-ready"}]
            self.turn()
        self.assertEqual(self.running(), ["head-1", "head-2"])

    def test_mobile_native_tests_each_main_commit_while_an_older_one_waits(self):
        config = {T3CODE: {"branch": "main", "events": {"t3mobile": T3_MOBILE}}}
        with patch.object(bridge, "REPOSITORIES", config):
            self.turn()
            self.services.t3_main += ["next", "newest"]
            self.turn()
            self.turn()
        self.assertEqual(self.running(), ["t3-main", "next", "newest"])

    def test_mobile_native_skips_the_commits_that_a_merge_brought_in(self):
        config = {T3CODE: {"branch": "main", "events": {"t3mobile": T3_MOBILE}}}
        with patch.object(bridge, "REPOSITORIES", config):
            self.turn()
            self.services.t3_main += ["next", "merge"]
            self.services.merged = {"merge": "upstream"}
            self.turn()
        self.assertEqual(self.running(), ["t3-main", "next", "merge"])

    def test_mobile_native_paths_match_the_forks_rules(self):
        for path in ("apps/mobile/App.swift", "apps/mobile/modules/a/ios/A.swift", "apps/mobile/android/b.gradle.kts",
                     "apps/mobile/.swiftlint.yml", ".github/workflows/fork-ci.yml", ".github/actions/ci-changes/action.yml"):
            self.assertTrue(bridge.matches_paths((path,), T3_MOBILE["pr_paths"]), path)
        for path in ("apps/mobile/src/App.tsx", "apps/mobile/package.json", "apps/mobile-old/App.swift",
                     "apps/mobile/ios/Brewfile", ".github/workflows/release.yml"):
            self.assertFalse(bridge.matches_paths((path,), T3_MOBILE["pr_paths"]), path)

    def test_an_event_that_skips_commits_waits_for_the_job_on_master_and_runs_only_the_newest(self):
        self.use_relay()
        self.turn()
        for self.services.master in ("m2", "m3"):
            self.turn()
        self.assertEqual(self.running(), ["m1"])
        self.services.jobs["j1"].update(final=True, code=0)
        self.turn()
        self.assertEqual(self.running(), ["m3"])

    def test_a_result_is_reported_once_even_if_github_was_down(self):
        self.turn()
        self.services.jobs["j1"].update(final=True, code=1)
        self.services.fail = True
        self.turn()
        self.services.fail = False
        self.turn()
        self.turn()
        self.assertEqual([s for s in self.services.statuses if s[1] == "failure"], [("m1", "failure")])

    def test_a_pull_request_is_tested_merged_into_its_own_base(self):
        self.services.pulls = [pull(1, "a"), pull(2, "b", base="stack")]
        self.turn()
        self.assertEqual([job["params"]["merge"] for job in self.services.jobs.values()], ["", "master", "stack"])

    def test_reopening_at_the_same_commit_runs_it_again(self):
        self.services.pulls = [pull(1, "a")]
        self.turn()
        self.services.pulls = []
        self.turn()
        self.services.pulls = [pull(1, "a")]
        self.turn()
        self.assertEqual(self.running(), ["m1", "a"])

    def test_a_job_that_xyops_lost_does_not_block_the_others(self):
        self.turn()
        self.services.jobs["lost"] = self.services.jobs.pop("j1")
        self.services.pulls = [pull(1, "a")]
        self.turn()
        self.assertIn(("m1", "error"), self.services.statuses)
        self.assertIn("a", self.running())

    def test_closing_one_of_two_pull_requests_keeps_the_status_of_their_shared_commit(self):
        self.services.pulls = [pull(1, "a"), pull(2, "a")]
        self.turn()
        self.services.pulls = [pull(2, "a")]
        self.turn()
        self.assertNotIn(("a", "error"), self.services.statuses)

    def test_a_restart_does_not_start_the_same_commit_again(self):
        self.turn()
        self.assertEqual(len(json.loads(self.state.read_text())), 1)
        self.turn()
        self.assertEqual(len(self.services.jobs), 1)


    def test_unavailable_event_retries_without_blocking_or_relaunching_peers(self):
        self.add_events()
        self.services.pulls = [pull(1, "td-pr")]
        self.services.unavailable_events.add("t3linux")
        self.turn()
        self.assertEqual(self.running(), ["m1", "td-pr", "t3-main"])
        self.services.unavailable_events.clear()
        self.turn()
        self.turn()
        self.assertEqual(self.running(), ["m1", "td-pr", "t3-main", "m1", "td-pr"])
        self.services.jobs["j2"].update(final=True, code=0)
        self.turn()
        self.assertIn((TRACEDECAY, "td-pr", MAC_STATUS, "success"), self.services.reported)

    def test_unavailable_repository_does_not_block_the_next_repository(self):
        self.add_events()
        self.services.unavailable_repos.add(TRACEDECAY)
        self.services.t3_pulls = [pull(1, "t3-pr", repository=T3CODE, base="main"),
                                  pull(2, "td-pr", repository=TRACEDECAY)]
        self.turn()
        self.assertEqual(self.running(), ["t3-main", "t3-pr"])
        self.services.jobs["j2"].update(final=True, code=1)
        self.turn()
        self.assertIn((T3CODE, "t3-pr", "T3 CI", "failure"), self.services.reported)

    def test_pending_status_is_retried_for_a_running_job(self):
        self.services.fail = True
        self.turn()
        self.services.fail = False
        self.turn()
        self.turn()
        self.assertEqual(self.services.statuses, [("m1", "pending")])
        self.assertEqual(len(self.services.jobs), 1)


    def test_ready_transition_replaces_draft_admission_at_the_same_sha(self):
        override = patch.object(bridge, "REPOSITORIES", {
            TRACEDECAY: {"branch": "master", "status_dispatch": "tracedecay-xyops-result",
                         "events": {"tdlinuxci": {"status": "Linux", "required": True, "pull_metadata": True}}},
        })
        override.start()
        self.addCleanup(override.stop)
        request = pull(1, "a")
        request["draft"] = True
        request["head"]["ref"] = "topic"
        request["base"]["sha"] = "b"
        self.services.pulls = [request]
        self.turn()
        self.assertEqual(self.services.jobs["j2"]["params"],
                         {"ref": "a", "merge": "master", "base_sha": "b", "head_ref": "topic", "draft": "true"})
        self.services.jobs["j2"].update(final=True, code=0)
        self.turn()
        self.assertNotIn(("a", "success"), self.services.statuses)
        request["draft"] = False
        self.turn()
        self.assertEqual(self.services.jobs["j3"]["params"]["draft"], "false")
        self.services.jobs["j3"].update(final=True, code=0)
        self.turn()
        self.assertIn(("a", "success"), self.services.statuses)
        scope = bridge.Target("a", "master", "topic").scope()
        self.assertIn((TRACEDECAY, "a", f"Linux (#1, {scope})", "success"), self.services.reported)
        self.assertEqual(self.services.dispatched[-1], (TRACEDECAY, {
            "event_type": "tracedecay-xyops-result", "client_payload[sha]": "a",
        }))

    def use_relay(self):
        event = {"status": "Linux", "required": True, "pull_metadata": True}
        override = patch.object(bridge, "REPOSITORIES", {
            TRACEDECAY: {"branch": "master", "status_dispatch": "tracedecay-xyops-result",
                         "relay_status": "TraceDecay CI", "events": {"tdlinuxci": event}},
        })
        override.start()
        self.addCleanup(override.stop)

    def test_a_first_pending_status_does_not_run_the_relay_but_the_result_does(self):
        self.use_relay()
        self.services.pulls = [pull(1, "a")]
        self.turn()
        self.assertIn(("a", "pending"), self.services.statuses)
        self.assertEqual(self.services.dispatched, [])
        self.services.jobs["j2"].update(final=True, code=1)
        self.turn()
        self.assertEqual([fields["client_payload[sha]"] for _, fields in self.services.dispatched], ["a"])

    def test_a_new_run_replaces_an_earlier_combined_result(self):
        self.use_relay()
        self.services.combined = {"a": [{"context": "TraceDecay CI", "state": "success"}]}
        self.services.pulls = [pull(1, "a"), pull(2, "b")]
        self.turn()
        self.assertEqual([fields["client_payload[sha]"] for _, fields in self.services.dispatched], ["a"])
        # The same commit now targets another branch. Its earlier job is on record.
        self.services.jobs["j3"].update(final=True, code=0)
        self.turn()
        self.services.pulls = [pull(1, "a"), pull(2, "b", base="stack")]
        self.turn()
        self.assertEqual([fields["client_payload[sha]"] for _, fields in self.services.dispatched], ["a", "b", "b"])

    def test_a_replaced_commit_does_not_run_the_relay(self):
        self.use_relay()
        self.services.pulls = [pull(1, "a")]
        self.turn()
        self.services.pulls = [pull(1, "b")]
        self.turn()
        self.assertIn(("a", "error"), self.services.statuses)
        self.assertEqual(self.services.dispatched, [])

    def test_a_full_queue_leaves_the_commit_pending_and_asks_again(self):
        self.use_relay()
        self.services.pulls = [pull(1, "a")]
        self.turn()
        for job in ("j2", "j3", "j4"):
            self.services.jobs[job].update(final=True, code="abort", description=(
                "Maximum number of concurrent jobs for event has been reached, and the queue is maxed out."))
            self.turn()
        self.assertEqual(self.running(), ["m1", "a"])
        self.assertEqual([state for sha, state in self.services.statuses if sha == "a"], ["pending"])
        self.assertEqual(len(json.loads(self.state.read_text())), 2)
        self.services.jobs["j5"].update(final=True, code=0)
        self.turn()
        self.assertIn(("a", "success"), self.services.statuses)

    def test_every_push_to_master_gets_its_own_plugin_suites_and_real_run(self):
        events = {name: REPOSITORIES[TRACEDECAY]["events"][name] for name in ("t3linux", "tdlinuxci")}
        with patch.object(bridge, "REPOSITORIES", {TRACEDECAY: {"branch": "master", "events": events}}):
            self.turn()
            for sha in ("m2", "m3"):  # Two merges land before the next turn.
                self.services.master = sha
            self.turn()
            self.turn()
        for event in events:
            self.assertEqual([job["params"]["ref"] for job in self.services.jobs.values() if job["event"] == event],
                             ["m1", "m2", "m3"])

    def test_a_red_master_shows_on_every_open_pull_request_until_it_passes(self):
        event = REPOSITORIES[TRACEDECAY]["events"]["t3linux"]
        seen = lambda: [(sha, state) for _, sha, context, state in self.services.reported
                        if context == f"{LINUX_STATUS} on master"]
        finish = lambda sha, code: next(job for job in self.services.jobs.values()
                                        if job["params"]["ref"] == sha).update(final=True, code=code)
        with patch.object(bridge, "REPOSITORIES", {TRACEDECAY: {"branch": "master", "events": {"t3linux": event}}}):
            self.services.pulls = [pull(1, "a")]
            self.turn()
            finish("m1", 1)
            self.turn()
            self.turn()
            self.assertEqual(seen(), [("a", "failure")])
            self.assertIn(("m1", "failure"), self.services.statuses)
            self.services.pulls.append(pull(2, "b"))  # Opened while master is red.
            self.services.master = "m2"
            self.turn()
            self.assertEqual(seen(), [("a", "failure"), ("b", "failure")])
            finish("m2", 0)
            self.turn()
            self.turn()
        self.assertEqual(seen(), [("a", "failure"), ("b", "failure"), ("a", "success"), ("b", "success")])

    def test_only_two_heavy_jobs_run_at_once_and_a_release_goes_first(self):
        release = pull(9, "release")
        release["head"]["ref"] = "release-please--branches--master"
        self.services.pulls = [pull(1, "a"), pull(2, "b"), pull(3, "c"), release]
        heavy = lambda: [job["params"]["ref"] for job in self.services.jobs.values()
                         if job["event"] == "t3linux" and not job["final"]]
        with patch.object(bridge, "AT_ONCE", AT_ONCE), patch.dict(bridge.REPOSITORIES, {TRACEDECAY: {
                "branch": "master", "events": {"t3linux": {"status": LINUX_STATUS, "required": False}}}}):
            self.turn()
            first = heavy()
            self.turn()
            self.assertEqual(heavy(), first)
            self.assertEqual((len(first), first[0]), (2, "release"))
            next(job for job in self.services.jobs.values() if not job["final"]).update(final=True, code=0)
            self.turn()
            self.assertEqual(len(heavy()), 2)
            self.assertEqual(len(self.services.jobs), 3)

    def test_t3_code_gets_a_place_beside_tracedecays_heavy_jobs(self):
        self.services.pulls = [pull(number, f"td{number}") for number in range(1, 5)]
        self.services.t3_pulls = [pull(number, f"t3{number}", repository=T3CODE, base="main") for number in range(1, 5)]
        events = lambda name: {"events": {name: {"status": name, "required": False, "pull_requests_only": True}}}
        with patch.object(bridge, "AT_ONCE", AT_ONCE), patch.object(bridge, "REPOSITORIES", {
                TRACEDECAY: {"branch": "master", **events("t3linux")}, T3CODE: {"branch": "main", **events("t3forklinux")}}):
            self.turn()
            self.turn()
            self.assertEqual([job["event"] for job in self.services.jobs.values()], ["t3linux", "t3linux", "t3forklinux"])
            self.services.pulls[0] = pull(1, "newer")
            self.turn()
        self.assertEqual(self.running(), ["td2", "t31", "newer"], "a replaced job does not hold its place")

    def test_a_job_that_reached_its_time_limit_failed_and_does_not_start_again(self):
        self.services.pulls = [pull(1, "a")]
        self.turn()
        self.services.jobs["j2"].update(final=True, code="abort", description=(
            "Job elapsed time has exceeded maximum limit of 1 hour, 15 minutes."))
        self.turn()
        self.turn()
        self.assertIn(("a", "failure"), self.services.statuses)
        self.assertEqual(self.running(), ["m1"])

    def test_a_release_goes_first_on_the_mac_and_the_others_start_again(self):
        events = {"tdmac": {"status": MAC_STATUS, "required": False, "cancel_superseded": False}}
        run = {"id": 1, "status": "queued", "event": "workflow_dispatch", "head_branch": "master"}
        mac = lambda: [(job["params"]["ref"], job.get("code")) for job in self.services.jobs.values()]
        self.services.history = [1800]
        self.services.pulls = [pull(1, "a")]
        with patch.dict(bridge.REPOSITORIES, {TRACEDECAY: {"branch": "none", "events": events}}), \
                patch.object(bridge, "wanted", lambda *_: {"#1": bridge.Target("a", "master", "topic")}):
            self.turn()
            self.assertEqual(mac(), [("a", None)])
            job = self.services.jobs["j1"]
            job.update(started=bridge.time.time() - 1200, procs={"1": {"command": "/Users/xyops-ci/jobs/j1/job.sh"}})
            self.services.releases = {"release-beta.yml": [run]}
            self.turn()
            self.assertEqual(mac(), [("a", None)], "a test that is nearly done may finish")
            job["started"] = bridge.time.time() - 60
            self.turn()
            self.turn()
            self.assertEqual(mac(), [("a", "abort")])
            self.assertIn("touch ci-heavy/release", self.touched)
            self.services.releases = {"release-beta.yml": [dict(run, status="completed")],
                                      "td-remote-t3-bazel.yml": [dict(run, event="pull_request", head_branch="topic")]}
            self.turn()
            self.assertEqual(mac(), [("a", "abort"), ("a", None)])

    def test_a_job_learns_its_usual_duration(self):
        self.services.history = [600, 700.4, 0, 9000, 650]
        self.services.pulls = [pull(1, "a")]
        self.turn()
        self.assertEqual([job["input"]["data"] for job in self.services.jobs.values()], [{"expected": 675}] * 2)

    def test_a_job_starts_without_a_known_duration(self):
        for history in (None, []):
            with self.subTest(history=history):
                bridge.durations.clear()
                self.services.history = history
                self.services.pulls = [pull(1, f"a{history}")]
                before = len(self.services.jobs)
                self.turn()
                started = list(self.services.jobs.values())[before:]
                self.assertTrue(started)
                self.assertEqual({job["input"]["data"]["expected"] for job in started}, {0})

    def test_an_aborted_job_is_still_reported(self):
        self.use_relay()
        self.services.pulls = [pull(1, "a")]
        self.turn()
        self.services.jobs["j2"].update(final=True, code="abort", description="Manually aborted")
        self.turn()
        self.assertIn(("a", "error"), self.services.statuses)


class FleetWorkspaceTests(unittest.TestCase):
    def setUp(self):
        self.closed, self.open, self.jobs, self.sent = {}, {}, {}, []
        for name, value in {"told": {}, "github": self.github, "xyops": self.xyops, "open_pulls": self.open_pulls,
                            "FLEET_WORKERS": ("linux", "mac"), "print": lambda *_, **__: None}.items():
            patcher = patch.object(bridge, name, value, create=True)
            patcher.start()
            self.addCleanup(patcher.stop)

    def github(self, repository, path):
        self.assertTrue(path.startswith("pulls?state=closed&"))
        return self.closed.get(repository, [])

    def open_pulls(self, repository):
        return self.open.get(repository, [])

    def xyops(self, call, body=None):
        if call == "run_event/v1":
            job = f"j{len(self.sent) + 1}"
            self.sent.append((body["id"], body["targets"], json.loads(body["input"]["data"]["clean"])))
            self.jobs[job] = {"final": False}
            return {"id": job}
        job = call.split("=")[1]
        if job not in self.jobs:
            raise bridge.Missing(call)
        return {"job": self.jobs[job]}

    def finish(self, **result):
        for job in self.jobs.values():
            job.update({"final": True, "code": 0, **result})

    def pull(self, branch, *, closed_at=None, repository=TRACEDECAY):
        return {"head": {"ref": branch, "repo": {"full_name": repository}}, "closed_at": closed_at}

    def test_each_worker_hears_once_which_branches_have_closed(self):
        self.closed[TRACEDECAY] = [
            self.pull("merged", closed_at="1970-01-01T00:01:00Z"), self.pull("merged", closed_at="1970-01-01T00:00:30Z"),
            self.pull("reopened", closed_at="1970-01-01T00:01:00Z"),
            self.pull("fork", closed_at="1970-01-01T00:01:00Z", repository="other/tracedecay"),
        ]
        self.open[TRACEDECAY] = [self.pull("reopened")]
        bridge.reclaim_fleet_workspaces()
        name = bridge.hashlib.sha256(b"scriptedalchemy/tracedecay").hexdigest()  # As `repository` in fleet.
        self.assertEqual([(event, targets) for event, targets, _ in self.sent], [("fleetrun", ["linux"]), ("fleetrun", ["mac"])])
        self.assertEqual(self.sent[0][2][name], {"merged": 60})
        bridge.reclaim_fleet_workspaces()  # The jobs still run.
        self.finish()
        bridge.reclaim_fleet_workspaces()
        self.assertEqual(len(self.sent), 2)
        self.closed[TRACEDECAY].pop()
        self.closed[TRACEDECAY].append(self.pull("next", closed_at="1970-01-01T00:02:00Z"))
        bridge.reclaim_fleet_workspaces()
        self.assertEqual(len(self.sent), 4)
        self.assertEqual(self.sent[2][2][name], {"merged": 60, "next": 120})

    def test_a_worker_hears_again_if_the_job_failed_or_was_lost(self):
        self.closed[TRACEDECAY] = [self.pull("merged", closed_at="1970-01-01T00:01:00Z")]
        bridge.reclaim_fleet_workspaces()
        self.finish(code="abort")
        bridge.reclaim_fleet_workspaces()
        self.assertEqual(len(self.sent), 4)
        self.jobs.clear()
        bridge.reclaim_fleet_workspaces()
        self.assertEqual(len(self.sent), 6)


class GitHubTests(unittest.TestCase):
    def test_unchanged_response_reuses_cached_result(self):
        endpoint = f"repos/{TRACEDECAY}/commits/master"
        first = bridge.subprocess.CompletedProcess([], 0, 'HTTP/2.0 200 OK\nETag: W/"a"\n\n{"sha": "m1"}', "")
        second = bridge.subprocess.CompletedProcess([], 1, "HTTP/2.0 304 Not Modified\n\n", "gh: HTTP 304")
        with patch.object(bridge, "github_cache", {}), patch.object(bridge.subprocess, "run", side_effect=[first, second]) as run:
            self.assertEqual(bridge.github(TRACEDECAY, "commits/master"), {"sha": "m1"})
            self.assertEqual(bridge.github(TRACEDECAY, "commits/master"), {"sha": "m1"})
        self.assertEqual(run.call_args.args[0], ["gh", "api", "--include", endpoint, "-H", 'If-None-Match: W/"a"'])


class AdministratorScriptTests(unittest.TestCase):
    """The scripts that write to xyOps, run against a small conductor."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        self.event = {"id": "fleetrun", "revision": 31, "params": {"script": "old", "annotate": False}, "expression": "old", "title": "t"}
        self.posts, self.edits, self.denied, self.trouble = [], [], (), ""
        self.knows_revisions = True
        test = self

        class Conductor(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def answer(self, body, status=200):
                data = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                if test.posts and test.trouble == "gone":
                    return self.answer({}, 503)
                self.answer({"code": 0, "event": test.event})
                if test.edits and test.edits.pop(0):  # Someone else saves the event.
                    test.event.update(revision=test.event["revision"] + 1, title="their title", expression="theirs")

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                name = self.path.split("/")[3]
                test.posts.append((name, body["id"]))
                revision = body.pop("revision", None)
                if name in test.denied:
                    return self.answer({"code": "privilege", "description": "no privilege"})
                if name == "update_event":
                    if test.knows_revisions and revision and revision != test.event["revision"]:
                        return self.answer({"code": "event", "description": "revision mismatch"})
                    if test.trouble == "refused":
                        return self.answer({"code": "storage", "description": "cannot write"}, 500)
                    test.event.update(body, revision=test.event["revision"] + 1)
                    if test.trouble == "other content":
                        test.event["expression"] = "something else"
                    if test.trouble == "lost answer":
                        return self.connection.close()
                    if test.trouble in ("error", "gone"):
                        return self.answer({"code": "storage", "description": "no activity log"}, 500)
                self.answer({"code": 0})

        server = HTTPServer(("127.0.0.1", 0), Conductor)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.url = f"http://127.0.0.1:{server.server_port}"

    def run_script(self, name, *arguments):
        return subprocess.run([sys.executable, Path(__file__).with_name(name), *map(str, arguments)], capture_output=True, text=True,
                              env={**os.environ, "XYOPS_ADMIN_KEY": "x", "XYOPS_URL": self.url})

    def set_event(self, revision=31):
        for name in ("script", "expression"):
            (self.folder / name).write_text(f"new {name}\n")
        return self.run_script("set-fleetrun-event.py", revision, self.folder / "script", self.folder / "expression")

    def test_the_event_gets_the_script_and_the_expression(self):
        result = self.set_event()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("revision 31 is now 32", result.stdout)
        self.assertEqual(self.event, {"id": "fleetrun", "revision": 32, "params": {"script": "new script\n", "annotate": False},
                                      "expression": "new expression", "title": "t"})

    def test_what_was_installed_can_be_saved_and_put_back(self):
        original, folder = json.loads(json.dumps(self.event)), self.folder / "saved"
        self.assertEqual(self.run_script("set-fleetrun-event.py", "--save", folder).stdout, "31\n")
        self.assertEqual(self.set_event().returncode, 0)
        self.assertNotEqual(self.run_script("set-fleetrun-event.py", "--save", folder).returncode, 0)
        self.assertEqual(self.run_script("set-fleetrun-event.py", 32, folder / "script", folder / "expression").returncode, 0)
        self.assertEqual(self.event, {**original, "revision": 33})

    def test_an_edit_by_someone_else_is_never_lost(self):
        original = dict(self.event)
        for edits in ((True,), (False, True)):  # After the first look at the event, and right before the update.
            self.event, self.edits = dict(original), list(edits)
            result = self.set_event()
            self.assertEqual(result.returncode, 1)
            self.assertIn("revision", result.stderr)
            self.assertEqual((self.event["revision"], self.event["expression"], self.event["params"]["script"]), (32, "theirs", "old"))
        self.assertEqual(self.set_event(30).returncode, 1)
        self.assertEqual(self.event["expression"], "theirs")

    def test_an_xyops_that_ignores_revisions_cannot_hide_a_double_edit(self):
        self.knows_revisions = False
        self.edits = [False, True]
        result = self.set_event()
        self.assertEqual(result.returncode, 1)
        self.assertIn("someone else saved it", result.stderr)

    def test_an_error_says_whether_the_new_worker_is_live(self):
        original = dict(self.event)
        for trouble, code, said in (("error", 0, "the new worker is live"), ("lost answer", 0, "the new worker is live"),
                                    ("refused", 1, "still has revision 31. Nothing was changed"),
                                    ("other content", 1, "not the requested content"), ("gone", 1, "Nobody can tell")):
            self.event, self.trouble, self.posts = dict(original), trouble, []
            with self.subTest(trouble):
                result = self.set_event()
                self.assertEqual(result.returncode, code, result.stderr)
                self.assertIn(said, result.stdout + result.stderr)

    def test_the_alert_script_says_what_failed(self):
        for arguments, denied, tried in (((), "create_monitor", 6), (["--remove"], "delete_alert", 6)):
            self.posts.clear()
            self.denied = ()
            result = self.run_script("create-mac-swap-alert.py", *arguments)
            self.assertEqual((result.returncode, len(self.posts)), (0, tried), result.stderr)
            self.denied = (denied,)
            result = self.run_script("create-mac-swap-alert.py", *arguments)
            self.assertEqual(result.returncode, 1)
            self.assertIn(f"{denied} mac_swap", result.stderr)
            self.assertIn("no privilege", result.stderr)

    def test_the_alert_script_fails_without_xyops(self):
        self.url = "http://127.0.0.1:9"
        self.assertEqual(self.run_script("create-mac-swap-alert.py").returncode, 1)


class JobScriptTests(unittest.TestCase):
    scripts = Path(__file__).parent

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        self.addCleanup(self.wait_for_clean_ups)

    def wait_for_clean_ups(self):
        """A clean-up outlives the job script that began it, and would still write into the folder while that is removed."""
        home = f"HOME={self.folder}"
        for _ in range(600):
            if sys.platform == "linux":
                found = []
                for process in Path("/proc").glob("[0-9]*/environ"):
                    with contextlib.suppress(OSError):
                        found += [process] if home.encode() in process.read_bytes().split(b"\0") else []
            else:
                listed = subprocess.run(["ps", "-xEww", "-o", "command="], stdout=subprocess.PIPE).stdout.decode(errors="replace")
                found = [line for line in listed.splitlines() if home in line.split(" ")]
            if not found:
                return
            time.sleep(0.1)
        self.fail(f"still runs after a minute: {found}")

    def step(self, *command):
        """Run one t3-linux.sh step that is named after a branch with a slash."""
        source = (self.scripts / "t3-linux.sh").read_text()
        function = re.search(r"^step\(\) \{\n.*?^\}\n", source, re.M | re.S).group()
        (self.folder / "temp").mkdir()
        return subprocess.run(["bash", "-c", f'set -euo pipefail\nW=$1; shift\n{function}step "$@"', "bash",
                               self.folder, "merge-into-t3/some-branch", *command], capture_output=True, text=True)

    def outside(self):
        """Something that is not the fleet's, which no script may change through a link."""
        folder = self.folder / "outside"
        folder.mkdir()
        (folder / "file").write_text("keep")
        (folder / "file").chmod(0o444)
        folder.chmod(0o555)
        self.addCleanup(folder.chmod, 0o755)
        return folder

    def assert_intact(self, folder):
        self.assertEqual([oct(path.stat().st_mode & 0o777) for path in (folder, folder / "file")], ["0o555", "0o444"])

    # Each script, the line that makes its first folder, and the variables with its folders.
    openings = {"linux-ci.sh": ("scratch=$(mktemp", "scratch package_tmp"), "td-pr-checks.sh": ("W=$(mktemp", "W package_tmp"),
                "t3-linux.sh": ("W=$(mktemp", "W sdk_tmp"), "mac-job.sh": ("work=$(mktemp", "work")}

    def worker_copy(self, before=""):
        """The worker, for a job script of this test and its folders, as Git and the MacBook would give it to the script."""
        source = (self.scripts / "fleet-worker.py").read_text().replace('"xyops-ci"', f'"{getpass.getuser()}"')
        for place, name in (("/tmp", "tmp"), ("/dev/shm", "shm")):
            self.assertEqual(source.count(f'Path("{place}")'), 1)
            source = source.replace(f'Path("{place}")', f"Path({str(self.folder / name)!r})")
        (self.folder / "worker.py").write_text(source.replace("import base64\n", f"import base64\n{before}\n", 1))

    @contextlib.contextmanager
    def clean_up(self):
        """The clean-up of the worker in the folders of this test."""
        home = self.folder.resolve()
        with patch.multiple(worker, HOME=home, ROOT=home / "fleet", WORKSPACES=home / "fleet" / "checkouts", SHARED=home / "fleet" / "shared",
                            TEMPORARY=(home / "tmp", home / "shm"), BUDGET=float("inf"), MIN_FREE=0, TRIM_BELOW=0, say=lambda _: None,
                            processes=worker.Use):
            yield worker.clean

    def start(self, script, body="read -r _", path="", prelude="", patience=60, home=None):
        """Start a job script up to the point where it has made its folders, and then run `body`."""
        home = home or self.folder
        first, variables = self.openings[script]
        source = (self.scripts / script).read_text()
        opening = source[source.index(first):]
        opening = opening[:re.search(r"trap cleanup EXIT\n(trap .*\n)*", opening).end()]
        helpers = (self.scripts / "t3-linux.sh").read_text()
        helpers = helpers[helpers.index("mark_folder()"):helpers.index("# Other TraceDecay jobs source")]
        for name in ("shm", "tmp", "pr-checks", "jobs"):
            (self.folder / name).mkdir(exist_ok=True)
        tools = self.folder / "tools"
        if not tools.exists():
            tools.mkdir()
            (tools / "git").write_text(f"#!/bin/sh\ncat {self.folder}/worker.py\n")
            (tools / "git").chmod(0o755)
        if not (self.folder / "worker.py").exists():
            self.worker_copy()
        opening = opening.replace("/usr/local/libexec/xyops-fleet-worker", str(self.folder / "worker.py")).replace("/usr/bin/python3", sys.executable)
        text = f'set -euo pipefail\n{helpers if script != "mac-job.sh" else ""}{prelude}{opening}for name in {variables}; do echo "${{!name}}"; done\n{body}'
        self.assertEqual(text.count("alarm 60;"), 1)
        text = text.replace("alarm 60;", f"alarm {patience};")
        job = subprocess.Popen(["bash", "-c", text.replace("/dev/shm", str(self.folder / "shm"))],
                               env={**os.environ, "PATH": f"{path}:{tools}:{os.environ['PATH']}", "TMPDIR": str(home / "tmp"),
                                    "HOME": str(home), "JOB_ID": "jabc123", "job_id": "jabc123"},
                               stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, start_new_session=True)
        self.addCleanup(job.communicate)
        return job, [Path(job.stdout.readline().strip()).resolve() for _ in variables.split()]

    def used(self, folder, job):
        """Whether fleet-worker.py sees that a job script uses a folder."""
        with patch.object(worker, "PROC") as processes:
            processes.glob = lambda _: [Path("/proc", str(job.pid))]
            return worker.in_use(folder, worker.processes())

    def test_job_scripts_mark_their_folders_hold_them_open_and_remove_them(self):
        outside = self.outside()
        for script in self.openings:
            with self.subTest(script):
                job, folders = self.start(script, "export HOME=/nonexistent; read -r _" if script == "mac-job.sh" else "read -r _")  # As it does.
                self.assertEqual([worker.marked(folder) for folder in folders], [True] * len(folders))
                self.assertEqual([self.used(folder, job) for folder in folders], [True] * len(folders))
                inner = folders[0] / "read-only"
                inner.mkdir()
                (inner / "link").symlink_to(outside)
                os.link(outside / "file", inner / "hard-link")
                (folders[0] / "unreadable").mkdir(mode=0)
                inner.chmod(0o500)
                job.communicate("\n")
                self.assertEqual(job.returncode, 0)
                self.assertEqual([folder.exists() for folder in folders], [False] * len(folders))
                self.assert_intact(outside)

    def test_no_error_in_the_clean_up_of_a_script_changes_its_result(self):
        """A process that the job left can still create files there, and Git or Python can fail."""
        for before, script, code in itertools.product(("raise SystemExit(1)", "os.rmdir = None", "def ("), self.openings, (0, 3)):
            with self.subTest(script, before=before):
                self.worker_copy(f"import os\n{before}")
                job, folders = self.start(script, f"exit {code}")
                output, errors = job.communicate()
                self.assertEqual(job.returncode, code, errors)
                self.assertIn(str(folders[0]), (output + errors).replace(str(self.folder), str(self.folder.resolve())))
                left = [folder for folder in folders if folder.exists() and any(folder.iterdir())]
                self.assertEqual([worker.marked(folder) for folder in left], [True] * len(left))

    def test_a_job_waits_only_for_a_while_for_a_worker_that_hangs_and_a_stop_ends_the_wait(self):
        self.worker_copy(f"open({str(self.folder / 'hangs')!r}, 'w').close()\nimport time\ntime.sleep(300)")
        for script in self.openings:
            with self.subTest(script):
                job, folders = self.start(script, "exit 3", patience=1)
                began = time.time()
                output, errors = job.communicate()
                self.assertEqual(job.returncode, 3, errors)
                self.assertLess(time.time() - began, 50)
                self.assertIn(f"The next clean-up of the fleet removes what is left of {folders[0]}",
                              (output + errors).replace(str(self.folder), str(self.folder.resolve())))
                self.assertTrue(all(map(worker.marked, folders)))
                (self.folder / "hangs").unlink(missing_ok=True)  # A busy machine can take longer than that second to start it.
                job, _ = self.start(script, "exit 3")
                while not (self.folder / "hangs").exists():
                    time.sleep(0.01)
                job.terminate()
                try:
                    self.assertIn(job.wait(50), (143, -signal.SIGTERM))
                finally:
                    os.killpg(job.pid, signal.SIGKILL)
                (self.folder / "hangs").unlink()

    def test_a_home_folder_behind_a_link_gives_the_same_mark(self):
        link = self.folder / "link"
        link.symlink_to(self.folder)
        for script in self.openings:
            with self.subTest(script):
                job, folders = self.start(script, home=link)
                self.assertEqual([worker.marked(folder) for folder in folders], [True] * len(folders))
                output = "".join(job.communicate("\n"))
                self.assertEqual([folder.exists() for folder in folders], [False] * len(folders), output)

    def test_each_linux_script_starts_a_clean_up_before_it_makes_a_folder(self):
        for script, (first, _) in self.openings.items():
            if script != "mac-job.sh":  # The MacBook has a schedule.
                source = (self.scripts / script).read_text()
                self.assertRegex(source[:source.index(first)], r"(?m)^ *clean_up_fleet$", script)

    @unittest.skipUnless(sys.platform == "linux" and shutil.which("node"), "these scripts run on Linux, and the tests in Node")
    def test_the_temporary_files_of_tests_go_with_a_cancelled_job(self):
        """On 2027-01-02 cancelled jobs had left 139 of these folders with 46 GB in the memory of ubuntu-main."""
        check = self.folder / "check"
        check.mkdir()
        source = (self.scripts.parent / "remote-canary" / "run-tests.mjs").read_text()
        (check / "run-tests.mjs").write_text(source.replace("/dev/shm", str(self.folder / "shm")))
        (check / "hangs.cjs").write_text("require('node:test')('hangs', async () => {\n"
                                         "  require('node:fs').writeFileSync(process.env.TMPDIR + '/began', '')\n"
                                         "  if (process.env.HANG) await new Promise(done => setTimeout(done, 60000))\n})\n")

        def left():
            return [folder for folder in self.folder.rglob("td-tests-*")]

        for script, settings in {"t3-linux.sh": "T3_CLEAN=1", "linux-ci.sh": "TMPDIR=$package_tmp", "td-pr-checks.sh": "TMPDIR=$package_tmp"}.items():
            for stop in (True, False):
                with self.subTest(script, stop=stop):
                    job, folders = self.start(script, f"cd {check}\nHANG=1 {settings} node run-tests.mjs hangs.cjs")
                    while not [folder for folder in left() if script != "t3-linux.sh" or (folder / "began").exists()]:
                        time.sleep(0.02)
                    self.assertEqual([folder.parent for folder in left()], [folders[1]])
                    if stop:  # xyOps stops the whole group, and kills it after a grace period.
                        os.killpg(job.pid, signal.SIGTERM)
                        time.sleep(1)
                    with contextlib.suppress(ProcessLookupError):
                        os.killpg(job.pid, signal.SIGKILL)
                    job.communicate()
                    with self.clean_up() as clean:
                        clean()
                    self.assertEqual(left(), [])

        by_hand = {**os.environ, "T3_CLEAN": "1", "TMPDIR": str(self.folder)}
        by_hand.pop("TD_SDK_TMPDIR", None)
        command = ["node", check / "run-tests.mjs", check / "hangs.cjs"]
        result = subprocess.run(command, env=by_hand, capture_output=True, text=True)
        self.assertEqual((result.returncode, left()), (0, []), result.stdout + result.stderr)
        for number in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            with subprocess.Popen(command, env={**by_hand, "HANG": "1"}, stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as run:
                while not [folder for folder in left() if (folder / "began").exists()]:
                    time.sleep(0.02)
                self.assertEqual([folder.parent for folder in left()], [self.folder / "shm"])
                run.send_signal(number)
                run.communicate()
            self.assertEqual((run.returncode, left()), (128 + number, []))

    def test_folders_of_others_that_come_and_go_never_fail_a_job(self):
        """/dev/shm and /tmp are shared. On 2027-01-02 a folder that vanished during a walk ended a job after three seconds."""
        stop = self.folder / "stop"
        for name in ("shm", "tmp"):
            (self.folder / name).mkdir()
        loop = f'while [ ! -e {stop} ]; do mkdir "$1" && rmdir "$1"; done'
        loops = [subprocess.Popen(["sh", "-c", loop, "sh", self.folder / name / f"tmp{n}"]) for n in range(4) for name in ("shm", "tmp")]
        try:
            for script in self.openings:
                for _ in range(15):
                    job, folders = self.start(script, "", prelude="" if script == "mac-job.sh" else "clean_up_fleet\n")
                    errors = job.communicate()[1]
                    self.assertEqual((job.returncode, [folder.exists() for folder in folders]), (0, [False] * len(folders)), errors)
        finally:
            stop.touch()
            for process in loops:
                process.wait()

    def test_a_kill_while_a_script_removes_its_folders_leaves_them_to_the_next_clean_up(self):
        for script in self.openings:
            for step in (1, 2, 3, 15, 25):  # xyOps kills the whole group after a grace period.
                with self.subTest(script, step=step):
                    self.worker_copy("import os as o\nreal, done = o.unlink, []\ndef unlink(*a, **k):\n    real(*a, **k); done.append(1)\n"
                                     f"    if len(done) == {step}: o.killpg(0, 9)\no.unlink = unlink")
                    job, folders = self.start(script)
                    for folder in folders:
                        for name in ("a", "src", "z"):  # Before and after the mark, in any order.
                            (folder / name).mkdir()
                            for n in range(10):
                                (folder / name / str(n)).touch()
                    job.communicate("\n")
                    self.assertEqual(job.returncode, -9)
                    self.assertTrue(any((folder / name).exists() for folder in folders for name in ("a", "src", "z")))
                    with self.clean_up() as clean:
                        clean()
                    self.assertEqual([folder.exists() for folder in folders], [False] * len(folders))

    def base(self, before="", size=1, **options):
        """Lease a Bazel base as the Linux scripts do. Return its path, and what the script said."""
        helpers = (self.scripts / "t3-linux.sh").read_text()
        helpers = helpers[helpers.index("mark_folder()"):helpers.index("# Other TraceDecay jobs source")]
        script = f'set -euo pipefail\n{helpers}clean_up_fleet() {{ echo "clean-up"; }}\n{before}\nwarm_bazel_base pool {size} none; echo "$BAZEL_BASE"'
        result = subprocess.run(["bash", "-c", script], env={**os.environ, "HOME": str(self.folder)}, capture_output=True, text=True, **options)
        self.assertEqual(result.returncode, 0, result.stderr)
        return result.stdout.splitlines()[-1], result.stdout

    @unittest.skipUnless(sys.platform == "linux", "these scripts run on Linux")
    def test_a_job_uses_only_a_ready_bazel_base_and_gives_it_up_after_a_week_or_on_a_full_disk(self):
        bases = self.folder / "cache" / "bazel-bases"
        (bases / "pool-1").mkdir(parents=True)  # By an older version of the script.
        (bases / "pool-1.abcdef").mkdir()
        (bases / "pool-1.ghijkl").mkdir()
        for name in (worker.READY, worker.OWNER):  # The disk was full, so the mark is empty. The clean-up deletes this one.
            (bases / "pool-1.ghijkl" / name).touch()
        roomy, full = ('df() { echo "Avail"; echo "%sG"; }' % free for free in (500, 99))
        first, said = self.base(roomy)
        self.assertNotIn(Path(first).name, ("pool-1", "pool-1.abcdef", "pool-1.ghijkl"))
        self.assertTrue(worker.marked(Path(first)) and worker.is_ready(Path(first)))
        self.assertIn("clean-up", said)
        self.assertEqual(self.base(roomy), (first, f"Bazel output base: {Path(first).name}\n{first}\n"))
        os.utime(Path(first, worker.READY), (time.time() - 7.5 * 86400,) * 2)
        second, said = self.base(roomy)
        self.assertNotEqual(first, second)
        self.assertIn("clean-up", said)  # It deletes the first one, which is not ready any more.
        self.assertFalse(worker.is_ready(Path(first)))
        third, _ = self.base(full)
        self.assertNotEqual(second, third)
        self.assertFalse(worker.is_ready(Path(second)))
        with worker.lock(bases / "pool-1.lock"):  # By another job.
            self.assertEqual(self.base(roomy)[0], "none")
            self.assertIn("/pool-2.", self.base(roomy, size=2)[0])

    @unittest.skipUnless(sys.platform == "linux", "these scripts run on Linux")
    def test_the_clean_up_that_a_job_starts_holds_nothing_of_the_job(self):
        tools = self.folder / "bin"
        tools.mkdir()
        for name, body in {"git": "echo script", "python3": f'cat >{self.folder}/script; echo "$*" >{self.folder}/started; while [ ! -e {self.folder}/done ]; do sleep 0.1; done'}.items():
            (tools / name).write_text(f"#!/bin/sh\n{body}\n")
            (tools / name).chmod(0o755)
        helpers = (self.scripts / "t3-linux.sh").read_text()
        function = "".join(re.findall(r"(?m)^(?:fleet_worker|clean_up_fleet)\(\) .*\n", helpers))
        script = f'exec 6<"$HOME" 7<"$HOME" 8>"$HOME/lock"; flock -n 8; {function}clean_up_fleet'
        self.addCleanup((self.folder / "done").touch)
        # Neither the job nor whoever reads its output waits for the clean-up, which goes on until this test ends.
        subprocess.run(["bash", "-c", script], env={"PATH": f"{tools}:{os.environ['PATH']}", "HOME": str(self.folder)}, check=True,
                       stdout=subprocess.PIPE, timeout=60)
        while not (self.folder / "started").exists() or not (self.folder / "started").read_text():
            time.sleep(0.01)
        worker.lock(self.folder / "lock", wait=False).close()
        self.assertEqual([(self.folder / name).read_text() for name in ("script", "started")], ["script\n", "- clean\n"])

    def test_a_mac_job_uses_only_caches_that_are_ready(self):
        source = (self.scripts / "mac-job.sh").read_text()
        caches = source[source.index('caches="npm pnpm"'):source.index("\ndone\n") + 6]
        mark = re.search(r"^mark_folder\(\) \(\n.*?^\)$", source, re.M | re.S).group()
        root, work = self.folder / "cache", self.folder / "work"
        root.mkdir()

        def start(repository):
            shutil.rmtree(work, ignore_errors=True)
            work.mkdir()
            script = f'set -euo pipefail\n{mark}\nrepo={repository} XYOPS_CACHE={root} work={work}\n{caches}\necho "$XYOPS_CACHE"'
            result = subprocess.run(["bash", "-c", script], capture_output=True, text=True, check=True)
            return Path(result.stdout.splitlines()[-1])

        root = root.resolve()
        for left in ((), (worker.READY,), (worker.READY, worker.OWNER)):  # By a stop while making it.
            (root / "npm").mkdir()
            for name in left:
                (root / "npm" / name).touch()
            # A clean-up deletes one with an empty mark, perhaps right now. So this job does not use it and leaves it as it is.
            self.assertEqual(start("t3code"), root if len(left) < 2 else work / "cache")
            self.assertEqual(worker.is_ready(root / "npm"), len(left) < 2)
            self.assertTrue(worker.marked(root / "npm"))
            self.assertEqual(len(list((root / "npm").iterdir())), 2)
            shutil.rmtree(root / "npm")
        self.assertEqual(start("t3code"), root)
        self.assertEqual(sorted(path.name for path in root.iterdir()), ["npm", "pnpm"])
        os.utime(root / "npm", (1, 1))
        self.assertEqual(start("tracedecay"), root)
        self.assertGreater((root / "npm").stat().st_mtime, 1)
        self.assertEqual(len(list(root.iterdir())), 7)
        self.assertTrue(all(worker.marked(path) and worker.is_ready(path) for path in root.iterdir()))
        (root / "bazel-disk" / "ac").mkdir()
        (root / "bazel-disk" / worker.READY).unlink()  # A clean-up has begun to delete it.
        self.assertEqual(start("tracedecay"), work / "cache")
        self.assertEqual(start("t3code"), root)

    def test_two_mac_jobs_that_start_together_without_a_cache_both_start(self):
        """`t3ios` and `t3mobile` share `~/cache/t3code`. Each step of one can come between any two of the other."""
        source = (self.scripts / "mac-job.sh").read_text()
        caches = source[source.index('caches="npm pnpm"'):source.index("\ndone\n") + 6]
        mark = re.search(r"^mark_folder\(\) \(\n.*?^\)$", source, re.M | re.S).group()
        root = self.folder / "cache"
        for round in range(40):
            jobs = []
            for name in ("ios", "mobile"):
                work = self.folder / f"{name}{round}"
                work.mkdir()
                root.mkdir(exist_ok=True)
                script = f'set -euo pipefail\n{mark}\nrepo=t3code XYOPS_CACHE={root} work={work}\n{caches}\n[[ -d $XYOPS_CACHE ]]'
                jobs.append(subprocess.Popen(["bash", "-c", script], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True))
                time.sleep(round % 4 * 0.002)
            for job in jobs:
                output = job.communicate()[0]
                self.assertEqual(job.returncode, 0, output)
            self.assertEqual([path.name for path in root.iterdir() if not path.is_dir()], [])
            shutil.rmtree(root)
        work, root = self.folder / "work", root.resolve()
        work.mkdir()
        root.mkdir()
        other = 'mkdir() { command mkdir "$@" && [[ $1 != */cache/npm ]] || command rmdir "$1"; }'  # Right after this one has made it.
        script = f'set -euo pipefail\n{mark}\n{other}\nrepo=t3code XYOPS_CACHE={root} work={work}\n{caches}\necho "$XYOPS_CACHE"'
        result = subprocess.run(["bash", "-c", script], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        self.assertEqual((result.returncode, result.stdout.splitlines()[-1]), (0, str(work / "cache")), result.stdout)

    def restart_fseventsd(self, processes, used="20000.50M", size="86G", user=0, arguments=()):
        """Run xyops-restart-fseventsd on a Mac with a leak. `processes` maps each ID to its parent and its command."""
        source = (self.scripts / "xyops-restart-fseventsd").read_text()
        self.assertEqual(source.count("export PATH="), 1)
        (self.folder / "bin").mkdir(exist_ok=True)
        (self.folder / "processes").write_text("".join(f"{pid} {parent} {command}\n" for pid, (parent, command) in processes.items()))
        for name, body in {
            "id": f"echo {user}", "sysctl": f"echo 'total = 61440.00M  used = {used}  free = 1.00M'", "top": f"printf 'MEM\\n{size}\\n'",
            "killall": "echo restarted",
            "pgrep": f'[ "$1" != -x ] || {{ echo 77; exit; }}; grep -E -- "$2" {self.folder}/processes | cut -d" " -f1',
            "ps": f'for pid; do :; done; grep "^$pid " {self.folder}/processes | cut -d" " -f2-',
        }.items():
            (self.folder / "bin" / name).write_text(f"#!/bin/sh\n{body}\n")
            (self.folder / "bin" / name).chmod(0o755)
        script = source.replace("export PATH=", f"export PATH={self.folder}/bin:")
        result = subprocess.run(["bash", "-c", script, "bash", *arguments], capture_output=True, text=True)
        self.assertEqual((result.returncode, result.stderr), (2 if user or arguments else 0, ""))
        return "restarted" in result.stdout

    def test_fseventsd_restarts_beside_the_scheduled_clean_up_but_not_beside_a_job(self):
        launcher = "sudo -n -H -u xyops-ci /usr/local/libexec/xyops-mac-fleet"
        clean_up = {100: (1, "Python /Users/Apple/.local/share/xyops-fleet/fleet-worker.py"), 101: (100, launcher), 102: (101, launcher)}
        job = {200: (1, "Python /Users/Apple/xyops/temp/job.sh"), 201: (200, launcher)}
        self.assertTrue(self.restart_fseventsd({50: (1, "Finder")}))
        self.assertTrue(self.restart_fseventsd(clean_up))
        self.assertFalse(self.restart_fseventsd(job))
        self.assertFalse(self.restart_fseventsd({**clean_up, **job}))
        self.assertFalse(self.restart_fseventsd({**clean_up, 300: (1, "/Users/a/runner/bin/Runner.Worker spawnclient")}))

    def test_fseventsd_restarts_only_above_both_limits_and_only_for_root(self):
        idle = {50: (1, "Finder")}
        for options, restarts in (({"used": "16385.00M", "size": "8193M"}, True), ({"used": "16384.00M"}, False), ({"size": "8192M"}, False),
                                  ({"size": "900K"}, False), ({"user": 501}, False), ({"arguments": ["now"]}, False)):
            with self.subTest(options):
                self.assertEqual(self.restart_fseventsd(idle, **options), restarts)

    def test_a_step_named_after_a_branch_with_a_slash_runs(self):
        result = self.step("touch", str(self.folder / "ran"))
        self.assertEqual((result.returncode, result.stderr), (0, ""))
        self.assertTrue((self.folder / "ran").exists())

    def test_a_failed_step_named_after_a_branch_shows_its_log(self):
        result = self.step("sh", "-c", "echo conflict; exit 3")
        self.assertEqual(result.returncode, 1)
        self.assertIn("conflict", result.stdout)

    def test_bazel_does_not_inherit_the_engine_lock(self):
        source = (self.scripts / "t3-linux.sh").read_text()
        function = re.search(r"^  engine_bazel\(\) .*$", source, re.M).group()
        bazel = self.folder / "bazel"
        bazel.write_text('#!/bin/sh\nif (: >&9) 2>/dev/null; then echo inherited; else echo closed; fi\n')
        bazel.chmod(0o755)
        script = f'C=$1; PATH=$1:$PATH\n{function}\n( engine_bazel build ) 9>"$C/lock"'
        result = subprocess.run(["bash", "-c", script, "bash", self.folder], capture_output=True, text=True)
        self.assertEqual(result.stdout, "closed\n")

    def pressure(self, **readings):
        for name, (short, long) in readings.items():
            (self.folder / name).write_text(f"some avg10={short} avg60={long} avg300=99.00 total=1\n"
                                            "full avg10=98.00 avg60=98.00 avg300=98.00 total=1\n")
        return subprocess.run(["sh", self.scripts / "ci-pressure.sh", self.folder], capture_output=True, text=True)

    def test_pressure_is_the_worst_recent_wait_for_cpu_or_disk(self):
        self.assertEqual(self.pressure(cpu=("3.10", "4.20"), io=("9.00", "37.80")).stdout, "37.80\n")
        self.assertEqual(self.pressure(cpu=("41.50", "4.20"), io=("9.00", "7.80")).stdout, "41.50\n")

    def test_pressure_without_both_readings_reports_nothing(self):
        result = self.pressure(cpu=("3.10", "4.20"))
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")

    def admit(self, cpu, io=None, busy=0, **options):
        for name, reading in {"cpu": cpu, "io": io or cpu}.items():
            (self.folder / name).write_text(f"some avg10={reading} avg60=99.00 avg300=99.00 total=1\n")
        with patch.object(ci_admit, "busy", lambda: busy):
            return ci_admit.admit(self.folder / "turn", self.folder, **options)

    def test_jobs_start_one_after_the_other(self):
        self.assertLess(self.admit("3.00", settle=2), 1)
        self.assertGreater(self.admit("3.00", settle=0), 1)
        self.assertGreaterEqual(self.admit("38.00", io="3.00", patience=0.3), 0.3)

    def test_a_job_waits_for_room_but_not_forever(self):
        self.assertGreaterEqual(self.admit("45.00", patience=0.3), 0.3)
        self.assertGreaterEqual(self.admit("3.00", busy=75, patience=0.3), 0.3)

    def test_a_job_starts_as_soon_as_there_is_room(self):
        readings = iter([45.0, 45.0, 3.0])
        with patch.object(ci_admit, "pressure", lambda _: next(readings)), patch.object(ci_admit, "busy", lambda: 0):
            self.assertLess(ci_admit.admit(self.folder / "turn", self.folder, settle=0), 10)
        self.assertIsNone(next(readings, None))


if __name__ == "__main__":
    unittest.main()
