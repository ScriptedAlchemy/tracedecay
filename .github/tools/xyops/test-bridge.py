#!/usr/bin/env python3
"""Test what the xyOps bridge starts and stops, with fake GitHub and xyOps answers."""

import importlib.util
import json
import os
import re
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
spec = importlib.util.spec_from_file_location("mac_workspaces", Path(__file__).with_name("mac-workspaces.py"))
mac_workspaces = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mac_workspaces)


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

    def test_a_linked_retry_folder_is_left_alone(self):
        other = self.state.parent / "other"
        other.mkdir()
        (other / "file").touch()
        (self.state.parent / "retry").symlink_to(other)
        self.turn()
        self.assertTrue((other / "file").exists())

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


class MacWorkspaceTests(unittest.TestCase):
    def test_reclaim_only_confirmed_finished_mac_jobs_after_the_exit_trap(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            services = Services()
            finished = dict(event="tdmac", state="complete", final=True, code="abort", completed=100)
            for key, changes in {
                "j1": {}, "j2": {"state": "active", "final": False}, "j3": {"completed": 295},
                "j4": {"event": "t3linux"}, "j5": {"event": "t3ios"}, "j6": {"id": "j1"},
                "j7": {"event": "t3mobile", "code": 1},
            }.items():
                services.jobs[key] = {**finished, "id": key, **changes}
            # j8 is missing from xyOps. A missing job is not proof of termination.
            for key in [*services.jobs, "j8"]:
                (root / f"{key}.aB123456").mkdir()
            with patch.object(bridge, "xyops", services.xyops), patch.object(bridge.time, "time", return_value=300), \
                    patch.object(bridge, "mac_workspaces", lambda names: mac_workspaces.workspaces(root, names)):
                bridge.reclaim_mac_workspaces()
            self.assertEqual({p.stem for p in root.iterdir()}, {"j2", "j3", "j4", "j6", "j8"})

    def test_follows_neither_links_nor_a_replacement_and_rechecks_live_processes(self):
        with tempfile.TemporaryDirectory() as folder:
            base = Path(folder).resolve()
            root = base / "jobs"
            root.mkdir()
            cache = base / "cache"
            cache.write_text("shared")
            work = root / "j123.abcdefgh"
            work.mkdir()
            (work / "link").symlink_to(cache)
            (work / "compiled").write_text("artifact")
            work.chmod(0o555)
            (root / "j999.abcdefgh").symlink_to(base, target_is_directory=True)
            (root / "unrelated").mkdir()
            names = mac_workspaces.workspaces(root, [])
            self.assertEqual(names, [work.name])
            replacement = root / "j123.ijklmnop"
            replacement.mkdir()
            with subprocess.Popen([sys.executable, "-c", "input()", str(work)], stdin=subprocess.PIPE) as child:
                try:
                    self.assertEqual(mac_workspaces.workspaces(root, names), [])
                finally:
                    child.communicate(b"done\n", timeout=5)
            self.assertEqual(mac_workspaces.workspaces(root, names), names)
            self.assertFalse(work.exists())
            self.assertTrue(replacement.is_dir())
            self.assertEqual(cache.read_text(), "shared")
            self.assertEqual(mac_workspaces.workspaces(root, names), [])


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
        self.posts, self.edits, self.denied = [], [], ()
        self.knows_revisions = True
        test = self

        class Conductor(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def answer(self, body):
                data = json.dumps(body).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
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
                    test.event.update(body, revision=test.event["revision"] + 1)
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

    def start(self, script, body):
        """Start a job script up to the point where it has made its folders, and then run `body`."""
        source = (self.scripts / script).read_text()
        opening = re.search(r"^# Delete a path if .*?^trap cleanup EXIT\n", source, re.M | re.S).group()
        self.assertEqual(opening.count("/dev/shm"), 3)
        opening = opening.replace("/dev/shm", str(self.folder / "shm"))
        for name in ("shm", "tmp", "pr-checks"):
            (self.folder / name).mkdir(exist_ok=True)
        job = subprocess.Popen(["bash", "-c", f'set -euo pipefail\n{opening}echo "${{scratch:-${{W:-}}}}"; echo "$package_tmp"\n{body}'],
                               env={**os.environ, "TMPDIR": str(self.folder / "tmp"), "HOME": str(self.folder), "JOB_ID": "jabc123"},
                               stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.addCleanup(job.communicate)
        return job, [Path(job.stdout.readline().strip()) for _ in range(2)]

    def finish(self, script):
        job, folders = self.start(script, "")
        _, errors = job.communicate()
        self.assertEqual((job.returncode, errors), (0, ""))
        self.assertEqual([folder.exists() for folder in folders], [False, False])

    @unittest.skipUnless(sys.platform == "linux", "these scripts run on Linux")
    def test_a_job_removes_what_killed_jobs_left_and_nothing_else(self):
        def old(*paths):
            for path in paths:
                os.utime(path, (time.time() - 13 * 3600,) * 2, follow_symlinks=False)

        outside = self.outside()
        for script, place, name in (("linux-ci.sh", "tmp", "tdlinuxci.abcdefg"), ("td-pr-checks.sh", "pr-checks", "jabc123.abcde")):
            with self.subTest(script):
                job, folders = self.start(script, 'read -r _')
                (folders[0] / "read-only" / "deep").mkdir(parents=True)
                (folders[0] / "read-only" / "link").symlink_to(outside)
                (folders[0] / "read-only").chmod(0o500)
                place = self.folder / place
                file, link = place / f"{name}1", place / f"{name}2"
                file.write_text("a file with such a name")
                link.symlink_to(outside)
                others = [place / "notes.md", place / "tdlinux-notes", place / "my.folder"]
                for other in others:
                    other.mkdir()
                old(*folders, file, link, *others)
                self.finish(script)
                self.assertEqual([folder.exists() for folder in folders], [True, True], "A job that still runs keeps its folders")

                job.kill()
                job.wait()
                with subprocess.Popen([sys.executable, "-c", "input()"], cwd=folders[0], stdin=subprocess.PIPE) as orphan:
                    while os.readlink(f"/proc/{orphan.pid}/cwd") != str(folders[0].resolve()):
                        time.sleep(0.01)
                    self.finish(script)
                    self.assertEqual([folder.exists() for folder in folders], [True, False], "A process still works there")
                    orphan.communicate(b"\n")
                old(folders[0])
                self.finish(script)
                self.assertFalse(folders[0].exists())
                self.assertTrue(all(path.exists() for path in (file, link, *others)))
                self.assert_intact(outside)

    def test_the_scripts_delete_only_inside_their_folders(self):
        outside = self.outside()
        root = self.folder / "root"
        for script in ("linux-ci.sh", "td-pr-checks.sh"):
            source = (self.scripts / script).read_text()
            function = re.search(r"^delete_tree\(\) \{\n.*?^\}\n", source, re.M | re.S).group()

            def delete(path):
                return subprocess.run(["bash", "-c", f'set -euo pipefail\n{function}delete_tree "$1" "$2"', "bash", root, path],
                                      capture_output=True, text=True).returncode

            (root / "base" / "read-only").mkdir(parents=True)
            os.link(outside / "file", root / "base" / "read-only" / "file")
            (root / "base" / "read-only").chmod(0o500)
            (root / "link").symlink_to(outside)
            self.assertEqual([delete(path) for path in (root / "base", root / "link", root / "missing")], [0, 0, 0])
            self.assertEqual(list(root.iterdir()), [])
            (root / "link").symlink_to(outside)
            for path in (outside, root / "link" / "file", root, root / "..", self.folder / "missing" / "file"):
                self.assertNotEqual(delete(path), 0, path)
            self.assert_intact(outside)
            (root / "link").unlink()

    @unittest.skipUnless(sys.platform == "linux", "these scripts run on Linux")
    def test_a_linked_bazel_base_is_replaced_and_its_target_stays(self):
        outside = self.outside()
        bases = self.folder / "cache" / "bazel-bases"
        bases.mkdir(parents=True)
        for script in ("linux-ci.sh", "td-pr-checks.sh"):
            source = (self.scripts / script).read_text()
            functions = "".join(re.search(rf"^{name}\(\) \{{\n.*?^\}}\n", source, re.M | re.S).group()
                                for name in ("delete_tree", "warm_bazel_base"))
            (bases / "pool-1").symlink_to(outside)
            (bases / "pool-1.created").touch()
            result = subprocess.run(["bash", "-c", f'set -euo pipefail\n{functions}warm_bazel_base pool 1 none; echo "$BAZEL_BASE"'],
                                    env={**os.environ, "HOME": str(self.folder)}, capture_output=True, text=True)
            self.assertEqual(result.stdout.splitlines()[-1], str(bases / "pool-1"), result.stderr)
            self.assertFalse((bases / "pool-1").is_symlink())
            self.assert_intact(outside)

    def restart_fseventsd(self, processes):
        """Run xyops-restart-fseventsd on a Mac with a leak. `processes` maps each ID to its parent and its command."""
        source = (self.scripts / "xyops-restart-fseventsd").read_text()
        self.assertEqual(source.count("export PATH="), 1)
        (self.folder / "bin").mkdir(exist_ok=True)
        (self.folder / "processes").write_text("".join(f"{pid} {parent} {command}\n" for pid, (parent, command) in processes.items()))
        for name, body in {
            "id": "echo 0", "sysctl": "echo 'total = 61440.00M  used = 20000.50M  free = 1.00M'", "top": "printf 'MEM\\n86G\\n'",
            "killall": "echo restarted",
            "pgrep": f'[ "$1" != -x ] || {{ echo 77; exit; }}; grep -E -- "$2" {self.folder}/processes | cut -d" " -f1',
            "ps": f'for pid; do :; done; grep "^$pid " {self.folder}/processes | cut -d" " -f2-',
        }.items():
            (self.folder / "bin" / name).write_text(f"#!/bin/sh\n{body}\n")
            (self.folder / "bin" / name).chmod(0o755)
        script = source.replace("export PATH=", f"export PATH={self.folder}/bin:")
        result = subprocess.run(["bash", "-c", script], capture_output=True, text=True)
        self.assertEqual((result.returncode, result.stderr), (0, ""))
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
