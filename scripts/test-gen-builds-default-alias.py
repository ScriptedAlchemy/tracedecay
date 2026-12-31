#!/usr/bin/env python3
from __future__ import annotations

import ast
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from dataclasses import replace
from pathlib import Path
from unittest import mock

from python.runfiles import runfiles


SCRIPT = Path(__file__).resolve().parent / "bazel" / "gen_builds.py"
MEMBER = "tracedecay-code-extraction"


def load_gen_builds():
    spec = importlib.util.spec_from_file_location("gen_builds", SCRIPT)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def member_row(name, features="", root="/workspace"):
    return f"{name} v0.1.0 ({root}/crates/{name})|{features}"


def member_rows(root="/workspace"):
    """The library member's resolved closure."""
    return [member_row(MEMBER, root=root)]


def write_workspace(root):
    (root / "Cargo.toml").write_text("[profile.dev]\n")
    (root / "Cargo.lock").write_text("package = []\n")
    for name in (".bazelrc", "BUILD.bazel", "scripts/BUILD.bazel"):
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("# handwritten\n")


def member_package(root):
    """A library member as `cargo metadata` reports it."""
    directory = root / "crates" / MEMBER
    (directory / "src").mkdir(parents=True)
    (directory / "src/lib.rs").write_text("pub fn present() {}\n")
    (directory / "Cargo.toml").write_text(
        f'[package]\nname = "{MEMBER}"\nversion = "0.1.0"\n'
    )
    return {
        "name": MEMBER, "version": "0.1.0", "edition": "2024",
        "manifest_path": str(directory / "Cargo.toml"),
        "dependencies": [], "features": {},
        "targets": [{
            "name": MEMBER, "kind": ["lib"], "crate_types": ["lib"],
            "edition": "2024", "test": False, "src_path": str(directory / "src/lib.rs"),
        }],
    }


class FeatureResolutionTests(unittest.TestCase):
    def setUp(self) -> None:
        self.gen = load_gen_builds()

    def resolve(self, output, package=MEMBER, edges="normal,build", features=()):
        query = mock.Mock(spec=self.gen.CargoQuery)
        query.run.return_value = output
        return self.gen.feature_map(query, package, edges, features)

    def test_clean_graph_projects_members_and_unions_repeated_rows(self) -> None:
        output = "\n".join([
            member_row(MEMBER),
            member_row("tracedecay-code-extraction", "lite"),
            "serde v1.0.0|default,derive",
            "syn v2.0.0 (registry `alternate`)|full",
            "git-dep v1.2.3-beta.1+build (https://example.invalid/crates/git-dep?rev=main#01234567)|std",
            "path-dep v0.2.0 (/vendor/path-dep)|",
            "derive-dep v1.0.0 (proc-macro)|",
            "git-derive v1.0.0 (proc-macro) (file:///vendor/crates/git-derive#01234567)|derive",
            "path-derive v1.0.0 (proc-macro) (/vendor/path-derive)|derive",
            "registry-derive v1.0.0 (proc-macro) (registry `https://example.invalid/crates/index`)|derive",
            "tracedecay-macros v0.1.0 (proc-macro) (/workspace/crates/tracedecay-macros)|expand",
            member_row("tracedecay-code-extraction", "medium,full") + " (*)",
            "tracedecay-empty v0.1.0 (/workspace/crates/tracedecay-empty)| (*)",
            "",
        ])
        self.assertEqual(self.resolve(output), {
            MEMBER: set(),
            "tracedecay-code-extraction": {"lite", "medium", "full"},
            "tracedecay-macros": {"expand"},
            "tracedecay-empty": set(),
        })

    def test_every_context_keeps_transport_features(self) -> None:
        runtime = "tracedecay-rusqlite-runtime"
        output = "\n".join([
            member_row(runtime, "test-transport"),
            "external v1.0.0|test-transport (*)",
            "",
            member_row("member", "test-transport"),
            "",
        ])
        contexts = [
            (None, "normal,build,dev", (f"{runtime}/test-transport",)),
            (runtime, "normal,build,dev", ()),
            (runtime, "normal,build", ("test-transport",)),
            ("member", "normal,build", ()),
            (MEMBER, "normal,build", ()),
        ]
        for context in contexts:
            with self.subTest(context=context):
                self.assertEqual(self.resolve(output, *context), {
                    runtime: {"test-transport"},
                    "member": {"test-transport"},
                })

    def test_lean_context_preserves_empty_features_and_locked_request(self) -> None:
        output = member_row("tracedecay-code-extraction") + "\n"
        query = mock.Mock(spec=self.gen.CargoQuery)
        query.run.return_value = output
        self.assertEqual(self.gen.feature_map(
            query, "tracedecay-code-extraction", "normal,build", (self.gen.NO_DEFAULT_FEATURES,),
        ), {"tracedecay-code-extraction": set()})
        command = query.run.call_args.args[0]
        self.assertIn("--locked", command)
        self.assertIn("--no-default-features", command)
        self.assertNotIn("--features", command)

    def test_malformed_external_rows_after_a_member_are_rejected(self) -> None:
        for row in (
            "not a package row",
            "external v1.0.0",
            "external vgarbage|std",
            "external v1.0.0 (proc-macro) (/vendor/external|std",
            "external v1.0.0 (unknown source)|std",
            "external v1.0.0|std|test-transport",
            "external v1.0.0|std,,test-transport",
            "external v1.0.0|std,",
            "external v1.0.0|std (*) ,test-transport",
            "external v1.0.0|test-(*)transport",
            "external v1.0.0 (*)|std",
            "external v1.0.0|std (*) (*)",
        ):
            with self.subTest(row=row), self.assertRaises(ValueError):
                self.resolve(f"{member_row(MEMBER)}\n{row}\n")

    def test_native_paths_and_parentheses_remain_member_paths(self) -> None:
        for path in (
            "/workspace (local)/crates/member",
            "/workspace|local/crates/member",
            r"C:\workspace\crates\member",
            "C:/workspace/crates/member",
            r"\\server\workspace\crates\member",
        ):
            with self.subTest(path=path):
                self.assertEqual(self.resolve(
                    f"member v0.1.0 ({path})|production\n", "member",
                ), {"member": {"production"}})


