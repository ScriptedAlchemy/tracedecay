use super::worker_tests::{worker_config, worker_id};
use super::*;
use sha2::Digest as _;
use std::sync::Arc;
use tracedecay_domain::{LanguageId, ProjectionKeyV1, ProjectionKindV1};
use tracedecay_process_resources::resident_memory::{
    ProcessResidentMemoryV1, detected_process_resident_memory_limit_v1,
};

const RUST: &str = "rust";

fn occurrence(path: &str, source: &[u8]) -> FileOccurrenceId {
    let digest = sha2::Sha256::digest([path.as_bytes(), b"\0", source].concat());
    worker_id(&format!(
        "file.sparse.{}",
        digest
            .iter()
            .take(12)
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    ))
}

fn request_capturing(
    files: &[(&str, &str, &str)],
    capture: &[&str],
    sealed_at: i64,
) -> CodeIndexBuildRequestV1 {
    let mut request = request(files, sealed_at);
    request.captured_files.retain(|captured| {
        request.snapshot.files.iter().any(|file| {
            file.file_occurrence_id == captured.file_occurrence_id
                && capture.contains(&file.logical_path.as_str())
        })
    });
    request.changed_files = capture.iter().map(|path| (*path).to_owned()).collect();
    request
}

pub(super) fn request(files: &[(&str, &str, &str)], sealed_at: i64) -> CodeIndexBuildRequestV1 {
    let mut rows = files
        .iter()
        .map(|(path, language, source)| CodeSnapshotFileV1 {
            file_occurrence_id: occurrence(path, source.as_bytes()),
            logical_path: (*path).to_owned(),
            language: Some(worker_id::<LanguageId>(language)),
            content_digest: content_digest(source.as_bytes()),
            disposition: SnapshotFileDispositionV1::Present,
        })
        .collect::<Vec<_>>();
    rows.sort_by(|left, right| {
        (&left.logical_path, &left.file_occurrence_id)
            .cmp(&(&right.logical_path, &right.file_occurrence_id))
    });
    let identity = files
        .iter()
        .flat_map(|(path, _, source)| [path.as_bytes(), source.as_bytes()])
        .collect::<Vec<_>>()
        .concat();
    CodeIndexBuildRequestV1 {
        resident_memory: Arc::new(ProcessResidentMemoryV1::new(
            detected_process_resident_memory_limit_v1(),
        )),
        snapshot: CodeSnapshotV1 {
            repository: worker_id("repository.worker"),
            worktree: None,
            reference: None,
            source_revision: None,
            content_identity: content_digest(&identity),
            captured_at: UtcMicros(1_000_000),
            files: rows,
            omitted_sources: Vec::new(),
        },
        captured_files: files
            .iter()
            .map(|(path, _, source)| CodeIndexCapturedFileV1 {
                file_occurrence_id: occurrence(path, source.as_bytes()),
                source_bytes: Arc::from(source.as_bytes()),
            })
            .collect(),
        changed_files: BTreeSet::new(),
        invalidations: BTreeSet::new(),
        ignored_source_admissions: Vec::new(),
        repository_parse_identity: CodeIndexRepositoryParseIdentityV1 {
            include_submodules: false,
            tree: None,
            dirty: tracedecay_domain::RepositoryDirtyStateV1::Dirty,
        },
        target_projection_key: ProjectionKeyV1 {
            kind: ProjectionKindV1::Lexical,
            schema_revision: "lexical.v1".to_owned(),
            profile_digest: worker_id(&format!("sha256:{}", "a".repeat(64))),
        },
        sealed_at: UtcMicros(sealed_at),
    }
}

#[derive(Debug, PartialEq, Eq)]
struct Answers {
    chunks: Vec<(String, String)>,
    symbols: Vec<String>,
    edges: Vec<CanonicalRelationEdgeV1>,
    unresolved: Vec<crate::chunks::CodeIndexUnresolvedReferenceV1>,
    imports: Vec<crate::chunks::CodeIndexImportEvidenceV1>,
    statistics: CodeIndexGenerationStatisticsV1,
    coverage: CoverageSummaryV1,
}

