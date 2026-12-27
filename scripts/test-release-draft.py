#!/usr/bin/env python3
"""Run the release scripts against a local GitHub releases API.

The server keeps the rules that matter here: the lookup by tag and anonymous
readers never see drafts, an interrupted upload leaves a `starter` asset that
holds its name, and a public release is immutable unless a test turns that off.
"""

from __future__ import annotations

import hashlib
import http.server
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

SCRIPTS = Path(__file__).resolve().parent
REPO = "ScriptedAlchemy/tracedecay"
TAG = "v9.8.7-beta.1"
SOURCE = "a" * 40
MOVED = "b" * 40
TARGETS = [
    {"name": "linux", "runner": "ubuntu-latest", "target": "x86_64-linux", "archive": "tar.gz"},
    {"name": "windows", "runner": "windows-latest", "target": "x86_64-windows", "archive": "zip"},
]
DASHBOARD = ["tracedecay-dashboard.tgz", "tracedecay-dashboard.tgz.sha256", "tracedecay-dashboard.spdx.json"]
WRITE_TOKEN = "write"


class Handler(http.server.BaseHTTPRequestHandler):
    server: "FakeGitHub"

    def log_message(self, *_: Any) -> None:
        pass

    def reply(self, status: int, body: Any = None) -> None:
        content = b"" if body is None else json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Length", str(len(content)))
        self.end_headers()
        self.wfile.write(content)

    def handle_request(self) -> None:
        github = self.server
        url = urllib.parse.urlsplit(self.path)
        path = url.path.removeprefix(f"/repos/{REPO}")
        query = dict(urllib.parse.parse_qsl(url.query))
        writer = self.headers.get("Authorization") == f"Bearer {WRITE_TOKEN}"
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        if self.command != "GET":
            github.writes.append(f"{self.command} {path}")
            if not writer:
                return self.reply(403)
        if match := re.fullmatch(r"/git/ref/tags/(.+)", path):
            target = github.tags.get(match[1])
            return self.reply(200, {"object": target}) if target else self.reply(404)
        if match := re.fullmatch(r"/git/tags/(.+)", path):
            return self.reply(200, {"object": {"type": "commit", "sha": github.annotated[match[1]]}})
        visible = [release for release in github.releases if writer or not release["draft"]]
        if path == "/releases/latest":
            return self.reply(200, {"tag_name": github.latest}) if github.latest else self.reply(404)
        if path == "/releases":
            size, page = int(query["per_page"]), int(query["page"])
            return self.reply(200, visible[(page - 1) * size:page * size])
        if match := re.fullmatch(r"/releases/assets/(\d+)", path):
            for release in github.releases:
                for asset in release["assets"]:
                    if asset["id"] == int(match[1]):
                        if github.immutable and not release["draft"]:
                            return self.reply(422, {"message": "Cannot delete asset from an immutable release"})
                        release["assets"].remove(asset)
                        return self.reply(204)
            return self.reply(404)
        match = re.fullmatch(r"/releases/(\d+)(/assets)?", path)
        release = next((item for item in visible if match and item["id"] == int(match[1])), None)
        if release is None:
            return self.reply(404)
        if match[2]:
            return self.upload(release, query["name"], body)
        if self.command == "PATCH":
            changes = json.loads(body)
            github.latest = release["tag_name"] if changes.pop("make_latest") == "true" else github.latest
            release.update(changes, immutable=not changes["draft"])
        return self.reply(200, release)

    do_GET = do_POST = do_PATCH = do_DELETE = handle_request

    def upload(self, release: dict[str, Any], name: str, body: bytes) -> None:
        github = self.server
        if github.immutable and not release["draft"]:
            return self.reply(422, {"message": "Cannot upload assets to an immutable release"})
        if any(asset["name"] == name for asset in release["assets"]):
            return self.reply(422, {"errors": [{"code": "already_exists"}]})
        github.uploads += 1
        interrupted = github.uploads == github.interrupt_upload
        stored = body + b"!" if name == github.corrupt else body
        release["assets"].append({
            "id": 1000 + github.uploads, "name": name, "size": len(stored),
            "state": "starter" if interrupted else "uploaded",
            "digest": None if interrupted else "sha256:" + hashlib.sha256(stored).hexdigest(),
        })
        return self.reply(502 if interrupted else 201)


