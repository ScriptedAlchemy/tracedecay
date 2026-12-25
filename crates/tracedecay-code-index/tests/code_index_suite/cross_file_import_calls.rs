//! The same sixteen-function call graph written in six languages, each
//! through its own import forms (`fixtures/cross-file-calls/<language>`).
//! Every cross-file call binds through the file's imports, package, or
//! loaded files; a call on a runtime value (`store.add(...)`) binds nothing
//! and stays a disclosed caller gap.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Arc;

use tracedecay_code_index::{
    chunks::content_digest,
    graph_projection::CodeGraphInteractiveReader,
    production::{
        CodeIndexBuildRequestV1, CodeIndexCapturedFileV1, CodeIndexProductionOwnerV1,
        CodeIndexPublishedGenerationV1,
    },
};
use tracedecay_domain::{
    CodeSnapshotFileV1, FileOccurrenceId, LanguageId, RelationEdgeKindV1,
    SnapshotFileDispositionV1, SymbolOccurrenceId,
};
use tracedecay_graph_db::NeverCancelled;

use crate::{
    production_orchestration::{
        ActiveControl, SPARSE_FILLERS, SharedPublicationStore, applying_owner, config,
        request_with_source,
    },
    support::{cold_generation, id},
    typescript_module_resolution::reader,
};

const FIXTURE_ROOT: &str = "../tracedecay-code-extraction/fixtures/cross-file-calls";

/// Every call of the designed graph, `(caller, callee)` by role. The two
/// `main -> add|get` calls go through a local `store` value.
const CALLS: [(&str, &str); 22] = [
    ("main", "add"),
    ("main", "get"),
    ("main", "summary"),
    ("main", "upgrade"),
    ("main", "area"),
    ("main", "perimeter"),
    ("main", "old_format"),
    ("main", "scale"),
    ("summary", "format_line"),
    ("summary", "mean"),
    ("format_line", "normalize"),
    ("upgrade", "shim"),
    ("upgrade", "normalize"),
    ("shim", "legacy_normalize"),
    ("old_format", "legacy_normalize"),
    ("area", "clamp"),
    ("perimeter", "clamp"),
    ("perimeter", "total"),
    ("add", "normalize"),
    ("get", "normalize"),
    ("mean", "total"),
    ("scale", "clamp"),
];

/// Calls on a runtime value, which no import or package rule reaches.
const RECEIVER_CALLS: [(&str, &str); 2] = [("main", "add"), ("main", "get")];

fn python() -> BTreeMap<&'static str, &'static str> {
    BTreeMap::from([
        ("normalize", "app/util.py::normalize"),
        ("clamp", "app/util.py::clamp"),
        ("legacy_normalize", "app/legacy.py::normalize"),
        ("old_format", "app/legacy.py::old_format"),
        ("shim", "app/compat.py::shim"),
        ("upgrade", "app/compat.py::upgrade"),
        ("area", "app/shapes.py::area"),
        ("perimeter", "app/shapes.py::perimeter"),
        ("add", "app/store.py::Store::add"),
        ("get", "app/store.py::Store::get"),
        ("format_line", "app/report.py::format_line"),
        ("summary", "app/report.py::summary"),
        ("total", "app/math.py::total"),
        ("mean", "app/math.py::mean"),
        ("scale", "app/math.py::scale"),
        ("main", "app/main.py::main"),
    ])
}

fn go() -> BTreeMap<&'static str, &'static str> {
    BTreeMap::from([
        ("normalize", "util/util.go::Normalize"),
        ("clamp", "util/util.go::Clamp"),
        ("legacy_normalize", "legacy/legacy.go::Normalize"),
        ("old_format", "legacy/legacy.go::OldFormat"),
        ("shim", "compat/compat.go::Shim"),
        ("upgrade", "compat/compat.go::Upgrade"),
        ("area", "shapes/shapes.go::Area"),
        ("perimeter", "shapes/shapes.go::Perimeter"),
        ("add", "store/store.go::Add"),
        ("get", "store/store.go::Get"),
        ("format_line", "report/report.go::FormatLine"),
        ("summary", "report/report.go::Summary"),
        ("total", "mathx/total.go::Total"),
        ("mean", "mathx/stats.go::Mean"),
        ("scale", "mathx/stats.go::Scale"),
        ("main", "main.go::main"),
    ])
}