class TestFeatureSelectionTests(unittest.TestCase):
    def setUp(self) -> None:
        self.gen = load_gen_builds()
        self.package = {
            "name": "tracedecay-code-extraction",
            "features": {"lite": [], "medium": [], "full": [], "test-helpers": []},
            "targets": [{
                "name": "extraction_suite", "kind": ["test"],
                "required-features": ["test-helpers"],
            }],
            "metadata": {"bazel": {"test_features": {"extraction_suite": {
                "default-features": False, "features": ["lite", "medium"],
            }}}},
        }

    def test_selected_suite_preserves_required_features_without_workspace_unification(self) -> None:
        selected = self.gen.test_feature_overrides(self.package)["extraction_suite"]
        self.assertEqual(selected, {"lite", "medium", "test-helpers", self.gen.NO_DEFAULT_FEATURES})
        key = (self.package["name"], "normal,build,dev", selected)
        shared = frozenset({"tracedecay-code-extraction/full"})
        self.assertEqual(self.gen.feature_resolution_context(key, shared), key)
        default = (self.package["name"], "normal,build,dev", frozenset())
        self.assertEqual(
            self.gen.feature_resolution_context(default, shared),
            (None, "normal,build,dev", shared),
        )
        query = mock.Mock(spec=self.gen.CargoQuery)
        query.run.return_value = "tracedecay-code-extraction v0.1.0 (/workspace/crates/tracedecay-code-extraction)|lite,medium,test-helpers\n"
        self.assertEqual(self.gen.feature_map(query, *key), {
            "tracedecay-code-extraction": {"lite", "medium", "test-helpers"},
        })
        command = query.run.call_args.args[0]
        self.assertIn("--no-default-features", command)
        self.assertNotIn("--workspace", command)
        self.assertEqual(command[command.index("--features") + 1], "lite,medium,test-helpers")

    def test_invalid_or_unknown_feature_profiles_fail_closed(self) -> None:
        invalid = [
            {"unknown_suite": {"default-features": False, "features": ["lite"]}},
            {"extraction_suite": {"default-features": True, "features": ["lite"]}},
            {"extraction_suite": {"default-features": False, "features": ["missing"]}},
            {"extraction_suite": {"default-features": False, "features": "lite"}},
            {"extraction_suite": {"features": ["lite"]}},
            {"extraction_suite": {"default-features": False, "features": [1]}},
            [],
        ]
        for configured in invalid:
            with self.subTest(configured=configured), self.assertRaises(ValueError):
                self.gen.test_feature_overrides(self.package | {
                    "metadata": {"bazel": {"test_features": configured}},
                })

    def test_same_named_binary_or_benchmark_keeps_its_own_required_features(self) -> None:
        overrides = self.gen.test_feature_overrides(self.package)
        for kind in ("bin", "bench", "example"):
            target = {"name": "extraction_suite", "kind": [kind], "required-features": ["full"]}
            with self.subTest(kind=kind):
                self.assertEqual(self.gen.target_requested_features(target, overrides), {"full"})
        self.assertEqual(
            self.gen.target_requested_features(self.package["targets"][0], overrides),
            overrides["extraction_suite"],
        )


class DeclarationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.gen = load_gen_builds()

    def test_invalid_declarations_fail_before_resolution_in_both_cli_modes(self) -> None:
        binary = {"name": "tool", "kind": ["bin"]}
        addon = {"name": "addon", "kind": ["cdylib"]}
        declarations = [
            [{"name": MEMBER, "targets": [binary]}],
            [{"name": MEMBER}, {"name": "other", "targets": [binary]}],
            [{"name": MEMBER, "targets": [addon]}],
        ]
        for arguments in ([], ["--check"]):
            for declaration in declarations:
                with self.subTest(arguments=arguments, packages=declaration):
                    query = mock.Mock(spec=self.gen.CargoQuery, workspace=Path("/unused"))
                    query.run.return_value = json.dumps({"packages": declaration})
                    with mock.patch.object(self.gen.CargoQuery, "from_bazel", return_value=query), \
                            mock.patch.object(sys, "argv", [str(SCRIPT), *arguments]):
                        with self.assertRaises(ValueError):
                            self.gen.main()
                    self.assertEqual(query.run.call_count, 1)
                    command = query.run.call_args.args[0]
                    self.assertEqual(command[0], "metadata")
                    self.assertIn("--locked", command)

    def test_valid_declaration_reaches_resolution_before_any_output_write(self) -> None:
        for arguments in ([], ["--check"]):
            with self.subTest(arguments=arguments), tempfile.TemporaryDirectory() as scratch:
                root = Path(scratch).resolve()
                product = root / "crates" / MEMBER
                product.mkdir(parents=True)
                build = product / "BUILD.bazel"
                build.write_text("existing output\n", encoding="utf-8")
                (root / "Cargo.toml").write_text("[profile.dev]\n", encoding="utf-8")
                metadata = json.dumps({"packages": [{
                    "name": MEMBER,
                    "manifest_path": str(product / "Cargo.toml"),
                    "dependencies": [],
                    "features": {},
                    "targets": [],
                }]})

                def cargo_output(command, **kwargs):
                    self.assertIn("--locked", command)
                    if command[0] == "metadata":
                        return metadata
                    self.assertEqual(command[0], "tree")
                    return member_row(MEMBER, root=root) + "\nexternal v1.0.0|std,,derive\n"

                query = mock.Mock(spec=self.gen.CargoQuery, workspace=root)
                query.run.side_effect = cargo_output
                with mock.patch.object(self.gen.CargoQuery, "from_bazel", return_value=query), \
                        mock.patch.object(sys, "argv", [str(SCRIPT), *arguments]):
                    with self.assertRaises(ValueError) as raised:
                        self.gen.main()
                self.assertIn("invalid feature list", str(raised.exception))
                self.assertEqual(build.read_text(encoding="utf-8"), "existing output\n")
                self.assertEqual(set(root.rglob("BUILD.bazel")), {build})