fn answers(generation: &CodeIndexPublishedGenerationV1) -> Answers {
    Answers {
        chunks: generation
            .chunks()
            .chunks()
            .iter()
            .map(|chunk| {
                (
                    chunk.id.as_str().to_owned(),
                    chunk.content_digest.as_str().to_owned(),
                )
            })
            .collect(),
        symbols: generation
            .symbols()
            .symbols
            .iter()
            .map(|symbol| symbol.occurrence.as_str().to_owned())
            .collect(),
        edges: generation.edges().to_vec(),
        unresolved: generation
            .unresolved_references()
            .map(|(_, reference)| reference.clone())
            .collect(),
        imports: generation.imports().to_vec(),
        statistics: generation.generation_statistics().expect("statistics"),
        coverage: *generation.coverage(),
    }
}

/// Whether `caller` keeps a call to `name` with no edge at its exact site.
fn leaves_unbound(
    generation: &CodeIndexPublishedGenerationV1,
    caller: &SymbolOccurrenceId,
    name: &str,
) -> bool {
    generation.unresolved_references().any(|(_, call)| {
        call.kind == RelationEdgeKindV1::Calls
            && call.from_occurrence == *caller
            && call.reference_name == name
            && !generation.edges().iter().any(|edge| {
                edge.kind == call.kind
                    && edge.from_occurrence == call.from_occurrence
                    && edge.evidence_span == call.evidence_span
            })
    })
}

fn assert_increment_matches_cold(
    before: &[(&str, &str, &str)],
    after: &[(&str, &str, &str)],
) -> CodeIndexPublishedGenerationV1 {
    let owner = CodeIndexProductionOwnerV1::new(worker_config()).unwrap();
    let control = &UninterruptibleCodeIndexControlV1;
    let parent = owner
        .build(request(before, 1100000), None, control)
        .unwrap();
    let changed = after
        .iter()
        .filter(|file| !before.contains(file))
        .map(|f| f.0)
        .collect::<Vec<_>>();
    let child = owner
        .build(
            request_capturing(after, &changed, 1200000),
            Some(&parent),
            control,
        )
        .unwrap();
    let cold = CodeIndexProductionOwnerV1::new(worker_config())
        .unwrap()
        .build(request(after, 1200000), None, control)
        .unwrap();
    assert_eq!(answers(&child), answers(&cold));
    for file in parent.files.iter() {
        if let Some(reused) = child
            .files
            .iter()
            .find(|f| f.extraction.file_occurrence_id == file.extraction.file_occurrence_id)
        {
            assert!(Arc::ptr_eq(file, reused));
        }
    }
    child
}

const UTIL: &str = "pub fn helper() -> u32 { 1 }\npub fn other() -> u32 { 2 }\n";
const MAIN: &str = "pub fn run() -> u32 { crate::util::helper() + crate::util::other() }\n";
const LIB: &str = "pub mod main;\npub mod util;\n";
const SIBLING: &str = "pub fn sibling() -> u32 { crate::util::helper() }\n";

fn rust_tree<'a>(util: &'a str, main: &'a str) -> Vec<(&'a str, &'a str, &'a str)> {
    vec![
        ("src/lib.rs", RUST, LIB),
        ("src/main.rs", RUST, main),
        ("src/sibling.rs", RUST, SIBLING),
        ("src/util.rs", RUST, util),
        ("src/a.rs", RUST, "pub fn a() {}\n"),
        ("src/b.rs", RUST, "pub fn b() {}\n"),
        ("src/c.rs", RUST, "pub fn c() {}\n"),
        ("src/d.rs", RUST, "pub fn d() {}\n"),
        ("src/e.rs", RUST, "pub fn e() {}\n"),
    ]
}