fn java() -> BTreeMap<&'static str, &'static str> {
    BTreeMap::from([
        ("normalize", "src/app/util/Util.java::Util::normalize"),
        ("clamp", "src/app/util/Util.java::Util::clamp"),
        (
            "legacy_normalize",
            "src/app/legacy/Legacy.java::Legacy::normalize",
        ),
        (
            "old_format",
            "src/app/legacy/Legacy.java::Legacy::oldFormat",
        ),
        ("shim", "src/app/compat/Compat.java::Compat::shim"),
        ("upgrade", "src/app/compat/Compat.java::Compat::upgrade"),
        ("area", "src/app/shapes/Shapes.java::Shapes::area"),
        ("perimeter", "src/app/shapes/Shapes.java::Shapes::perimeter"),
        ("add", "src/app/store/Store.java::Store::add"),
        ("get", "src/app/store/Store.java::Store::get"),
        (
            "format_line",
            "src/app/report/Report.java::Report::formatLine",
        ),
        ("summary", "src/app/report/Report.java::Report::summary"),
        ("total", "src/app/math/MathOps.java::MathOps::total"),
        ("mean", "src/app/math/Stats.java::Stats::mean"),
        ("scale", "src/app/math/MathOps.java::MathOps::scale"),
        ("main", "src/app/Main.java::Main::main"),
    ])
}

fn ruby() -> BTreeMap<&'static str, &'static str> {
    BTreeMap::from([
        ("normalize", "lib/util.rb::Util::normalize"),
        ("clamp", "lib/util.rb::Util::clamp"),
        ("legacy_normalize", "lib/legacy.rb::Legacy::normalize"),
        ("old_format", "lib/legacy.rb::Legacy::old_format"),
        ("shim", "lib/compat.rb::Compat::shim"),
        ("upgrade", "lib/compat.rb::Compat::upgrade"),
        ("area", "lib/shapes.rb::Shapes::area"),
        ("perimeter", "lib/shapes.rb::Shapes::perimeter"),
        ("add", "lib/store.rb::Store::add"),
        ("get", "lib/store.rb::Store::get"),
        ("format_line", "lib/report.rb::Report::format_line"),
        ("summary", "lib/report.rb::Report::summary"),
        ("total", "lib/math_ops.rb::MathOps::total"),
        ("mean", "lib/math_ops.rb::MathOps::mean"),
        ("scale", "lib/math_ops.rb::MathOps::scale"),
        ("main", "lib/main.rb::main"),
    ])
}

fn rust() -> BTreeMap<&'static str, &'static str> {
    BTreeMap::from([
        ("normalize", "src/util.rs::normalize"),
        ("clamp", "src/util.rs::clamp"),
        ("legacy_normalize", "src/legacy.rs::normalize"),
        ("old_format", "src/legacy.rs::old_format"),
        ("shim", "src/compat.rs::shim"),
        ("upgrade", "src/compat.rs::upgrade"),
        ("area", "src/shapes.rs::area"),
        ("perimeter", "src/shapes.rs::perimeter"),
        ("add", "src/store.rs::Store::add"),
        ("get", "src/store.rs::Store::get"),
        ("format_line", "src/report.rs::format_line"),
        ("summary", "src/report.rs::summary"),
        ("total", "src/math.rs::total"),
        ("mean", "src/math.rs::mean"),
        ("scale", "src/math.rs::scale"),
        ("main", "src/main.rs::main"),
    ])
}

fn typescript() -> BTreeMap<&'static str, &'static str> {
    BTreeMap::from([
        ("normalize", "src/util.ts::normalize"),
        ("clamp", "src/util.ts::clamp"),
        ("legacy_normalize", "src/legacy.ts::normalize"),
        ("old_format", "src/legacy.ts::oldFormat"),
        ("shim", "src/compat.ts::shim"),
        ("upgrade", "src/compat.ts::upgrade"),
        ("area", "src/shapes.ts::area"),
        ("perimeter", "src/shapes.ts::perimeter"),
        ("add", "src/store.ts::Store::add"),
        ("get", "src/store.ts::Store::get"),
        ("format_line", "src/report.ts::formatLine"),
        ("summary", "src/report.ts::summary"),
        ("total", "src/math.ts::total"),
        ("mean", "src/math.ts::mean"),
        ("scale", "src/math.ts::scale"),
        ("main", "src/main.ts::main"),
    ])
}

