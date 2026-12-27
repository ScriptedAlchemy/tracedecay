#!/usr/bin/env python3
"""Test what the xyOps bridge starts and stops, with fake GitHub and xyOps answers."""

import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location("bridge", Path(__file__).with_name("bridge.py"))
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)


def pull(number, sha, user=bridge.OWNER_ID, repository=bridge.REPOSITORY, base="master"):
    return {"number": number, "user": {"id": user}, "base": {"ref": base},
            "head": {"sha": sha, "repo": repository and {"full_name": repository}}}


class Services:
    """GitHub and xyOps with just enough state to run whole turns."""

    def __init__(self):
        self.pulls, self.master, self.jobs, self.statuses, self.fail = [], "m1", {}, [], False

    def github(self, path, *_, **fields):
        if path.startswith("statuses/"):
            if self.fail:
                raise RuntimeError("GitHub is down")
            self.statuses.append((path[9:], fields["state"]))
            return {}
        return [self.pulls] if path.startswith("pulls") else {"sha": self.master}

    def xyops(self, call, body=None):
        if call.startswith("run_event"):
            key = f"j{len(self.jobs) + 1}"
            self.jobs[key] = {"final": False, "params": body["params"]}
            return {"id": key}
        if call.startswith("abort_job"):
            self.jobs[body["id"]].update(final=True, code="abort")
            return {}
        if call.split("=")[1] not in self.jobs:
            raise bridge.Missing(call)
        return {"job": self.jobs[call.split("=")[1]]}


class BridgeTests(unittest.TestCase):
    def setUp(self):
        self.services = Services()
        bridge.github, bridge.xyops = self.services.github, self.services.xyops
        bridge.print = lambda *_, **__: None
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.state = Path(folder.name) / "state.json"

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

    def test_a_push_stops_the_older_job_and_starts_one(self):
        self.services.pulls = [pull(1, "a")]
        self.turn()
        self.services.pulls = [pull(1, "b")]
        self.turn()
        self.turn()
        self.assertEqual(self.running(), ["m1", "b"])
        self.assertIn(("a", "error"), self.services.statuses)

    def test_closing_a_pull_request_stops_its_job(self):
        self.services.pulls = [pull(1, "a")]
        self.turn()
        self.services.pulls = []
        self.turn()
        self.assertEqual(self.running(), ["m1"])

    def test_merges_wait_for_the_job_on_master_and_only_the_newest_runs(self):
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


if __name__ == "__main__":
    unittest.main()
