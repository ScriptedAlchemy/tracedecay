#!/usr/bin/env python3
"""Exercise source, authority and artifact substitution at the release boundary."""

from __future__ import annotations

import copy
import importlib.util
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("sdk_publish_policy", ROOT / "scripts/check-sdk-publish-workflow.py")
assert SPEC is not None and SPEC.loader is not None
CHECKER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(CHECKER)


class SdkPublishBoundaryTests(unittest.TestCase):
    def setUp(self) -> None:
        self.workflow = yaml.safe_load((ROOT / ".github/workflows/release.yml").read_text())
        self.build = self.workflow["jobs"]["build-typescript"]
        self.publish = self.workflow["jobs"]["publish-typescript"]
        CHECKER.REPOSITORY_ROOT = ROOT

    def assert_rejected(self, reason: str) -> None:
        with self.assertRaisesRegex(ValueError, reason):
            CHECKER.validate(self.workflow)

    def test_current_release_has_an_isolated_immutable_handoff(self) -> None:
        CHECKER.validate(self.workflow)

    def test_build_requires_successful_source_validation(self) -> None:
        self.build["if"] = "always() && " + CHECKER.REPO_GUARD
        self.assert_rejected("successful dependencies")
        self.build["if"] = CHECKER.REPO_GUARD
        self.build["needs"] = []
        self.assert_rejected("depend on source validation")

    def test_command_refactoring_does_not_require_a_policy_inventory_update(self) -> None:
        for step in self.build["steps"]:
            if "run" in step:
                step["run"] = "./scripts/check-and-pack-sdk.sh"
        CHECKER.validate(self.workflow)

    def test_npm_pack_object_output_yields_the_package_filename(self) -> None:
        pack_output = json.dumps({
            "@tracedecay/sdk": {
                "id": "@tracedecay/sdk@0.15.0",
                "filename": "tracedecay-sdk-0.15.0.tgz",
            },
        })
        result = subprocess.run(
            [sys.executable, str(ROOT / "scripts/extract-npm-pack-filename.py")],
            input=pack_output,
            text=True,
            capture_output=True,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), "tracedecay-sdk-0.15.0.tgz")

    def test_dispatch_requires_an_explicit_string_release_tag(self) -> None:
        triggers = self.workflow.get("on", self.workflow.get(True))
        inputs = triggers["workflow_dispatch"]["inputs"]
        original = inputs.pop("release_tag")
        self.assert_rejected("require a string release_tag")
        for field, value in (("required", False), ("type", "boolean")):
            with self.subTest(field=field):
                inputs["release_tag"] = {**original, field: value}
                self.assert_rejected("require a string release_tag")
        inputs["release_tag"] = original
        inputs["reason"] = {"description": "Recovery reason", "type": "string", "required": False}
        CHECKER.validate(self.workflow)

    def test_validated_checkout_must_occupy_the_build_workspace(self) -> None:
        checkout = self.build["steps"][0]["with"]
        checkout["path"] = "validated-source"
        self.assert_rejected("workspace root")
        checkout["path"] = "./"
        checkout["fetch-depth"] = 0
        CHECKER.validate(self.workflow)

    def test_build_cannot_substitute_mutable_source_or_repository(self) -> None:
        checkout = self.build["steps"][0]["with"]
        checkout["ref"] = "master"
        self.assert_rejected("validated source SHA")
        checkout["ref"] = CHECKER.SOURCE_SHA_REF
        checkout["repository"] = "other/repository"
        self.assert_rejected("validated source SHA")

    def test_build_cannot_retain_credentials_or_publish_authority(self) -> None:
        self.build["steps"][0]["with"]["persist-credentials"] = True
        self.assert_rejected("without persisted credentials")
        self.build["steps"][0]["with"]["persist-credentials"] = False
        self.build["env"] = {"CREDENTIAL": "${{ secrets.REPOSITORY_TOKEN }}"}
        self.assert_rejected("repository credentials")
        del self.build["env"]
        self.build["permissions"]["id-token"] = "write"
        self.assert_rejected("read-only permissions")

    def test_publish_requires_protected_environment_and_successful_gates(self) -> None:
        for field, value, reason in (
            ("environment", "unprotected", "protected npm-tracedecay-sdk"),
            ("needs", ["build-typescript"], "release publication"),
            ("continue-on-error", True, "successful dependencies"),
            ("if", "always()", "owning repository"),
            ("permissions", {"contents": "write", "id-token": "write"}, "grant only"),
        ):
            with self.subTest(field=field):
                original = copy.deepcopy(self.publish)
                self.publish[field] = value
                self.assert_rejected(reason)
                self.publish.clear()
                self.publish.update(original)

    def test_token_authentication_cannot_shadow_oidc(self) -> None:
        for variable in ("NODE_AUTH_TOKEN", "NPM_TOKEN"):
            self.publish["env"] = {variable: "credential"}
            self.assert_rejected("tokenless")
        del self.publish["env"]
        self.publish["steps"].insert(1, {"uses": "actions/setup-node@" + "a" * 40,
                                         "with": {"registry-url": "https://registry.npmjs.org"}})
        self.assert_rejected("registry token")

    def test_publish_cannot_install_or_check_out_executable_sources(self) -> None:
        self.publish["steps"].insert(1, {"run": "npm install extra-code"})
        self.assert_rejected("install executable")
        self.publish["steps"].pop(1)
        self.publish["steps"].append({"uses": "other/action@" + "a" * 40})
        self.assert_rejected("may only download")
        self.publish["steps"].pop()
        self.publish["steps"].append({"uses": "actions/checkout@" + "a" * 40})
        self.assert_rejected("publishing scripts from the workflow revision")
        self.publish["steps"].pop()
        checkout = self.publish["steps"][0]["with"]
        for field, value in (("ref", "master"), ("repository", "other/repository"), ("persist-credentials", True)):
            original = dict(checkout)
            checkout[field] = value
            self.assert_rejected("publishing scripts from the workflow revision")
            checkout.clear()
            checkout.update(original)

    def test_every_npm_publisher_follows_the_same_rules(self) -> None:
        workflows = {path.name: yaml.safe_load(path.read_text())
                     for path in (ROOT / ".github/workflows").glob("*.yml")}
        CHECKER.check_sole_publishers(workflows)
        for file, (name, environment, _, _) in CHECKER.PUBLISHERS.items():
            changed = copy.deepcopy(workflows)
            changed[file]["jobs"][name]["environment"] = "unprotected"
            with self.assertRaisesRegex(ValueError, f"protected {environment} environment"):
                CHECKER.check_sole_publishers(changed)
            changed = copy.deepcopy(workflows)
            changed[file]["jobs"][name]["timeout-minutes"] = CHECKER.required_minutes() - 1
            with self.assertRaisesRegex(ValueError, "npm can take long to show a package"):
                CHECKER.check_sole_publishers(changed)
        rogue = copy.deepcopy(workflows)
        rogue["ci.yml"]["jobs"]["gates"]["steps"].append({"uses": CHECKER.PUBLISH_ACTION})
        with self.assertRaisesRegex(ValueError, "ci.yml job gates may not publish to npm"):
            CHECKER.check_sole_publishers(rogue)

    def test_every_npm_publisher_queues_its_package_family(self) -> None:
        workflows = {path.name: yaml.safe_load(path.read_text())
                     for path in (ROOT / ".github/workflows").glob("*.yml")}
        for file, (name, _, _, queue) in CHECKER.PUBLISHERS.items():
            with self.subTest(file=file, change="removed"):
                changed = copy.deepcopy(workflows)
                del changed[file]["jobs"][name]["concurrency"]
                with self.assertRaisesRegex(ValueError, f"its own {queue} group with queue: max"):
                    CHECKER.check_sole_publishers(changed)
            with self.subTest(file=file, change="cancels"):
                changed = copy.deepcopy(workflows)
                changed[file]["jobs"][name]["concurrency"]["cancel-in-progress"] = True
                with self.assertRaisesRegex(ValueError, f"its own {queue} group with queue: max"):
                    CHECKER.check_sole_publishers(changed)
            with self.subTest(file=file, change="shared"):
                changed = copy.deepcopy(workflows)
                changed[file]["jobs"][name]["concurrency"]["group"] = "npm-publish-shared"
                with self.assertRaisesRegex(ValueError, f"its own {queue} group with queue: max"):
                    CHECKER.check_sole_publishers(changed)

    def test_substituted_artifact_id_and_cross_run_sources_are_rejected(self) -> None:
        download = CHECKER.actions(self.publish["steps"], "actions/download-artifact")[0]["with"]
        original = copy.deepcopy(download)
        for field, value in (("artifact-ids", "1234"), ("name", "npm-tarball"),
                             ("run-id", "1234"), ("repository", "other/repository"),
                             ("digest-mismatch", "warn")):
            with self.subTest(field=field):
                download[field] = value
                self.assert_rejected("this build's artifact ID")
                download.clear()
                download.update(original)
        self.build["outputs"]["artifact_id"] = "1234"
        self.assert_rejected("immutable upload artifact ID")

    def test_artifact_upload_and_download_cannot_ignore_failure(self) -> None:
        for job, action in ((self.build, "actions/upload-artifact"),
                            (self.publish, "actions/download-artifact")):
            step = CHECKER.actions(job["steps"], action)[0]
            step["continue-on-error"] = True
            self.assert_rejected("handoff must propagate failure")
            del step["continue-on-error"]

    def test_nested_local_actions_cannot_replace_source_or_float_a_pin(self) -> None:
        with tempfile.TemporaryDirectory() as scratch:
            CHECKER.REPOSITORY_ROOT = Path(scratch)
            helper = CHECKER.REPOSITORY_ROOT / ".github/actions/helper/action.yml"
            helper.parent.mkdir(parents=True)
            for uses in ("actions/setup-node@v7", "./.github/actions/helper"):
                helper.write_text(yaml.safe_dump({"runs": {"using": "composite", "steps": [{"uses": uses}]}}))
                with self.assertRaisesRegex(ValueError, "pinned|recursive"):
                    CHECKER.reviewed_steps([{"uses": "./.github/actions/helper"}])
        CHECKER.REPOSITORY_ROOT = ROOT
        self.build["steps"].append(copy.deepcopy(self.build["steps"][0]))
        self.assert_rejected("first and only check out")

    def test_nested_composite_inputs_keep_the_sdk_build_uncredentialed(self) -> None:
        with tempfile.TemporaryDirectory() as scratch:
            CHECKER.REPOSITORY_ROOT = Path(scratch)
            path = ".github/actions/cache/save"
            action = Path(scratch) / path / "action.yml"
            action.parent.mkdir(parents=True)
            nested = {"uses": "actions/cache/save@" + "a" * 40}
            definition = {
                "inputs": {"download-token": {"default": ""}},
                "runs": {"using": "composite", "steps": [nested]},
            }
            action.write_text(yaml.safe_dump(definition))
            self.assertEqual(CHECKER.reviewed_steps([{"uses": "./" + path}]), [nested])
            definition["inputs"]["download-token"]["default"] = "${{ github.token }}"
            action.write_text(yaml.safe_dump(definition))
            with self.assertRaisesRegex(ValueError, "repository credentials"):
                CHECKER.reviewed_steps([{"uses": "./" + path}])


if __name__ == "__main__":
    unittest.main()