/// Every file under `root`, path-sorted, as `(root-relative path, source)`.
pub(crate) fn fixture_files(root: &Path) -> Vec<(String, String)> {
    fn walk(root: &Path, dir: &Path, out: &mut Vec<(String, String)>) {
        let mut entries = std::fs::read_dir(dir)
            .expect("fixture directory")
            .map(|entry| entry.expect("fixture entry").path())
            .collect::<Vec<_>>();
        entries.sort();
        for path in entries {
            if path.is_dir() {
                walk(root, &path, out);
            } else {
                let relative = path
                    .strip_prefix(root)
                    .expect("fixture path under root")
                    .to_string_lossy()
                    .replace('\\', "/");
                out.push((
                    relative,
                    std::fs::read_to_string(&path).expect("fixture source"),
                ));
            }
        }
    }
    let mut files = Vec::new();
    walk(root, root, &mut files);
    assert!(!files.is_empty(), "fixture {} is present", root.display());
    files
}

fn language_for(path: &str) -> &'static str {
    match path.rsplit('.').next() {
        Some("py") => "python",
        Some("go" | "mod") => "go",
        Some("java") => "java",
        Some("rb") => "ruby",
        Some("rs") => "rust",
        Some("toml") => "toml",
        Some("ts" | "tsx" | "mts" | "cts" | "js" | "jsx" | "mjs" | "cjs") => "typescript",
        Some("json") => "json",
        Some("kt") => "kotlin",
        Some("swift") => "swift",
        Some("scala") => "scala",
        Some("php") => "php",
        other => panic!("fixture file {path} has an unexpected extension {other:?}"),
    }
}

/// Publish one generation of every file under `root` through the production
/// owner, with identities derived from `tag`.
pub(crate) fn publish_fixture_tree(root: &Path, tag: &str) -> Arc<CodeIndexPublishedGenerationV1> {
    let files = fixture_files(root);
    let changed = files.iter().map(|(path, _)| path.clone()).collect();
    cold_generation(
        &applying_owner()
            .build_and_publish(
                fixture_tree_request(tag, 1, &files, &changed),
                &ActiveControl,
            )
            .expect("fixture generation publishes"),
    )
}

/// A build request for `files` in `round`, with identities derived from `tag`
/// and each file's position. A file in `changed` past round 1 gets a fresh
/// occurrence, as an edit does.
pub(crate) fn fixture_tree_request(
    tag: &str,
    round: u32,
    files: &[(String, String)],
    changed: &BTreeSet<String>,
) -> CodeIndexBuildRequestV1 {
    let mut request = request_with_source(
        &format!("file.{tag}.seed"),
        1_600_000 + i64::from(round) * 100_000,
        &format!("commit.{tag}.{round}"),
        &format!("tree.{tag}.{round}"),
        "",
    );
    request.snapshot.files.clear();
    request.captured_files.clear();
    request.changed_files.clone_from(changed);
    let mut identity = Vec::new();
    for (ordinal, (path, source)) in files.iter().enumerate() {
        let suffix = if round > 1 && changed.contains(path) {
            format!("{ordinal:02}.{round}")
        } else {
            format!("{ordinal:02}")
        };
        let file_occurrence_id = id::<FileOccurrenceId>(&format!("file.{tag}.{suffix}"));
        let bytes = source.as_bytes();
        request.snapshot.files.push(CodeSnapshotFileV1 {
            file_occurrence_id: file_occurrence_id.clone(),
            logical_path: path.clone(),
            language: Some(id::<LanguageId>(language_for(path))),
            content_digest: content_digest(bytes),
            disposition: SnapshotFileDispositionV1::Present,
        });
        request.captured_files.push(CodeIndexCapturedFileV1 {
            file_occurrence_id,
            source_bytes: Arc::from(bytes),
        });
        identity.extend_from_slice(path.as_bytes());
        identity.push(0);
        identity.extend_from_slice(bytes);
    }
    request.snapshot.files.sort_by(|left, right| {
        (&left.logical_path, &left.file_occurrence_id)
            .cmp(&(&right.logical_path, &right.file_occurrence_id))
    });
    request.snapshot.content_identity = content_digest(&identity);
    request
        .snapshot
        .validate()
        .expect("fixture snapshot is canonical");
    request
}

fn published(language: &str) -> Arc<CodeIndexPublishedGenerationV1> {
    publish_fixture_tree(
        &Path::new(FIXTURE_ROOT).join(language),
        &format!("calls-{language}"),
    )
}

struct CallGraphV1 {
    generation: Arc<CodeIndexPublishedGenerationV1>,
    reader: CodeGraphInteractiveReader,
    roles: BTreeMap<&'static str, &'static str>,
}