class FakeGitHub(http.server.ThreadingHTTPServer):
    def __init__(self) -> None:
        super().__init__(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server_port}"
        self.releases: list[dict[str, Any]] = []
        self.tags: dict[str, dict[str, str]] = {}
        self.annotated: dict[str, str] = {}
        self.writes: list[str] = []
        self.latest: str | None = None
        self.immutable = True
        self.uploads = 0
        self.interrupt_upload = 0
        self.corrupt: str | None = None

    def create_release(self, tag: str = TAG, **fields: Any) -> dict[str, Any]:
        """What Release Please does with `draft` and `force-tag-creation`."""
        self.tags.setdefault(tag, {"type": "commit", "sha": SOURCE})
        number = len(self.releases) + 1
        release = {
            "id": number, "tag_name": tag, "draft": True, "prerelease": True, "target_commitish": SOURCE,
            "upload_url": f"{self.url}/repos/{REPO}/releases/{number}/assets{{?name,label}}", "assets": [], **fields,
        }
        self.releases.insert(0, release)
        return release

    def public_tags(self) -> list[str]:
        with urllib.request.urlopen(f"{self.url}/repos/{REPO}/releases?per_page=100&page=1") as response:
            return [release["tag_name"] for release in json.load(response)]


class ReleaseDraftTests(unittest.TestCase):
    def setUp(self) -> None:
        self.github = FakeGitHub()
        threading.Thread(target=self.github.serve_forever, daemon=True).start()
        self.addCleanup(self.github.server_close)
        self.addCleanup(self.github.shutdown)
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        (self.root / "targets.json").write_text(json.dumps({"include": TARGETS}))

    def script(self, command: str, *arguments: str, profile: str = "beta", token: str = WRITE_TOKEN,
               source: str = SOURCE) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, str(SCRIPTS / "release-draft.py"), command, "--repo", REPO, "--tag", TAG,
             "--source-sha", source, "--profile", profile, *arguments],
            env={**os.environ, "GITHUB_API_URL": self.github.url, "GH_TOKEN": token, "NO_PROXY": "127.0.0.1"},
            capture_output=True, text=True, check=False)

    def plan(self, source: str = SOURCE) -> tuple[list[str], list[str]]:
        """The `validate` job: return the targets to build and the files to keep."""
        names = self.root / "names"
        state = self.script("state", "--asset-names", str(names), source=source)
        if state.returncode:
            raise RuntimeError(state.stderr)
        output = self.root / "output"
        output.unlink(missing_ok=True)
        planned = subprocess.run(
            [sys.executable, str(SCRIPTS / "plan-release-recovery.py"), "--manifest", str(self.root / "targets.json"),
             "--execution-manifest", str(self.root / "targets.json"), "--tag", TAG, "--profile", "beta",
             "--release-state", state.stdout.strip(), "--asset-names", str(names),
             "--retained-output", str(self.root / "retained"), "--github-output", str(output)],
            capture_output=True, text=True, check=False)
        if planned.returncode:
            raise RuntimeError(planned.stderr)
        values = dict(line.split("=", 1) for line in output.read_text().splitlines())
        builds = [target["name"] for target in json.loads(values["matrix"])["include"]]
        if values["dashboard_build_required"] == "true":
            builds.append("dashboard")
        return builds, (self.root / "retained").read_text().splitlines()

    def assemble(self, build: str, retained: list[str] = ()) -> list[str]:
        """The files of one run. Each run's builds differ, as real ones may."""
        directory = self.root / build
        directory.mkdir()
        stored = {asset["name"]: asset for asset in self.github.releases[0]["assets"]}
        names = [f"tracedecay-beta-{TAG}-{target['name']}.{suffix}" for target in TARGETS
                 for suffix in (target["archive"], "mcpb", "spdx.json")]
        files = []
        for name in [*names, *DASHBOARD, "install.sh", "SHA256SUMS"]:
            origin = build
            if name in retained:
                origin = next(earlier for earlier in ("first", "second") if "sha256:" + hashlib.sha256(
                    f"{name} from {earlier}".encode()).hexdigest() == stored[name]["digest"])
            (directory / name).write_text(f"{name} from {origin}")
            files.append(str(directory / name))
        return files

    def finish(self, files: list[str]) -> None:
        for command in ("upload", "publish"):
            result = self.script(command, "--files", *files)
            self.assertEqual(result.returncode, 0, result.stderr)

    def assert_refused(self, result: subprocess.CompletedProcess[str], reason: str) -> None:
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn(reason, result.stderr)

    def assert_public(self, files: list[str]) -> None:
        release = self.github.releases[0]
        self.assertFalse(release["draft"])
        self.assertEqual(
            {asset["name"]: (asset["state"], asset["digest"]) for asset in release["assets"]},
            {Path(file).name: ("uploaded", "sha256:" + hashlib.sha256(Path(file).read_bytes()).hexdigest())
             for file in files})

    def test_first_run_publishes_once_with_every_file(self) -> None:
        self.github.create_release()
        self.assertEqual(self.plan(), (["linux", "windows", "dashboard"], []))
        files = self.assemble("first")
        self.assertEqual(self.script("upload", "--files", *files).returncode, 0)
        self.assertEqual(self.github.public_tags(), [])
        result = self.script("publish", "--files", *files)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_public(files)
        self.assertEqual(self.github.public_tags(), [TAG])
        self.assertIsNone(self.github.latest)
        self.assertEqual([write for write in self.github.writes if write.startswith("PATCH")], ["PATCH /releases/1"])

    def test_failed_build_leaves_an_empty_draft_that_a_rerun_finishes(self) -> None:
        self.github.create_release()
        self.plan()
        # The publish job never starts, so nothing else happens.
        self.assertEqual((self.github.public_tags(), self.github.writes), ([], []))
        self.assertEqual(self.plan(), (["linux", "windows", "dashboard"], []))
        files = self.assemble("second")
        self.finish(files)
        self.assert_public(files)

    def test_partial_upload_stays_private_and_never_mixes_builds(self) -> None:
        self.github.create_release()
        # The second upload is the Linux MCPB, so the draft keeps a lone archive.
        self.github.interrupt_upload = 2
        first = self.assemble("first")
        self.assert_refused(self.script("upload", "--files", *first), "(502)")
        self.assertEqual(self.github.public_tags(), [])
        self.assert_refused(self.script("publish", "--files", *first), "draft release")
        builds, retained = self.plan()
        self.assertEqual((builds, retained), (["linux", "windows", "dashboard"], []))
        second = self.assemble("second", retained)
        self.finish(second)
        self.assert_public(second)

    def test_rerun_keeps_complete_targets_and_rebuilds_the_rest(self) -> None:
        self.github.create_release()
        self.github.interrupt_upload = 5
        self.assertEqual(self.script("upload", "--files", *self.assemble("first")).returncode, 1)
        builds, retained = self.plan()
        self.assertEqual(builds, ["windows", "dashboard"])
        self.assertEqual(retained, sorted(f"tracedecay-beta-{TAG}-linux.{suffix}" for suffix in ("tar.gz", "mcpb", "spdx.json")))
        second = self.assemble("second", retained)
        self.finish(second)
        self.assert_public(second)
        self.assertIn("from first", Path(second[0]).read_text())

    def test_rerun_after_a_complete_upload_only_publishes(self) -> None:
        self.github.create_release()
        first = self.assemble("first")
        self.assertEqual(self.script("upload", "--files", *first).returncode, 0)
        builds, retained = self.plan()
        self.assertEqual((builds, len(retained)), ([], 9))
        self.github.writes.clear()
        self.finish(first)
        self.assertEqual(self.github.writes, ["PATCH /releases/1"])

    def test_published_release_is_compared_and_never_changed(self) -> None:
        self.github.create_release()
        files = self.assemble("first")
        self.finish(files)
        self.github.writes.clear()
        self.assertEqual(self.plan()[0], [])
        self.finish(files)
        for command in ("upload", "publish"):
            self.assert_refused(self.script(command, "--files", *self.assemble(command)), "public release")
        self.assertEqual(self.github.writes, [])

    def test_public_release_without_files_is_final(self) -> None:
        # beta.142: public and empty.
        self.github.create_release(draft=False)
        with self.assertRaisesRegex(RuntimeError, "already public without .*ship the next version"):
            self.plan()
        self.assert_refused(self.script("upload", "--files", *self.assemble("first")), "public release")
        self.assertEqual(self.github.writes, [])

    def test_moved_or_missing_tag_stops_every_step(self) -> None:
        self.github.create_release()
        files = self.assemble("first")
        self.assertEqual(self.script("upload", "--files", *files).returncode, 0)
        self.github.writes.clear()
        self.github.tags[TAG] = {"type": "commit", "sha": MOVED}
        # Moved after the checkout, then before it.
        self.assert_refused(self.script("publish", "--files", *files), f"the tag for {TAG} points to {MOVED}")
        with self.assertRaisesRegex(RuntimeError, f"the release for {TAG} points to {SOURCE}"):
            self.plan(source=MOVED)
        del self.github.tags[TAG]
        self.assert_refused(self.script("publish", "--files", *files), "does not exist")
        self.assertEqual((self.github.writes, self.github.public_tags()), ([], []))

    def test_annotated_tag_resolves_to_its_commit(self) -> None:
        self.github.create_release()
        self.github.tags[TAG] = {"type": "tag", "sha": "c" * 40}
        self.github.annotated["c" * 40] = SOURCE
        self.assertEqual(self.plan()[0], ["linux", "windows", "dashboard"])

    def test_wrong_stored_bytes_are_not_published(self) -> None:
        self.github.create_release()
        files = self.assemble("first")
        self.github.corrupt = "SHA256SUMS"
        for command in ("upload", "publish"):
            self.assert_refused(self.script(command, "--files", *files), "differs from the verified files: SHA256SUMS")
        self.assertEqual(self.github.public_tags(), [])

    def test_unexpected_draft_file_stops_the_upload(self) -> None:
        release = self.github.create_release()
        release["assets"].append({"id": 5, "name": "other.zip", "size": 1, "state": "uploaded", "digest": "sha256:0"})
        self.assert_refused(self.script("upload", "--files", *self.assemble("first")), "unexpected files: other.zip")
        self.assertEqual(self.github.writes, [])

    def test_lookup_needs_one_visible_release_of_the_right_channel(self) -> None:
        names = ("--asset-names", str(self.root / "names"))
        self.github.create_release()
        for number in range(150):
            self.github.create_release(f"v9.8.6-beta.{number}", draft=False)
        self.assertEqual(self.script("state", *names).stdout, "draft\n")
        self.assert_refused(self.script("state", *names, token="read"), "needs contents: write")
        self.assert_refused(self.script("state", *names, profile="stable"), "belongs to the beta channel")
        self.github.create_release()
        self.assert_refused(self.script("state", *names), "2 releases use")

    def test_stable_release_becomes_latest(self) -> None:
        self.github.create_release(prerelease=False)
        files = self.assemble("first")
        for command in ("upload", "publish"):
            result = self.script(command, "--files", *files, profile="stable")
            self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.github.latest, TAG)

    def test_older_stable_retry_leaves_latest_alone(self) -> None:
        for latest, expected in (("v9.10.0", "v9.10.0"), ("v9.8.6", "v9.8.7")):
            with self.subTest(latest=latest):
                self.github.releases.clear()
                self.github.latest = latest
                self.github.create_release("v9.8.7", prerelease=False)
                files = self.assemble(latest)
                for command in ("upload", "publish"):
                    result = self.script(command, "--tag", "v9.8.7", "--files", *files, profile="stable")
                    self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.github.latest, expected)

    def test_companion_record_is_added_once_after_publication(self) -> None:
        self.github.create_release()
        files = self.assemble("first")
        record = self.root / "t3-companion.json"
        record.write_text("first record")
        attach = lambda path=record: self.script("attach", "--files", str(path))
        self.assert_refused(attach(), "still a draft")
        self.finish(files)
        self.github.immutable = False
        self.assert_refused(attach(Path(files[0])), "attach adds only t3-companion.json")
        self.assert_public(files)

        self.github.interrupt_upload = self.github.uploads + 1
        self.assert_refused(attach(), "(502)")
        self.assertEqual(attach().returncode, 0)
        self.assert_public([*files, str(record)])
        self.github.writes.clear()
        self.assertEqual(attach().returncode, 0)
        # A repeated standalone release accepts the record but still no other file.
        self.assertEqual(self.plan()[0], [])
        self.finish(files)
        record.write_text("other record")
        self.assert_refused(attach(), "already has a different t3-companion.json")
        self.assertEqual(self.github.writes, [])
        self.github.releases[0]["assets"].append(
            {"id": 5, "name": "other.zip", "size": 1, "state": "uploaded", "digest": "sha256:0"})
        self.assert_refused(self.script("publish", "--files", *files), "differs from the verified files: other.zip")
        with self.assertRaisesRegex(RuntimeError, "unexpected existing release assets: other.zip"):
            self.plan()

    def test_companion_record_in_a_draft_is_unexpected(self) -> None:
        release = self.github.create_release()
        release["assets"].append(
            {"id": 5, "name": "t3-companion.json", "size": 1, "state": "uploaded", "digest": "sha256:0"})
        with self.assertRaisesRegex(RuntimeError, "unexpected existing release assets: t3-companion.json"):
            self.plan()
        self.assert_refused(self.script("upload", "--files", *self.assemble("first")), "unexpected files: t3-companion.json")


if __name__ == "__main__":
    unittest.main()