class OptionalDependencyTests(unittest.TestCase):
    def setUp(self):
        self.omitted = load_gen_builds().inactive_external_deps
        self.dep = {"name": "repo", "kind": None, "target": None, "rename": None,
                    "source": "registry", "optional": True}

    def test_only_inactive_normal_externals_are_removed(self):
        package = {
            "dependencies": [
                self.dep, dict(self.dep, name="member", source=None),
                dict(self.dep, name="required", optional=False),
            ],
            "features": {"live": ["dep:repo"], "full": ["repo/history"],
                         "weak": ["repo?/history"]},
        }
        self.assertEqual(self.omitted(package, set()), ("repo",))
        self.assertEqual(self.omitted(package, ("weak",)), ("repo",))
        self.assertEqual(self.omitted(package, frozenset({"live"})), ())
        self.assertEqual(self.omitted(package, {"full"}), ())

    def test_platform_selects_aliases_and_shared_names_remain_intact(self):
        for changes in ({"target": "cfg(unix)", "name": "libc"}, {"rename": "local"},
                        {"kind": "dev"}, {"kind": "build"}):
            with self.subTest(changes=changes):
                package = {"dependencies": [self.dep, dict(self.dep, **changes)], "features": {}}
                self.assertEqual(self.omitted(package, set()), ())


class BuildScriptFeatureTests(unittest.TestCase):
    def test_every_consumer_uses_its_resolved_build_script_features(self) -> None:
        gen = load_gen_builds()
        with tempfile.TemporaryDirectory() as scratch:
            root = Path(scratch).resolve()
            write_workspace(root)
            subject = root / "crates/subject"
            subject.mkdir(parents=True)
            (subject / "Cargo.toml").write_text(
                '[package]\nname = "subject"\nversion = "0.1.0"\n'
            )

            targets = []
            for name, kind, source, required in (
                ("subject", "lib", "src/lib.rs", []),
                ("build-script-build", "custom-build", "build.rs", []),
                ("extended", "example", "examples/extended.rs", ["extra"]),
                ("core_suite", "test", "tests/core.rs", []),
                ("profile_probe", "bench", "benches/profile.rs", ["extra"]),
            ):
                path = subject / source
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("fn main() {}\n")
                targets.append({
                    "name": name, "kind": [kind], "crate_types": [kind],
                    "edition": "2024", "test": True, "src_path": str(path),
                    "required-features": required,
                })
            package = {
                "name": "subject", "version": "0.1.0", "edition": "2024",
                "manifest_path": str(subject / "Cargo.toml"), "dependencies": [],
                "features": {
                    "default": ["common", "wide"], "common": [], "wide": [], "extra": [],
                },
                "metadata": {"bazel": {"test_features": {"core_suite": {
                    "default-features": False, "features": ["common"],
                }}}},
                "targets": targets,
            }
            default_features = {"default", "common", "wide"}
            query = mock.Mock(spec=gen.CargoQuery, workspace=root)

            def cargo_output(command):
                if command[0] == "metadata":
                    return json.dumps({"packages": [package]})
                self.assertEqual(command[0], "tree")
                features = set() if "--no-default-features" in command else set(default_features)
                if "--features" in command:
                    requested = command[command.index("--features") + 1].split(",")
                    features.update(feature.rsplit("/", 1)[-1] for feature in requested)
                return member_row("subject", ",".join(sorted(features)), root) + "\n"

            query.run.side_effect = cargo_output
            with mock.patch.object(gen.CargoQuery, "from_bazel", return_value=query), \
                    mock.patch.object(sys, "argv", [str(SCRIPT)]), \
                    redirect_stdout(io.StringIO()):
                gen.main()

            # Inspect the generator's rule attributes, not a spelling snapshot:
            # every example/library/test must receive its own feature set, and
            # equal feature sets must reuse the same script authority.
            def rules_of(build):
                rules = {}
                for statement in ast.parse(build.read_text()).body:
                    if not isinstance(statement, ast.Expr) or not isinstance(statement.value, ast.Call):
                        continue
                    call = statement.value
                    if not isinstance(call.func, ast.Name):
                        continue
                    attrs = {keyword.arg: keyword.value for keyword in call.keywords}
                    if "name" in attrs:
                        rules[ast.literal_eval(attrs["name"])] = (call.func.id, attrs)
                return rules

            rules = rules_of(subject / "BUILD.bazel")
            scripts = {
                name: frozenset(ast.literal_eval(attrs["crate_features"]))
                for name, (kind, attrs) in rules.items() if kind == "cargo_build_script"
            }
            self.assertEqual(scripts["build_script_build"], default_features)
            self.assertEqual(set(scripts.values()), {
                frozenset({"common"}), frozenset(default_features),
                frozenset(default_features | {"extra"}),
            })
            self.assertEqual(len(scripts), len(set(scripts.values())))
            self.assertTrue({"core_suite", "profile_probe", "extended", "unit_test"} <= rules.keys())
            for name, (kind, attrs) in rules.items():
                if kind not in {"rust_library", "rust_binary", "rust_test"}:
                    continue
                dependencies = attrs.get("deps")
                if dependencies is None:
                    _, inherited = rules[ast.literal_eval(attrs["crate"]).removeprefix(":")]
                    dependencies = inherited["deps"]
                script_labels = [
                    node.value.removeprefix(":") for node in ast.walk(dependencies)
                    if isinstance(node, ast.Constant) and isinstance(node.value, str)
                    and node.value.startswith(":build_script_build")
                ]
                with self.subTest(target=name):
                    self.assertEqual(len(script_labels), 1)
                    self.assertEqual(scripts[script_labels[0]], set(ast.literal_eval(attrs["crate_features"])))