impl CallGraphV1 {
    fn new(language: &str, roles: BTreeMap<&'static str, &'static str>) -> Self {
        let generation = published(language);
        let reader = reader(&generation);
        Self {
            generation,
            reader,
            roles,
        }
    }

    fn occurrence(&self, role: &str) -> SymbolOccurrenceId {
        let qualified_name = self.roles[role];
        self.generation
            .symbols()
            .symbols
            .iter()
            // A Go `package main` shares `main.go::main` with `func main`.
            .find(|symbol| symbol.qualified_name == qualified_name && symbol.kind != "go_package")
            .unwrap_or_else(|| panic!("missing symbol {qualified_name}"))
            .occurrence
            .clone()
    }

    /// Every call edge between two of the graph's sixteen functions, by role.
    fn calls(&self) -> BTreeSet<(&'static str, &'static str)> {
        let roles = self
            .roles
            .keys()
            .map(|role| (self.occurrence(role), *role))
            .collect::<BTreeMap<_, _>>();
        self.generation
            .edges()
            .iter()
            .filter(|edge| edge.kind == RelationEdgeKindV1::Calls)
            .filter_map(|edge| {
                Some((
                    *roles.get(&edge.from_occurrence)?,
                    *roles.get(&edge.to_occurrence)?,
                ))
            })
            .collect()
    }

    /// Whether `callers(role)` discloses call sites it could not bind.
    fn callers_partial(&self, role: &str) -> bool {
        self.reader
            .has_unresolved_callers(&[self.occurrence(role)], None, Arc::new(NeverCancelled))
            .expect("unresolved caller probe")
    }

    /// The other files whose calls reach symbols of `file`, and whether
    /// `file_dependents` discloses unbound call sites for it.
    fn file_dependents(&self, file: &str) -> (BTreeSet<String>, bool) {
        let seeds = self
            .reader
            .symbols_in_logical_file(file, 1_000, Arc::new(NeverCancelled))
            .expect("file symbols")
            .into_iter()
            .map(|symbol| symbol.occurrence)
            .collect::<Vec<_>>();
        assert!(!seeds.is_empty(), "{file} publishes symbols");
        let unresolved = self
            .reader
            .has_unresolved_callers(&seeds, None, Arc::new(NeverCancelled))
            .expect("unresolved caller probe");
        let dependents = self
            .reader
            .callers(
                &seeds,
                &[RelationEdgeKindV1::Calls, RelationEdgeKindV1::Uses],
                10_000,
                Arc::new(NeverCancelled),
            )
            .expect("incoming edges")
            .into_iter()
            .flatten()
            .filter_map(|edge| edge.neighbor.binding?.logical_path)
            .filter(|path| path != file)
            .collect::<BTreeSet<_>>();
        (dependents, unresolved)
    }
}

fn bindable_calls() -> BTreeSet<(&'static str, &'static str)> {
    CALLS
        .into_iter()
        .filter(|call| !RECEIVER_CALLS.contains(call))
        .collect()
}

/// Every import-bound call binds, nothing else does, and coverage is
/// complete exactly where every call site bound: the receiver calls leave
/// `add` and `get` partial while `normalize` and `clamp`, called from five
/// files through five import forms, report complete.
fn assert_import_language_graph(graph: &CallGraphV1, util_file: &str, dependents: &[&str]) {
    assert_eq!(graph.calls(), bindable_calls());
    for role in ["add", "get"] {
        assert!(
            graph.callers_partial(role),
            "callers({role}) discloses main"
        );
    }
    for role in ["normalize", "clamp", "legacy_normalize", "total", "shim"] {
        assert!(!graph.callers_partial(role), "callers({role}) is complete");
    }
    assert_eq!(
        graph.file_dependents(util_file),
        (
            dependents.iter().copied().map(str::to_owned).collect(),
            false
        )
    );
}

#[test]
fn python_calls_bind_through_from_module_alias_and_relative_imports() {
    let graph = CallGraphV1::new("python", python());
    assert_import_language_graph(
        &graph,
        "app/util.py",
        &[
            "app/compat.py",
            "app/math.py",
            "app/report.py",
            "app/shapes.py",
            "app/store.py",
        ],
    );
}

#[test]
fn go_calls_bind_through_go_mod_import_paths_and_the_same_package() {
    let graph = CallGraphV1::new("go", go());
    assert_import_language_graph(
        &graph,
        "util/util.go",
        &[
            "compat/compat.go",
            "mathx/stats.go",
            "report/report.go",
            "shapes/shapes.go",
            "store/store.go",
        ],
    );
}