#[test]
fn a_comment_on_a_called_module_reseals_over_the_parent() {
    let edited = format!("{UTIL}// probe line\n");
    let sparse = assert_increment_matches_cold(&rust_tree(UTIL, MAIN), &rust_tree(&edited, MAIN));
    assert!(
        sparse.projection().request().changes.reused_count > 0,
        "carried chunks are reused"
    );
}

#[test]
fn a_new_cross_file_call_binds_in_the_successor() {
    let main = "pub fn run() -> u32 { crate::util::helper() + crate::util::other() + crate::sibling::sibling() }\n";
    assert_increment_matches_cold(&rust_tree(UTIL, MAIN), &rust_tree(UTIL, main));
}

#[test]
fn removing_a_called_function_drops_its_callers_edges() {
    let util = "pub fn other() -> u32 { 2 }\n";
    assert_increment_matches_cold(&rust_tree(UTIL, MAIN), &rust_tree(util, MAIN));
}

#[test]
fn a_module_signature_edit_repoints_calls_through_the_module() {
    let inner = |signature: &str| format!("{signature}\n  def self.bar\n    3\n  end\nend\n");
    fn tree(b: &str) -> Vec<(&str, &str, &str)> {
        vec![
            (
                "lib/a.rb",
                "ruby",
                "require_relative \"b\"\ndef run\n  Inner.bar\nend\n",
            ),
            ("lib/b.rb", "ruby", b),
            ("lib/c.rb", "ruby", "C = 1\n"),
            ("lib/d.rb", "ruby", "D = 1\n"),
            ("lib/e.rb", "ruby", "E = 1\n"),
            ("lib/f.rb", "ruby", "F = 1\n"),
            ("lib/g.rb", "ruby", "G = 1\n"),
            ("lib/h.rb", "ruby", "H = 1\n"),
            ("lib/i.rb", "ruby", "I = 1\n"),
        ]
    }
    let before = inner("module Inner");
    let after = inner("module Inner # moved");
    assert_increment_matches_cold(&tree(&before), &tree(&after));
}

#[test]
fn typescript_imports_resolve_over_the_parent() {
    let a = "export function helper(): number { return 1; }\n";
    let b = "import { helper } from './a';\nexport function run(): number { return helper(); }\n";
    let tree = |a: &'static str| {
        vec![
            ("web/a.ts", "typescript", a),
            ("web/b.ts", "typescript", b),
            ("web/c.ts", "typescript", "export const c = 1;\n"),
            ("web/d.ts", "typescript", "export const d = 1;\n"),
            ("web/e.ts", "typescript", "export const e = 1;\n"),
            ("web/f.ts", "typescript", "export const f = 1;\n"),
            ("web/g.ts", "typescript", "export const g = 1;\n"),
            ("web/h.ts", "typescript", "export const h = 1;\n"),
            ("web/i.ts", "typescript", "export const i = 1;\n"),
        ]
    };
    assert_increment_matches_cold(
        &tree(a),
        &tree("export function helper(): number { return 2; }\n"),
    );
}

#[test]
fn python_module_calls_resolve_over_the_parent() {
    let tree = |a: &'static str| {
        vec![
            ("pkg/__init__.py", "python", ""),
            ("pkg/a.py", "python", a),
            (
                "pkg/b.py",
                "python",
                "from pkg.a import helper\n\ndef run():\n    return helper()\n",
            ),
            ("pkg/c.py", "python", "C = 1\n"),
            ("pkg/d.py", "python", "D = 1\n"),
            ("pkg/e.py", "python", "E = 1\n"),
            ("pkg/f.py", "python", "F = 1\n"),
            ("pkg/g.py", "python", "G = 1\n"),
            ("pkg/h.py", "python", "H = 1\n"),
        ]
    };
    assert_increment_matches_cold(
        &tree("def helper():\n    return 1\n"),
        &tree("def helper():\n    return 2\n"),
    );
}