class CargoAcquisitionTests(unittest.TestCase):
    def setUp(self) -> None:
        self.gen = load_gen_builds()
        scratch = tempfile.TemporaryDirectory(prefix="cargo query ", dir=os.environ["TEST_TMPDIR"])
        self.addCleanup(scratch.cleanup)
        root = Path(scratch.name).resolve()
        self.workspace = root / "workspace with spaces"
        self.workspace.mkdir()
        (self.workspace / "Cargo.toml").write_text("[workspace]\n", encoding="utf-8")
        files = runfiles.Create()
        self.assertIsNotNone(files)
        toolchain = files.Rlocation(os.environ["GEN_BUILDS_TOOLCHAIN"], source_repo="")
        self.assertIsNotNone(toolchain)
        (self.workspace / "rust-toolchain.toml").write_bytes(Path(toolchain).read_bytes())
        env = {
            key: value for key, value in os.environ.items()
            if not key.startswith(("CARGO", "RUSTC", "RUSTUP", "__CARGO_TEST"))
        }
        for variable, directory in (
            ("CARGO_HOME", "cargo home"),
            ("RUSTUP_HOME", "rustup home"),
            ("HOME", "home"),
        ):
            path = root / directory
            path.mkdir()
            env[variable] = str(path)
        env.update(
            BUILD_WORKSPACE_DIRECTORY=str(self.workspace),
            USERPROFILE=env["HOME"],
            PATH="",
        )
        environment = mock.patch.dict(os.environ, env, clear=True)
        environment.start()
        self.addCleanup(environment.stop)

    def test_declared_tools_load_acquisition_policy_with_origin(self) -> None:
        query = self.gen.CargoQuery.from_bazel()
        for key, value in (
            ("unstable.git", '"shallow-deps"'),
            ("net.git-fetch-with-cli", "true"),
        ):
            with self.subTest(key=key):
                output = query.run(["-Zunstable-options", "config", "get", key, "--show-origin"])
                setting, origin = output.strip().split(" # ", 1)
                self.assertEqual(setting, f"{key} = {value}")
                self.assertIn(str(query.policy), origin)
        self.assertNotIn("RUSTC_BOOTSTRAP", os.environ)
        self.assertNotIn("RUSTC", os.environ)

    def test_cargo_rejects_array_policy_and_unactivated_inspection(self) -> None:
        query = self.gen.CargoQuery.from_bazel()
        args = ["-Zunstable-options", "config", "get", "unstable.git", "--show-origin"]
        query.run(args)
        malformed = self.workspace / "invalid-acquisition.toml"
        malformed.write_text('[unstable]\ngit = ["shallow-deps"]\n', encoding="utf-8")
        with self.assertRaises(SystemExit) as raised:
            replace(query, policy=malformed).run(args)
        self.assertNotEqual(raised.exception.code, 0)
        unactivated = subprocess.run(
            [str(query.cargo), "--config", str(query.policy), *args],
            cwd=query.workspace,
            env=os.environ.copy(),
            capture_output=True,
            text=True,
            encoding="utf-8",
        )
        self.assertNotEqual(unactivated.returncode, 0)
        self.assertIn("nightly", unactivated.stderr.lower())

    def test_missing_declared_tool_and_version_mismatch_fail(self) -> None:
        with mock.patch.dict(os.environ, {"GEN_BUILDS_CARGO": ""}):
            with self.assertRaisesRegex(ValueError, "GEN_BUILDS_CARGO"):
                self.gen.CargoQuery.from_bazel()
        (self.workspace / "rust-toolchain.toml").write_text(
            '[toolchain]\nchannel = "0.0.0"\n', encoding="utf-8",
        )
        with self.assertRaisesRegex(ValueError, "must match rust-toolchain.toml"):
            self.gen.CargoQuery.from_bazel()

    def test_cli_requires_workspace_and_rejects_unknown_arguments(self) -> None:
        with mock.patch.dict(os.environ, {"BUILD_WORKSPACE_DIRECTORY": ""}):
            for args in ([], ["--check"]):
                with self.subTest(args=args), mock.patch.object(sys, "argv", [str(SCRIPT), *args]):
                    with self.assertRaisesRegex(ValueError, "bazel run //scripts:gen_builds"):
                        self.gen.main()
            with mock.patch.object(sys, "argv", [str(SCRIPT), "--unknown"]):
                with self.assertRaises(SystemExit) as raised:
                    self.gen.main()
                self.assertIn("usage:", raised.exception.code)