#[test]
fn java_calls_bind_through_class_static_glob_and_same_package_imports() {
    let graph = CallGraphV1::new("java", java());
    assert_import_language_graph(
        &graph,
        "src/app/util/Util.java",
        &[
            "src/app/compat/Compat.java",
            "src/app/math/MathOps.java",
            "src/app/report/Report.java",
            "src/app/shapes/Shapes.java",
            "src/app/store/Store.java",
        ],
    );
}

#[test]
fn ruby_constant_calls_bind_through_require_relative_chains() {
    let graph = CallGraphV1::new("ruby", ruby());
    assert_import_language_graph(
        &graph,
        "lib/util.rb",
        &[
            "lib/compat.rb",
            "lib/math_ops.rb",
            "lib/nested.rb",
            "lib/report.rb",
            "lib/shapes.rb",
            "lib/store.rb",
        ],
    );
    // Inside `module App`, `Tools` names `App::Tools` and `::Util` the
    // top-level module.
    let nested = CallGraphV1::new(
        "ruby",
        BTreeMap::from([
            ("run", "lib/nested.rb::App::Runner::run"),
            ("helper", "lib/nested.rb::App::Tools::helper"),
            ("normalize", "lib/util.rb::Util::normalize"),
        ]),
    );
    assert_eq!(
        nested.calls(),
        BTreeSet::from([("run", "helper"), ("run", "normalize")])
    );
}

#[test]
fn ruby_constant_calls_bind_through_each_callers_lexical_module() {
    let tag = "ruby-lexical-scopes";
    let mut files = fixture_files(&Path::new(FIXTURE_ROOT).join("../ruby-lexical-scopes"));
    files.extend(SPARSE_FILLERS.map(|(_, path, source)| (path.to_owned(), source.to_owned())));
    let store = SharedPublicationStore::default();
    let mut owner =
        CodeIndexProductionOwnerV1::new(config(), store.clone()).expect("production owner");
    let every = files.iter().map(|(path, _)| path.clone()).collect();
    let full = owner
        .build_and_publish(fixture_tree_request(tag, 1, &files, &every), &ActiveControl)
        .expect("full build publishes");
    let edited = files
        .iter_mut()
        .find(|(path, _)| path == "lib/caller.rb")
        .expect("caller fixture");
    edited.1.insert_str(0, "\n\n");
    let changed = BTreeSet::from([edited.0.clone()]);
    let edit = owner
        .build_and_publish(
            fixture_tree_request(tag, 2, &files, &changed),
            &ActiveControl,
        )
        .expect("edit publishes");
    assert_eq!(edit.cold_reason(), None, "the edit seals over its parent");
    let bindings = [full, edit].map(|published| {
        let generation = store.generation(&published);
        let graph = CallGraphV1 {
            reader: reader(&generation),
            generation,
            roles: BTreeMap::from([
                ("caller A::run", "lib/caller.rb::A::run"),
                ("caller B::run", "lib/caller.rb::B::run"),
                ("reversed A::run", "lib/reversed.rb::A::run"),
                ("reversed B::run", "lib/reversed.rb::B::run"),
                ("reversed C::run", "lib/reversed.rb::C::run"),
                ("A::Util.call", "lib/a_util.rb::A::Util::call"),
                ("B::Util.call", "lib/b_util.rb::B::Util::call"),
            ]),
        };
        (
            graph.calls(),
            disclosed_gaps(&graph.generation, "lib/reversed.rb"),
        )
    });
    let bound = (
        BTreeSet::from([
            ("caller A::run", "A::Util.call"),
            ("caller B::run", "B::Util.call"),
            ("reversed A::run", "A::Util.call"),
            ("reversed B::run", "B::Util.call"),
        ]),
        BTreeSet::from(["Util.call".to_owned()]),
    );
    assert_eq!(bindings, [bound.clone(), bound]);
}

/// Rust's `main.rs` calls through a grouped crate-name
/// `use fixture::{compat, legacy, report, shapes}` inside `println!`
/// arguments, which bind like the same calls outside a macro.
///
/// TypeScript additionally binds the constructor-backed `store` receiver, so
/// its `main -> add|get` calls bind while Rust's `Store` receiver stays a
/// disclosed gap.
#[test]
fn typescript_and_rust_graphs_keep_their_bindings() {
    let typescript_graph = CallGraphV1::new("typescript", typescript());
    assert_eq!(
        typescript_graph.calls(),
        CALLS.into_iter().collect(),
        "typescript binds import and constructor-backed receiver calls"
    );
    let rust_graph = CallGraphV1::new("rust", rust());
    assert_eq!(rust_graph.calls(), bindable_calls(), "rust");
}