fn ambiguous_rust_tree<'a>(main: &'a str, b: &'a str) -> Vec<(&'a str, &'a str, &'a str)> {
    let mut tree = rust_tree(UTIL, main);
    tree[0].2 = "pub mod main; pub mod util; pub mod a;";
    tree[4].2 = "pub fn choice() -> u32 { 1 }";
    tree[5] = ("src/a/mod.rs", RUST, b);
    tree
}

const AMBIGUOUS_CALL: &str = "mod a; pub fn run() -> u32 { crate::a::choice() }";
const NO_AMBIGUOUS_CALL: &str = "mod a; pub fn run() -> u32 { 0 }";

#[test]
fn ambiguity_census_tracks_edited_references() {
    let empty = ambiguous_rust_tree(NO_AMBIGUOUS_CALL, "pub fn choice() -> u32 { 1 }");
    let called = ambiguous_rust_tree(AMBIGUOUS_CALL, "pub fn choice() -> u32 { 1 }");
    let added = assert_increment_matches_cold(&empty, &called);
    assert_eq!(added.statistics.ambiguous_name_drops, 1);
    let removed = assert_increment_matches_cold(&called, &empty);
    assert_eq!(removed.statistics.ambiguous_name_drops, 0);
}

#[test]
fn ambiguity_census_tracks_carried_references() {
    let unique = ambiguous_rust_tree(AMBIGUOUS_CALL, "pub fn different() -> u32 { 2 }");
    let ambiguous = ambiguous_rust_tree(AMBIGUOUS_CALL, "pub fn choice() -> u32 { 1 }");
    let added = assert_increment_matches_cold(&unique, &ambiguous);
    assert_eq!(added.statistics.ambiguous_name_drops, 1);
    let removed = assert_increment_matches_cold(&ambiguous, &unique);
    assert_eq!(removed.statistics.ambiguous_name_drops, 0);
}

#[test]
fn typescript_shadowed_local_writes_preserve_sealed_module_receivers() {
    const CALLER: &str = r#"import { Worker } from './workers';
const worker = new Worker();
function shadow() {
  let worker: Worker = new Worker();
  worker = new Worker();
}
export function stable() { worker.execute(); }
let captured: Worker = new Worker();
function replace() { captured = new Worker(); }
export function reassigned() { captured.execute(); }
"#;
    let generation=CodeIndexProductionOwnerV1::new(worker_config()).unwrap().build(request(
        &[
            ("main.ts", "typescript", CALLER),
            (
                "workers.ts",
                "typescript",
                "export class Worker { execute() {} }\nexport class Alternate { execute() {} }\n",
            ),
        ],
        1_100_000,
),None,&UninterruptibleCodeIndexControlV1).unwrap();
    for (caller_name, reference, expected) in [
        (
            "main.ts::stable",
            "worker.execute",
            Some("workers.ts::Worker::execute"),
        ),
        ("main.ts::reassigned", "captured.execute", None),
    ] {
        let caller = &generation
            .symbols()
            .symbols
            .iter()
            .find(|symbol| symbol.qualified_name == caller_name)
            .expect("fixture caller")
            .occurrence;
        let calls = generation
            .edges()
            .iter()
            .filter(|edge| {
                edge.from_occurrence == *caller && edge.kind == RelationEdgeKindV1::Calls
            })
            .collect::<Vec<_>>();
        if let Some(expected) = expected {
            assert_eq!(calls.len(), 1, "{caller_name}");
            let edge = calls[0];
            assert_eq!(
                edge.authority,
                tracedecay_domain::EdgeAuthorityV1::NameResolved
            );
            assert_eq!(
                &CALLER
                    [edge.evidence_span.start_byte as usize..edge.evidence_span.end_byte as usize],
                reference
            );
            assert_eq!(
                generation
                    .symbols()
                    .symbols
                    .iter()
                    .find(|symbol| symbol.occurrence == edge.to_occurrence)
                    .expect("resolved target")
                    .qualified_name,
                expected
            );
        } else {
            assert!(calls.is_empty(), "a written captured binding must abstain");
        }
        assert_eq!(
            leaves_unbound(&generation, caller, reference),
            expected.is_none(),
            "{caller_name}"
        );
    }
}