class ResolverProcessTests(unittest.TestCase):
    def test_stdout_remains_protocol_data(self) -> None:
        gen = load_gen_builds()
        diagnostics = io.StringIO()
        with tempfile.TemporaryDirectory() as scratch, redirect_stderr(diagnostics):
            output = gen.run([
                sys.executable, "-c", "print('package v1.0.0|std')",
            ], cwd=scratch)
        self.assertEqual(output, "package v1.0.0|std\n")
        self.assertTrue(diagnostics.getvalue())

    def test_nonzero_exit_remains_failure(self) -> None:
        gen = load_gen_builds()
        with tempfile.TemporaryDirectory() as scratch, redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit) as raised:
                gen.run([sys.executable, "-c", "raise SystemExit(23)"], cwd=scratch)
        self.assertEqual(raised.exception.code, 23)


class DefaultAliasNormalizationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.gen = load_gen_builds()

    def test_adds_default_when_implied_features_are_already_on(self) -> None:
        table = {
            "default": ["production"],
            "production": ["lite", "medium", "token-counting"],
            "lite": [],
            "medium": [],
            "token-counting": [],
        }
        feats = {"production", "lite", "medium", "token-counting"}
        self.assertEqual(
            self.gen.normalize_default_alias(feats, table),
            {"default", "production", "lite", "medium", "token-counting"},
        )

    def test_leaves_lean_sets_without_default(self) -> None:
        table = {
            "default": ["production"],
            "production": ["lite"],
            "lite": [],
        }
        self.assertEqual(self.gen.normalize_default_alias(set(), table), set())
        self.assertEqual(self.gen.normalize_default_alias({"lite"}, table), {"lite"})

    def test_empty_default_stays_off(self) -> None:
        table = {"default": []}
        self.assertEqual(
            self.gen.normalize_default_alias({"lite"}, table),
            {"lite"},
        )

    def test_preserves_default_dependency_edges(self) -> None:
        table = {
            "default": ["production", "dep:optional-dep", "other/feat"],
            "production": ["lite"],
            "lite": [],
        }
        self.assertEqual(
            self.gen.normalize_default_alias({"production", "lite"}, table),
            {"production", "lite"},
        )

    def test_collapses_local_alias_with_resolved_dependency_edges(self) -> None:
        table = {
            "default": ["production"],
            "production": ["dep:optional-dep", "other/feat"],
        }
        self.assertEqual(
            self.gen.normalize_default_alias({"production"}, table),
            {"default", "production"},
        )


class TestResourceOwnershipTests(unittest.TestCase):
    def test_suite_owns_its_inputs_and_explicit_shared_modules(self) -> None:
        gen = load_gen_builds()
        with tempfile.TemporaryDirectory() as scratch:
            root = Path(scratch).resolve()
            for name in ("owned/main.rs", "owned/input.json", "other/main.rs",
                         "common/mod.rs", "fixtures/sample.rs"):
                path = root / "tests" / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("fixture")
            package = {"manifest_path": str(root / "Cargo.toml")}
            target = {"src_path": str(root / "tests/owned/main.rs")}
            patterns = gen.test_resource_globs(package, target, (root / "tests/common",))
            # Match Bazel's recursive file globs, including files below each directory.
            inputs = {path.relative_to(root).as_posix() for pattern in patterns
                      for path in root.glob(pattern + "/*") if path.is_file()}
            self.assertIn("tests/owned/input.json", inputs)
            self.assertIn("tests/common/mod.rs", inputs)
            self.assertIn("tests/fixtures/sample.rs", inputs)
            self.assertNotIn("tests/other/main.rs", inputs)
            sources = {path for path, _ in gen.target_sources(target)}
            self.assertEqual(sources, {root / "tests/owned/main.rs"})