/// A Java call binds the one overload whose parameters accept its argument
/// count, within the file and across files; overloads the count cannot tell
/// apart (equal arity, a variadic tail) leave the call a disclosed gap.
#[test]
fn java_calls_bind_the_overload_their_argument_count_selects() {
    let generation = publish_fixture_tree(
        &Path::new(FIXTURE_ROOT).join("../java-overloads"),
        "java-overloads",
    );
    let symbols = &generation.symbols().symbols;
    let at = |name: &str, line: u32| {
        symbols
            .iter()
            .find(|symbol| symbol.qualified_name.ends_with(name) && symbol.start_line == line)
            .unwrap_or_else(|| panic!("missing {name} at line {line}"))
    };
    let roles = [
        ("run", at("Caller::run", 3)),
        ("notNull(obj)", at("Validate::notNull", 3)),
        ("notNull(obj, msg)", at("Validate::notNull", 7)),
        ("check(int)", at("Validate::check", 13)),
        ("check(String)", at("Validate::check", 15)),
        ("format(pattern, args...)", at("Validate::format", 17)),
        ("format(pattern, arg)", at("Validate::format", 21)),
        ("selfCheck", at("Validate::selfCheck", 25)),
    ];
    let role = |occurrence: &SymbolOccurrenceId| {
        roles
            .iter()
            .find(|(_, symbol)| &symbol.occurrence == occurrence)
            .map(|(role, _)| *role)
    };
    let calls = generation
        .edges()
        .iter()
        .filter(|edge| edge.kind == RelationEdgeKindV1::Calls)
        .filter_map(|edge| Some((role(&edge.from_occurrence)?, role(&edge.to_occurrence)?)))
        .collect::<BTreeSet<_>>();
    assert_eq!(
        calls,
        BTreeSet::from([
            ("notNull(obj)", "notNull(obj, msg)"),
            ("run", "notNull(obj)"),
            ("run", "notNull(obj, msg)"),
            ("run", "format(pattern, args...)"),
        ])
    );
    assert_eq!(
        disclosed_gaps(&generation, "src/app/Caller.java"),
        BTreeSet::from(["Validate.check".to_owned(), "Validate.format".to_owned()])
    );
    assert_eq!(
        disclosed_gaps(&generation, "src/app/Validate.java"),
        BTreeSet::from(["check".to_owned()])
    );
    let reader = reader(&generation);
    for (name, partial) in [
        ("notNull(obj)", false),
        ("notNull(obj, msg)", false),
        ("check(int)", true),
        ("check(String)", true),
        ("format(pattern, arg)", true),
    ] {
        let symbol = roles
            .iter()
            .find(|(role, _)| *role == name)
            .expect("role")
            .1;
        assert_eq!(
            reader
                .has_unresolved_callers(
                    std::slice::from_ref(&symbol.occurrence),
                    None,
                    Arc::new(NeverCancelled)
                )
                .expect("unresolved caller probe"),
            partial,
            "callers({name}) discloses a gap"
        );
    }
}

/// The retained call sites the seal discloses as gaps inside `file`.
fn disclosed_gaps(generation: &CodeIndexPublishedGenerationV1, file: &str) -> BTreeSet<String> {
    let prefix = format!("{file}::");
    let in_file = generation
        .symbols()
        .symbols
        .iter()
        .filter(|symbol| symbol.qualified_name.starts_with(&prefix))
        .map(|symbol| symbol.occurrence.clone())
        .collect::<BTreeSet<_>>();
    generation
        .unresolved_import_calls()
        .expect("sealed import-call evidence resolves")
        .into_iter()
        .filter(|gap| in_file.contains(&gap.from_occurrence))
        .map(|gap| gap.reference_name)
        .collect()
}

/// A binding into project code that names no definition is a disclosed gap
/// (a missing project module, a module or class without the member, a
/// project constant the file never loads); a call into an external module
/// (`os.path`, `strings`, `java.util.List`, `JSON`) is none.
#[test]
fn unbindable_project_calls_are_disclosed_and_external_calls_are_not() {
    for (language, file, expected) in [
        ("python", "app/gaps.py", vec!["absent", "vanish"]),
        ("go", "gaps/gaps.go", vec!["missing.Vanish", "util.Absent"]),
        ("java", "src/app/gaps/Gaps.java", vec!["Util.absent"]),
        ("ruby", "lib/gaps.rb", vec!["Util.absent"]),
    ] {
        assert_eq!(
            disclosed_gaps(&published(language), file),
            expected.into_iter().map(str::to_owned).collect(),
            "{language}"
        );
    }
}