#[test]
fn typescript_factory_return_edits_rebind_unchanged_receivers() {
    const CALLER: &str = "import { makeWorker as acquire } from './factory';\nclass Created { execute() {} }\nexport async function run() { const worker = await acquire(); const alias = worker; alias.execute(); }\n";
    const FACTORY: &str = "import { Worker as Created, Alternate as Changed } from './workers';\nexport async function makeWorker(): Promise<Created> { return new Created(); }\n";
    fn tree(factory: &str) -> Vec<(&str, &str, &str)> {
        vec![
            ("main.ts", "typescript", CALLER),
            ("factory.ts", "typescript", factory),
            (
                "workers.ts",
                "typescript",
                "export class Worker { execute() {} }\nexport class Alternate { execute() {} }\n",
            ),
            ("a.ts", "typescript", "export const a = 1;"),
            ("b.ts", "typescript", "export const b = 1;"),
            ("c.ts", "typescript", "export const c = 1;"),
            ("d.ts", "typescript", "export const d = 1;"),
            ("e.ts", "typescript", "export const e = 1;"),
            ("f.ts", "typescript", "export const f = 1;"),
        ]
    }
    fn assert_receiver(generation: &CodeIndexPublishedGenerationV1, target: Option<&str>) {
        let caller = &generation
            .symbols()
            .symbols
            .iter()
            .find(|symbol| symbol.qualified_name == "main.ts::run")
            .unwrap()
            .occurrence;
        let edges = generation
            .edges()
            .iter()
            .filter(|edge| {
                edge.from_occurrence == *caller
                    && edge.kind == RelationEdgeKindV1::Calls
                    && generation.symbols().symbols.iter().any(|symbol| {
                        symbol.occurrence == edge.to_occurrence && symbol.simple_name == "execute"
                    })
            })
            .collect::<Vec<_>>();
        if let Some(target) = target {
            assert_eq!(edges.len(), 1);
            let edge = edges[0];
            assert_eq!(
                edge.authority,
                tracedecay_domain::EdgeAuthorityV1::NameResolved
            );
            assert_eq!(
                &CALLER
                    [edge.evidence_span.start_byte as usize..edge.evidence_span.end_byte as usize],
                "alias.execute"
            );
            assert_eq!(
                generation
                    .symbols()
                    .symbols
                    .iter()
                    .find(|symbol| symbol.occurrence == edge.to_occurrence)
                    .unwrap()
                    .qualified_name,
                target
            );
            assert!(!leaves_unbound(generation, caller, "alias.execute"));
        } else {
            assert!(edges.is_empty());
            assert!(leaves_unbound(generation, caller, "alias.execute"));
        }
    }

    let owner = CodeIndexProductionOwnerV1::new(worker_config()).unwrap();
    let control = &UninterruptibleCodeIndexControlV1;
    let first = owner
        .build(request(&tree(FACTORY), 1100000), None, control)
        .unwrap();
    assert_receiver(&first, Some("workers.ts::Worker::execute"));
    let caller_file = first
        .files
        .iter()
        .find(|file| file.authority.logical_path == "main.ts")
        .unwrap()
        .extraction
        .file_occurrence_id
        .clone();
    let changed = FACTORY
        .replace("Promise<Created>", "Promise<Changed>")
        .replace("new Created()", "new Changed()");
    let changed_request = request_capturing(&tree(&changed), &["factory.ts"], 1_200_000);

    let second = owner.build(changed_request, Some(&first), control).unwrap();
    assert_receiver(&second, Some("workers.ts::Alternate::execute"));
    assert_eq!(
        second
            .files
            .iter()
            .find(|file| file.authority.logical_path == "main.ts")
            .unwrap()
            .extraction
            .file_occurrence_id,
        caller_file
    );

    let cold = CodeIndexProductionOwnerV1::new(worker_config())
        .unwrap()
        .build(request(&tree(&changed), 1200000), None, control)
        .unwrap();
    assert_eq!(answers(&second), answers(&cold));
    let unsupported = changed.replace("Promise<Changed>", "Promise<Created | Changed>");
    let unsupported_request = request_capturing(&tree(&unsupported), &["factory.ts"], 1_300_000);

    let third = owner
        .build(unsupported_request, Some(&second), control)
        .unwrap();
    assert_receiver(&third, None);
}
#[test]
fn local_shadowing_keeps_ambiguous_references_and_the_generic_census() {
    let clear =
        "import { scale } from './lib';\nexport function clear(): number { return scale(1); }\n";
    let shadowed = "import { scale } from './lib';\ndescribe('scope', () => {\n  function scale(x: number) { return x; }\n  function scale(x: number) { return x + 1; }\n  it('shadowed', () => { scale(1); });\n});\nexport function clear(): number { return scale(1); }\n";
    let tree = |app| {
        vec![
            ("web/app.ts", "typescript", app),
            (
                "web/lib.ts",
                "typescript",
                "export function scale(x: number) { return x * 2; }\n",
            ),
            ("web/a.ts", "typescript", "export const a = 1;\n"),
            ("web/b.ts", "typescript", "export const b = 1;\n"),
            ("web/c.ts", "typescript", "export const c = 1;\n"),
            ("web/d.ts", "typescript", "export const d = 1;\n"),
            ("web/e.ts", "typescript", "export const e = 1;\n"),
            ("web/f.ts", "typescript", "export const f = 1;\n"),
            ("web/g.ts", "typescript", "export const g = 1;\n"),
        ]
    };

    for (from, to, expected_ambiguous) in [(clear, shadowed, 1), (shadowed, clear, 0)] {
        let generation = assert_increment_matches_cold(&tree(from), &tree(to));
        assert_eq!(generation.statistics.ambiguous_name_drops, 0);
        assert_eq!(
            generation
                .unresolved_references()
                .filter(|(_, call)| {
                    call.kind == RelationEdgeKindV1::Calls
                        && call.ambiguous_local
                        && call.reference_name == "scale"
                })
                .count(),
            expected_ambiguous
        );
        assert_eq!(
            generation
                .edges
                .iter()
                .filter(|edge| edge.kind == RelationEdgeKindV1::Calls)
                .count(),
            1
        );
    }
}