class SharedPackageOwnershipTests(unittest.TestCase):
    def test_generation_leaves_linked_foreign_build_files_untouched(self) -> None:
        gen = load_gen_builds()
        with tempfile.TemporaryDirectory() as scratch:
            parent = Path(scratch).resolve()
            root = parent / "workspace"
            root.mkdir()
            write_workspace(root)
            package = member_package(root)
            product = root / "crates" / MEMBER

            foreign = parent / "other-checkout"
            foreign.mkdir()
            foreign_build = foreign / "BUILD.bazel"
            original = (
                "# handwritten\n" + gen.GEN_BEGIN
                + '\nfilegroup(name = "owned_elsewhere", srcs = [])\n'
                + gen.GEN_END + "\n"
            )
            foreign_build.write_text(original)
            foreign_crate = parent / "other-crate"
            foreign_crate.mkdir()
            foreign_crate_build = foreign_crate / "BUILD.bazel"
            foreign_crate_build.write_text(gen.BANNER)
            (root / "bazel-workspace").symlink_to(foreign, target_is_directory=True)
            (root / "crates/linked").symlink_to(foreign_crate, target_is_directory=True)
            (root / "linked-file").mkdir()
            (root / "linked-file/BUILD.bazel").symlink_to(foreign_build)
            obsolete = root / "obsolete/BUILD.bazel"
            obsolete.parent.mkdir()
            obsolete.write_text(gen.BANNER)

            query = mock.Mock(spec=gen.CargoQuery, workspace=root)

            def cargo_output(command):
                if command[0] == "metadata":
                    return json.dumps({"packages": [package]})
                self.assertEqual(command[0], "tree")
                return "\n".join(member_rows(root)) + "\n"

            query.run.side_effect = cargo_output
            with mock.patch.object(gen.CargoQuery, "from_bazel", return_value=query), \
                    redirect_stdout(io.StringIO()):
                for arguments in ([], ["--check"]):
                    with self.subTest(arguments=arguments), \
                            mock.patch.object(sys, "argv", [str(SCRIPT), *arguments]):
                        gen.main()
                        self.assertEqual(foreign_build.read_text(), original)
                        self.assertEqual(foreign_crate_build.read_text(), gen.BANNER)
                        self.assertTrue((root / "linked-file/BUILD.bazel").is_symlink())
                        self.assertFalse(obsolete.exists())
            self.assertTrue((product / "BUILD.bazel").is_file())
    def test_nested_package_owns_embedded_fixture(self) -> None:
        gen = load_gen_builds()
        with tempfile.TemporaryDirectory() as scratch:
            root = Path(scratch)
            package = root / "evals/agent_adoption"
            package.mkdir(parents=True)
            (root / "evals/BUILD.bazel").write_text("# generated parent")
            for build_name in ("BUILD.bazel", "BUILD"):
                build = package / build_name
                build.write_text("# handwritten package")
                self.assertEqual(
                    gen.owner_pkg(Path("evals/agent_adoption/fixture/Cargo.lock"), root),
                    ("evals/agent_adoption", "fixture"),
                )
                self.assertEqual(
                    gen.owner_pkg(Path("evals/agent_adoption/input.json"), root),
                    ("evals/agent_adoption", ""),
                )
                build.unlink()

    def test_unowned_fixtures_keep_shared_package_layout(self) -> None:
        gen = load_gen_builds()
        with tempfile.TemporaryDirectory() as scratch:
            root = Path(scratch)
            self.assertEqual(
                gen.owner_pkg(Path("tests/fixtures/example.json"), root),
                ("tests", "fixtures"),
            )
            self.assertEqual(
                gen.owner_pkg(Path("crates/example/tests/input.json"), root),
                ("crates/example", "tests"),
            )



if __name__ == "__main__":
    unittest.main()