/// A bare Go, Python or Rust call never names a method. `uint64(size)` converts,
/// `set()` builds and `drop(guard)` is the prelude's, whatever methods the file declares. Calls through a
/// receiver, a class or a plain function still bind.
#[test]
fn bare_calls_never_bind_methods() {
    for (path, source, expected) in [
        (
            "reader.go",
            "package zip\n\ntype readBuf []byte\n\nfunc (b *readBuf) uint64() uint64 { return 0 }\n\n\
             func size() int { return 1 }\n\nfunc read() uint64 { return uint64(size()) }\n",
            vec![("read", "size")],
        ),
        (
            "metadata.py",
            "class Meta:\n    def set(self, key):\n        self.check(key)\n\n    def check(self, key):\n        \
             return key\n\n\ndef keys():\n    return set()\n\n\ndef use():\n    return keys()\n",
            vec![("set", "check"), ("use", "keys")],
        ),
        (
            "guard.rs",
            "pub struct Guard;\n\nimpl Drop for Guard {\n    fn drop(&mut self) {\n        self.close();\n    }\n}\n\n\
             impl Guard {\n    fn close(&self) {}\n}\n\nfn make() -> Guard {\n    Guard\n}\n\nfn hold() {\n    \
             let guard = make();\n    drop(guard);\n}\n",
            vec![("drop", "close"), ("hold", "make")],
        ),
    ] {
        let files = [(path.to_owned(), source.to_owned())];
        let changed = BTreeSet::from([path.to_owned()]);
        let generation = cold_generation(
            &applying_owner()
                .build_and_publish(
                    fixture_tree_request("bare-method", 1, &files, &changed),
                    &ActiveControl,
                )
                .expect("generation publishes"),
        );
        let name = |occurrence: &SymbolOccurrenceId| {
            generation
                .symbols()
                .symbols
                .iter()
                .find(|symbol| &symbol.occurrence == occurrence)
                .map(|symbol| symbol.simple_name.clone())
                .expect("endpoint symbol")
        };
        let calls = generation
            .edges()
            .iter()
            .filter(|edge| edge.kind == RelationEdgeKindV1::Calls)
            .map(|edge| (name(&edge.from_occurrence), name(&edge.to_occurrence)))
            .collect::<BTreeSet<_>>();
        assert_eq!(
            calls,
            expected
                .into_iter()
                .map(|(from, to)| (from.to_owned(), to.to_owned()))
                .collect(),
            "{path}"
        );
    }
}

/// An import inside a function hides the same-named module-scope function
/// there, so the call binds through that import, while a call the function's
/// own parameter hides binds nothing at all.
#[test]
fn python_function_scope_bindings_hide_the_module_function() {
    let files = [
        ("app/__init__.py", ""),
        ("app/pricing.py", "def price(x):\n    return x\n"),
        (
            "app/shop.py",
            concat!(
                "def price(x):\n",
                "    return x\n",
                "\n",
                "def by_local_import():\n",
                "    from .pricing import price\n",
                "    return price(1)\n",
                "\n",
                "def by_parameter(price):\n",
                "    return price(2)\n",
                "\n",
                "def direct():\n",
                "    return price(3)\n",
            ),
        ),
    ]
    .map(|(path, source)| (path.to_owned(), source.to_owned()));
    let changed = files.iter().map(|(path, _)| path.clone()).collect();
    let generation = cold_generation(
        &applying_owner()
            .build_and_publish(
                fixture_tree_request("calls-python-scope", 1, &files, &changed),
                &ActiveControl,
            )
            .expect("fixture generation publishes"),
    );
    let symbols = &generation.symbols().symbols;
    let name = |occurrence: &SymbolOccurrenceId| {
        symbols
            .iter()
            .find(|symbol| &symbol.occurrence == occurrence)
            .map_or("<missing>", |symbol| symbol.qualified_name.as_str())
    };
    let calls = generation
        .edges()
        .iter()
        .filter(|edge| edge.kind == RelationEdgeKindV1::Calls)
        .map(|edge| (name(&edge.from_occurrence), name(&edge.to_occurrence)))
        .collect::<BTreeSet<_>>();
    assert_eq!(
        calls,
        BTreeSet::from([
            ("app/shop.py::by_local_import", "app/pricing.py::price"),
            ("app/shop.py::direct", "app/shop.py::price"),
        ])
    );
}