#[test]
fn reuse_requires_matching_scope_content_language_and_occurrence() {
    let owner = CodeIndexProductionOwnerV1::new(worker_config()).unwrap();
    let control = &UninterruptibleCodeIndexControlV1;
    let tree = [("config.h", "c", "// shared header\n")];
    let parent = owner.build(request(&tree, 1100000), None, control).unwrap();
    let missing = request_capturing(&tree, &[], 1200000);
    let mut foreign = missing.clone();
    foreign.snapshot.worktree = Some(worker_id("other-checkout"));
    let mut changed_id = missing.clone();
    changed_id.snapshot.files[0].file_occurrence_id = worker_id("another-occurrence");
    let changed_language = request_capturing(&[("config.h", "cpp", tree[0].2)], &[], 1200000);
    let changed_content = request_capturing(&[("config.h", "c", "// new header\n")], &[], 1200000);
    for rejected in [foreign, changed_id, changed_language, changed_content] {
        assert!(matches!(
            owner.build(rejected, Some(&parent), control),
            Err(CodeIndexProductionErrorV1::Input(
                CodeIndexInputErrorV1::MissingCapturedFile
            ))
        ));
    }
    let next = owner.build(missing, Some(&parent), control).unwrap();
    assert!(Arc::ptr_eq(&parent.files[0], &next.files[0]));
}