/// A local function has no symbol of its own, so the graph shows its calls on
/// the function around it. The file's other functions and methods that share a
/// name with a local function, a parameter or a property of the enclosing type
/// gain no caller, and neither does a PHP method named by a bare call.
#[test]
fn local_function_calls_publish_edges_from_the_enclosing_function() {
    for (path, source) in [
        (
            "run.kt",
            "fun work() {}\nfun start() {}\nfun local() {}\nfun callback() {}\n\n\
             fun run(callback: () -> Unit) {\n    fun local() {\n        work()\n        callback()\n    }\n    \
             local()\n    start()\n}\n",
        ),
        (
            "run.swift",
            "func work() {}\nfunc start() {}\nfunc local() {}\nfunc callback() {}\n\n\
             func run(callback: () -> Void) {\n    func local() {\n        work()\n        callback()\n    }\n    \
             local()\n    start()\n}\n",
        ),
        (
            "Run.scala",
            "object Run {\n  def work(): Unit = {}\n  def start(): Unit = {}\n  def local(): Unit = {}\n  \
             def callback(): Unit = {}\n\n  def run(callback: () => Unit): Unit = {\n    \
             def local(): Unit = {\n      work()\n      callback()\n    }\n    local()\n    start()\n  }\n}\n",
        ),
        (
            "run.php",
            "<?php\nfunction work() {}\nfunction start() {}\nfunction callback() {}\n\
             class Page {\n    public function local() {}\n    public function close() {}\n}\n\n\
             function run() {\n    function local($callback) {\n        work();\n        $callback();\n    }\n    \
             local('trim');\n    close();\n    start();\n}\n",
        ),
        (
            "Page.kt",
            "fun work() {}\nfun start() {}\nfun opened() {}\nfun saved() {}\n\n\
             class Page(val opened: () -> Unit) {\n    val saved: () -> Unit = {}\n\n    \
             fun run() {\n        fun local() {\n            work()\n            opened()\n            \
             saved()\n        }\n        local()\n        start()\n    }\n}\n",
        ),
        (
            "Page.swift",
            "func work() {}\nfunc start() {}\nfunc opened() {}\nfunc saved() {}\n\n\
             class Page {\n    let opened: () -> Void = {}\n    var saved: () -> Void = {}\n\n    \
             func run() {\n        func local() {\n            work()\n            opened()\n            \
             self.saved()\n        }\n        local()\n        start()\n    }\n}\n",
        ),
        (
            "Inherited.swift",
            "func work() {}\nfunc inherited() {}\n\
             class Page: Base {\n    func start() {}\n    func run() {\n        \
             func local() {\n            self.inherited()\n            // Start work.\n            work()\n        }\n        \
             local()\n        x./* member */inherited().inherited()\n        self.start()\n    }\n}\n",
        ),
        (
            "Page.scala",
            "def work(): Unit = {}\ndef start(): Unit = {}\ndef opened(): Unit = {}\n\
             def saved(): Unit = {}\n\n\
             class Page(opened: () => Unit) {\n  val saved: () => Unit = () => ()\n\n  \
             def run(): Unit = {\n    def local(): Unit = {\n      work()\n      opened()\n      \
             saved()\n    }\n    local()\n    start()\n  }\n}\n",
        ),
    ] {
        let files = [(path.to_owned(), source.to_owned())];
        let changed = BTreeSet::from([path.to_owned()]);
        let generation = cold_generation(
            &applying_owner()
                .build_and_publish(
                    fixture_tree_request("local-function", 1, &files, &changed),
                    &ActiveControl,
                )
                .expect("generation publishes"),
        );
        let symbols = &generation.symbols().symbols;
        let name = |occurrence: &SymbolOccurrenceId| {
            symbols
                .iter()
                .find(|symbol| &symbol.occurrence == occurrence)
                .map(|symbol| symbol.simple_name.as_str())
                .expect("endpoint symbol")
        };
        let calls = generation
            .edges()
            .iter()
            .filter(|edge| edge.kind == RelationEdgeKindV1::Calls)
            .map(|edge| {
                let span = edge.evidence_span;
                let site = &source[span.start_byte as usize..span.end_byte as usize];
                (name(&edge.from_occurrence), name(&edge.to_occurrence), site)
            })
            .collect::<BTreeSet<_>>();
        assert_eq!(
            calls,
            BTreeSet::from([("run", "start", "start"), ("run", "work", "work")]),
            "{path}"
        );
    }
}
