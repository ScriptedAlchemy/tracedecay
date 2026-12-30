//! Cross-file TypeScript edges through the import forms a monorepo actually
//! writes: workspace package names, tsconfig `paths` aliases (with
//! `extends`), dotted extensionless file names, and barrel re-exports. The
//! fixture is the redacted monorepo under the extraction crate's fixtures.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Arc;

use tracedecay_code_index::production::CodeIndexPublishedGenerationV1;
use tracedecay_domain::{EdgeAuthorityV1, RelationEdgeKindV1, SymbolOccurrenceId};

use crate::{
    cross_file_import_calls::publish_fixture_tree,
    production_orchestration::ActiveControl,
    support::{file_dependents, unbound_calls, unbound_calls_naming},
};

const FIXTURE_ROOT: &str = "../tracedecay-code-extraction/fixtures/typescript-monorepo";

fn published_fixture() -> Arc<CodeIndexPublishedGenerationV1> {
    publish_fixture_tree(Path::new(FIXTURE_ROOT), "ts-monorepo")
}

fn symbol(generation: &CodeIndexPublishedGenerationV1, qualified_name: &str) -> SymbolOccurrenceId {
    generation
        .symbols()
        .symbols
        .iter()
        .find(|symbol| symbol.qualified_name == qualified_name)
        .unwrap_or_else(|| panic!("missing symbol {qualified_name}"))
        .occurrence
        .clone()
}

/// The names of every call site that binds no edge, sorted.
fn unbound_names(generation: &CodeIndexPublishedGenerationV1) -> Vec<&str> {
    let mut names = unbound_calls(generation)
        .into_iter()
        .map(|call| call.reference_name.as_str())
        .collect::<Vec<_>>();
    names.sort_unstable();
    names
}

/// `(caller qualified name, call-site count)` for every name-resolved call
/// edge into `target`.
fn resolved_callers(
    generation: &CodeIndexPublishedGenerationV1,
    target: &SymbolOccurrenceId,
) -> BTreeMap<String, usize> {
    callers_with_authority(generation, target, EdgeAuthorityV1::NameResolved)
}

fn callers_with_authority(
    generation: &CodeIndexPublishedGenerationV1,
    target: &SymbolOccurrenceId,
    authority: EdgeAuthorityV1,
) -> BTreeMap<String, usize> {
    let names = generation
        .symbols()
        .symbols
        .iter()
        .map(|symbol| (symbol.occurrence.clone(), symbol.qualified_name.clone()))
        .collect::<BTreeMap<_, _>>();
    let mut callers = BTreeMap::new();
    for edge in generation.edges().iter().filter(|edge| {
        edge.to_occurrence == *target
            && edge.kind == RelationEdgeKindV1::Calls
            && edge.authority == authority
    }) {
        *callers
            .entry(names[&edge.from_occurrence].clone())
            .or_default() += 1;
    }
    callers
}

#[test]
fn workspace_package_alias_dotted_and_barrel_imports_bind_every_call_site() {
    let generation = published_fixture();
    let main = "apps/web/src/main.ts::main".to_owned();
    let test_case = "apps/web/test/report.helpers.test.ts::report helpers::joins rows".to_owned();

    // (a) `@fixture/shared` by manifest name, through `exports["."]` mapped
    // from `dist/` to `src/`, then through the barrel: `export * from` for
    // `format` (a blocklisted ubiquitous name that an explicit import still
    // binds), `export { sum as add } from` for `add`, and the `./math`
    // subpath export for `sum`.
    let format = symbol(&generation, "packages/shared/src/format.ts::format");
    assert_eq!(
        resolved_callers(&generation, &format),
        BTreeMap::from([(main.clone(), 2)])
    );
    let sum = symbol(&generation, "packages/shared/src/math.ts::sum");
    assert_eq!(
        resolved_callers(&generation, &sum),
        BTreeMap::from([(main.clone(), 2)])
    );

    // (b) `./report.helpers` and `../src/report.helpers` name
    // `report.helpers.ts`; four call sites across two files.
    let build_report = symbol(&generation, "apps/web/src/report.helpers.ts::buildReport");
    assert_eq!(
        resolved_callers(&generation, &build_report),
        BTreeMap::from([(main.clone(), 1), (test_case.clone(), 2)])
    );

    // (c) `./lib` resolves to `lib/index.ts`, whose `export { reexported }
    // from "./x"` forwards to the defining file.
    let reexported = symbol(&generation, "apps/web/src/lib/x.ts::reexported");
    assert_eq!(
        resolved_callers(&generation, &reexported),
        BTreeMap::from([(main.clone(), 1)])
    );

    // tsconfig `paths` from the nearest config, `extends` for the base.
    let widget = symbol(&generation, "apps/web/src/widgets/widget.ts::widget");
    assert_eq!(
        resolved_callers(&generation, &widget),
        BTreeMap::from([(main.clone(), 1)])
    );

    // The decoys share names with the unresolvable imports in `gaps.ts`; a
    // module-resolved import never falls back to name matching.
    for decoy in ["missing", "gone", "useState"] {
        let target = symbol(&generation, &format!("apps/web/src/decoys.ts::{decoy}"));
        assert!(
            resolved_callers(&generation, &target).is_empty(),
            "{decoy} binds nothing"
        );
    }
}

#[test]
fn cyclic_barrels_distinguish_diamond_exports_from_conflicts_and_shadows() {
    let root = tempfile::tempdir().expect("barrel fixture");
    for (path, source) in [
        (
            "leaf.ts",
            "export function shared() {}\nexport function chosen() {}\nexport function local() {}\n",
        ),
        (
            "left.ts",
            "export * from './barrel';\nexport * from './leaf';\nexport function clash() {}\n",
        ),
        (
            "right.ts",
            "export * from './leaf';\nexport function clash() {}\n",
        ),
        (
            "barrel.ts",
            "export * from './left';\nexport * from './right';\n\
             export function local() {}\nfunction chosen() {}\n\
             export { shared as chosen } from './leaf';\n",
        ),
        (
            "consumer.ts",
            "import { shared, clash, chosen, local, absent } from './barrel';\n\
             export function run() { shared(); clash(); chosen(); local(); absent(); }\n",
        ),
    ] {
        std::fs::write(root.path().join(path), source).expect("fixture source");
    }
    let generation = publish_fixture_tree(root.path(), "cyclic-barrels");
    let shared = symbol(&generation, "leaf.ts::shared");
    let local = symbol(&generation, "barrel.ts::local");
    let targets = generation
        .import_targets(&ActiveControl)
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(targets.len(), generation.imports().len());
    let imports = generation
        .imports()
        .iter()
        .zip(targets)
        .filter(|(binding, _)| binding.logical_path == "consumer.ts")
        .map(|(binding, target)| {
            let target = target.expect("TypeScript import");
            assert_eq!(target.path, Some("barrel.ts"));
            (binding.local_name.as_deref().unwrap(), target.symbol)
        })
        .collect::<BTreeMap<_, _>>();
    assert_eq!(
        imports,
        BTreeMap::from([
            ("shared", Some(shared.clone())),
            ("clash", None),
            ("chosen", Some(shared.clone())),
            ("local", Some(local.clone())),
            ("absent", None),
        ])
    );
    for (target, count) in [(shared, 2), (local, 1)] {
        assert_eq!(
            resolved_callers(&generation, &target),
            BTreeMap::from([("consumer.ts::run".to_owned(), count)])
        );
    }
    for decoy in [
        "left.ts::clash",
        "right.ts::clash",
        "barrel.ts::chosen",
        "leaf.ts::chosen",
        "leaf.ts::local",
    ] {
        assert!(resolved_callers(&generation, &symbol(&generation, decoy)).is_empty());
    }
    assert_eq!(unbound_names(&generation), ["absent", "clash"]);
}

/// `hops.ts` forwards its own bindings through a same-module export clause:
/// a declaration (`hopped`), a renamed declaration beside a same-named local
/// (`inner as renamed`), a local import (`relayTarget as relayed`), and a
/// local import of an unindexed module (`missing as relayedMissing`).
#[test]
fn same_module_export_clauses_bind_the_forwarded_binding() {
    let generation = published_fixture();
    let consume = "apps/web/src/hop-consumer.ts::consumeHops".to_owned();
    let test_file = "apps/web/test/shadowing.test.ts";

    let hopped = symbol(&generation, "apps/web/src/hops.ts::hopped");
    assert_eq!(
        resolved_callers(&generation, &hopped),
        BTreeMap::from([
            (consume.clone(), 1),
            (format!("{test_file}::hopped::calls the import"), 1),
        ])
    );
    let inner = symbol(&generation, "apps/web/src/hops.ts::inner");
    assert_eq!(
        resolved_callers(&generation, &inner),
        BTreeMap::from([(consume.clone(), 1)])
    );
    // The local `renamed` is not what `export { inner as renamed }` exports.
    let renamed = symbol(&generation, "apps/web/src/hops.ts::renamed");
    assert!(resolved_callers(&generation, &renamed).is_empty());
    let relay_target = symbol(&generation, "apps/web/src/hop-target.ts::relayTarget");
    assert_eq!(
        resolved_callers(&generation, &relay_target),
        BTreeMap::from([
            (consume.clone(), 1),
            (format!("{test_file}::calls the imported relay"), 1),
        ])
    );

    // `relayedMissing` forwards an import of a module that is not indexed:
    // no edge, and the call site keeps its reference.
    let unbound = unbound_names(&generation);
    assert!(unbound.contains(&"relayedMissing"), "{unbound:?}");
}

/// A test title is not a declaration, and a same-file declaration shadows an
/// import only inside the function scope that declares it.
#[test]
fn test_titles_and_out_of_scope_helpers_do_not_shadow_imports() {
    let generation = published_fixture();
    let test_file = "apps/web/test/shadowing.test.ts";

    for title in ["hopped", "relayed"] {
        let describe = symbol(&generation, &format!("{test_file}::{title}"));
        for authority in [EdgeAuthorityV1::SyntaxExact, EdgeAuthorityV1::NameResolved] {
            assert!(
                callers_with_authority(&generation, &describe, authority).is_empty(),
                "describe({title:?}) is no call target"
            );
        }
    }
    let helper = symbol(&generation, &format!("{test_file}::relayed::relayed"));
    assert_eq!(
        callers_with_authority(&generation, &helper, EdgeAuthorityV1::SyntaxExact),
        BTreeMap::from([(format!("{test_file}::relayed::calls the local helper"), 1)])
    );
    let relay_target = symbol(&generation, "apps/web/src/hop-target.ts::relayTarget");
    assert!(
        !resolved_callers(&generation, &relay_target)
            .contains_key(&format!("{test_file}::relayed::calls the local helper")),
        "the in-scope helper shadows the import"
    );
}

#[test]
fn default_and_namespace_imports_bind_every_call_site() {
    let generation = published_fixture();
    let defaults = "apps/web/src/consumers.ts::consumeDefaults".to_owned();
    let namespaces = "apps/web/src/consumers.ts::consumeNamespaces".to_owned();

    // Default imports: `export default function` (directly and through
    // `relay.ts`, which default-exports its own default import of it),
    // `export default <name>`, `export { impl as default }`, and
    // `export { default as welcome } from` reached both by name and as a
    // namespace member of the barrel.
    for (target, expected) in [
        ("apps/web/src/defaults/greet.ts::greet", 2),
        ("apps/web/src/defaults/farewell.ts::farewell", 1),
        ("apps/web/src/defaults/aliased.ts::aliasedImpl", 1),
        ("apps/web/src/defaults/welcome.ts::welcome", 2),
    ] {
        assert_eq!(
            resolved_callers(&generation, &symbol(&generation, target)),
            BTreeMap::from([(defaults.clone(), expected)]),
            "{target}"
        );
    }

    // Namespace members: a relative `import * as`, a nested `export * as`
    // namespace behind a workspace package, and a named import of that
    // namespace.
    for target in [
        "apps/web/src/tools.ts::sharpen",
        "packages/shared/src/strings.ts::upper",
        "packages/shared/src/strings.ts::lower",
    ] {
        assert_eq!(
            resolved_callers(&generation, &symbol(&generation, target)),
            BTreeMap::from([(namespaces.clone(), 1)]),
            "{target}"
        );
    }

    // `export * from` never forwards `default`, a namespace without the
    // member binds nothing, and a member of an external namespace is not
    // bound to the same-named project decoy.
    for target in [
        "packages/shared/src/defaulted.ts::defaulted",
        "apps/web/src/decoys.ts::absentMember",
        "apps/web/src/decoys.ts::useState",
    ] {
        assert!(
            resolved_callers(&generation, &symbol(&generation, target)).is_empty(),
            "{target} binds nothing"
        );
    }
}

#[test]
fn file_dependents_list_every_importing_file_and_keep_unbound_imports() {
    let generation = published_fixture();

    let (dependents, unresolved) = file_dependents(&generation, "packages/shared/src/format.ts");
    assert_eq!(
        dependents,
        BTreeSet::from(["apps/web/src/main.ts".to_owned()])
    );
    assert!(!unresolved);

    let (dependents, unresolved) = file_dependents(&generation, "apps/web/src/report.helpers.ts");
    assert_eq!(
        dependents,
        BTreeSet::from([
            "apps/web/src/main.ts".to_owned(),
            "apps/web/test/report.helpers.test.ts".to_owned(),
        ])
    );
    assert!(!unresolved);

    let (dependents, unresolved) = file_dependents(&generation, "apps/web/src/lib/x.ts");
    assert_eq!(
        dependents,
        BTreeSet::from(["apps/web/src/main.ts".to_owned()])
    );
    assert!(!unresolved);

    // `gaps.ts` imports `missing` from a module that is not indexed and
    // `gone` from a workspace subpath the package does not export: the empty
    // dependent list for the same-named decoys is incomplete.
    let (dependents, unresolved) = file_dependents(&generation, "apps/web/src/decoys.ts");
    assert!(dependents.is_empty());
    assert!(
        unresolved,
        "unbound project imports must keep their references"
    );
    // `consumers.ts` adds a namespace without the member (`absentMember`).
    for name in ["missing", "gone", "absentMember"] {
        let target = symbol(&generation, &format!("apps/web/src/decoys.ts::{name}"));
        assert!(
            !unbound_calls_naming(&generation, &[target]).is_empty(),
            "{name}"
        );
    }

    for file in [
        "apps/web/src/defaults/welcome.ts",
        "apps/web/src/tools.ts",
        "packages/shared/src/strings.ts",
    ] {
        let (dependents, unresolved) = file_dependents(&generation, file);
        assert_eq!(
            dependents,
            BTreeSet::from(["apps/web/src/consumers.ts".to_owned()]),
            "{file}"
        );
        assert!(!unresolved, "{file}");
    }

    // A default import through a barrel's `export *` names project code that
    // does not export it: no dependent, and the call stays unbound.
    let (dependents, unresolved) = file_dependents(&generation, "packages/shared/src/defaulted.ts");
    assert!(dependents.is_empty());
    assert!(unresolved);
}

#[test]
fn typescript_unbindable_project_calls_keep_their_references() {
    let generation = published_fixture();
    let unbound = unbound_names(&generation);
    for name in [
        "defaulted",
        "gone",
        "missing",
        "relayedMissing",
        "tools.absentMember",
    ] {
        assert!(unbound.contains(&name), "{name} in {unbound:?}");
    }
}

#[test]
fn tsconfig_out_dir_prefers_the_longest_match_then_the_first_declaration() {
    let root = tempfile::tempdir().expect("overlapping tsconfig outputs");
    for (config, source, output) in [
        ("tsconfig.base.json", "src", "dist"),
        ("tsconfig.browser.json", "web", "dist/browser"),
        ("tsconfig.legacy.json", "legacy", "dist/browser"),
    ] {
        std::fs::write(
            root.path().join(config),
            format!(r#"{{"compilerOptions":{{"rootDir":"{source}","outDir":"{output}"}}}}"#),
        )
        .expect("tsconfig");
    }
    for dir in ["src/browser", "web", "legacy"] {
        let dir = root.path().join(dir);
        std::fs::create_dir_all(&dir).expect("source directory");
        std::fs::write(dir.join("view.ts"), "export function renderView() {}\n").expect("view");
    }
    std::fs::write(
        root.path().join("app.ts"),
        "import { renderView } from './dist/browser/view';\n\
         export function main() { renderView(); }\n",
    )
    .expect("importer");

    let generation = publish_fixture_tree(root.path(), "overlapping-tsconfig-outputs");
    let target = symbol(&generation, "web/view.ts::renderView");
    assert_eq!(
        resolved_callers(&generation, &target),
        BTreeMap::from([("app.ts::main".to_owned(), 1)])
    );
    for dir in ["src/browser", "legacy"] {
        let decoy = symbol(&generation, &format!("{dir}/view.ts::renderView"));
        assert!(
            resolved_callers(&generation, &decoy).is_empty(),
            "{dir}/view.ts must stay unbound"
        );
    }
}

/// webpack-external-import compiles with `babel src -d .`. A factory
/// that `require`s the published path and `new`s the class must still
/// bind while only the source tree is indexed.
#[test]
fn published_root_require_binds_src_constructor() {
    let root = tempfile::tempdir().expect("published-root fixture");
    std::fs::create_dir_all(root.path().join("src/webpack")).expect("src/webpack");
    std::fs::create_dir_all(root.path().join("manual/webpack")).expect("manual/webpack");
    std::fs::write(
        root.path().join("package.json"),
        "{\n  \"name\": \"webpack-external-import\",\n  \"files\": [\"webpack\", \"index.js\"],\n  \
         \"scripts\": { \"compile\": \"babel src -d .\" }\n}\n",
    )
    .expect("declared babel mapping");
    std::fs::write(
        root.path().join("src/webpack/index.js"),
        "class URLImportPlugin {\n  constructor(opts) { this.opts = opts; }\n}\n\
         module.exports = URLImportPlugin;\n",
    )
    .expect("plugin source");
    std::fs::write(
        root.path().join("manual/webpack/webpackConfigFactory.js"),
        "const URLImportPlugin = require(\"../../webpack\");\n\
         module.exports = (siteId) => {\n\
           return new URLImportPlugin({ manifestName: `website-${siteId}` });\n\
         };\n",
    )
    .expect("factory source");

    let generation =
        crate::cross_file_import_calls::publish_fixture_tree(root.path(), "published-root-require");
    let target = symbol(&generation, "src/webpack/index.js::URLImportPlugin");
    let callers = resolved_callers(&generation, &target);
    assert!(
        callers
            .keys()
            .any(|name| name.contains("webpackConfigFactory.js")),
        "new URLImportPlugin after require(\"../../webpack\") must bind: {callers:?}"
    );
}

/// An undeclared relative specifier must not invent a `src/` edge. `app.ts`
/// importing `./foo` next to `src/foo.ts` is a missing module, not a
/// published-root mapping, even when a root `package.json` exists.
#[test]
fn undeclared_missing_relative_stays_unresolved() {
    let root = tempfile::tempdir().expect("undeclared-relative fixture");
    std::fs::create_dir_all(root.path().join("src")).expect("src");
    std::fs::write(
        root.path().join("package.json"),
        "{\n  \"name\": \"app\",\n  \"main\": \"index.js\"\n}\n",
    )
    .expect("package manifest");
    std::fs::write(
        root.path().join("src/foo.ts"),
        "export function foo() { return 1; }\n",
    )
    .expect("src foo");
    std::fs::write(
        root.path().join("app.ts"),
        "import { foo } from './foo';\nfoo();\n",
    )
    .expect("app source");

    let generation =
        crate::cross_file_import_calls::publish_fixture_tree(root.path(), "undeclared-relative");
    let unresolved = unbound_names(&generation);
    assert!(
        unresolved.contains(&"foo"),
        "undeclared ./foo must stay unresolved, not bind src/foo.ts: {unresolved:?}"
    );
    let foo = symbol(&generation, "src/foo.ts::foo");
    let inbound = generation
        .edges()
        .iter()
        .filter(|edge| edge.to_occurrence == foo)
        .count();
    assert_eq!(
        inbound, 0,
        "undeclared ./foo must not invent an edge to src/foo.ts"
    );
}

/// `echo babel src -d dist` mentions the compiler as an argument. That is
/// not a declared mapping, so `./dist/foo` stays unresolved.
#[test]
fn echo_babel_script_does_not_declare_mapping() {
    let root = tempfile::tempdir().expect("echo-babel fixture");
    std::fs::create_dir_all(root.path().join("src")).expect("src");
    std::fs::write(
        root.path().join("package.json"),
        "{\n  \"name\": \"app\",\n  \"files\": [\"dist\"],\n  \
         \"scripts\": { \"hint\": \"echo babel src -d dist\" }\n}\n",
    )
    .expect("echo babel script");
    std::fs::write(
        root.path().join("src/foo.ts"),
        "export function foo() { return 1; }\n",
    )
    .expect("source");
    std::fs::write(
        root.path().join("app.ts"),
        "import { foo } from './dist/foo';\nfoo();\n",
    )
    .expect("importer");

    let generation =
        crate::cross_file_import_calls::publish_fixture_tree(root.path(), "echo-babel-script");
    let target = symbol(&generation, "src/foo.ts::foo");
    assert!(
        resolved_callers(&generation, &target).is_empty(),
        "echo babel src -d dist must not invent src/foo.ts"
    );
}

/// `./dist/foo` is not `src/foo` without a `rootDir`/`outDir` (or babel)
/// mapping, even when `src/foo.ts` exists.
#[test]
fn undeclared_dist_stays_unresolved() {
    let root = tempfile::tempdir().expect("undeclared-dist fixture");
    std::fs::create_dir_all(root.path().join("src")).expect("src");
    std::fs::write(
        root.path().join("package.json"),
        "{\n  \"name\": \"app\",\n  \"files\": [\"dist\"]\n}\n",
    )
    .expect("package manifest");
    std::fs::write(
        root.path().join("src/foo.ts"),
        "export function foo() { return 1; }\n",
    )
    .expect("source");
    std::fs::write(
        root.path().join("app.ts"),
        "import { foo } from './dist/foo';\nfoo();\n",
    )
    .expect("importer");

    let generation =
        crate::cross_file_import_calls::publish_fixture_tree(root.path(), "undeclared-dist");
    let target = symbol(&generation, "src/foo.ts::foo");
    assert!(
        resolved_callers(&generation, &target).is_empty(),
        "undeclared ./dist/foo must not invent src/foo.ts"
    );
}

/// Comments inside `compilerOptions` are part of the pair the resolver decodes.
/// A `//` inside a string is not a comment.
#[test]
fn comments_inside_compiler_options_keep_path_aliases() {
    let root = tempfile::tempdir().expect("commented tsconfig fixture");
    std::fs::create_dir_all(root.path().join("src/lib")).expect("source directories");
    for (path, source) in [
        (
            "tsconfig.json",
            r#"{
  "compilerOptions": {
    // The alias below /* is not closed here
    "baseUrl": ".",
    /* "paths": { "@lib/*": ["./missing/*"] }, */
    "sourceRoot": "https://example.test/src",
    "paths": {
      "@lib/*": ["./src/lib/*"] // trailing
    }
  }
}
"#,
        ),
        ("src/lib/tool.ts", "export function tool() {}\n"),
        (
            "src/main.ts",
            "import { tool } from '@lib/tool';\nexport function run() { tool(); }\n",
        ),
    ] {
        std::fs::write(root.path().join(path), source).expect("fixture source");
    }
    let generation = publish_fixture_tree(root.path(), "commented-compiler-options");
    let tool = symbol(&generation, "src/lib/tool.ts::tool");
    assert_eq!(
        resolved_callers(&generation, &tool),
        BTreeMap::from([("src/main.ts::run".to_owned(), 1)])
    );
}

/// An explicit tsconfig `rootDir`/`outDir` pair is a compiler mapping:
/// `import from "./dist/foo"` binds `src/foo.ts`.
#[test]
fn tsconfig_out_dir_require_binds_root_dir_source() {
    let root = tempfile::tempdir().expect("tsconfig-mapping fixture");
    std::fs::create_dir_all(root.path().join("src")).expect("src");
    std::fs::write(
        root.path().join("tsconfig.json"),
        "{\n  \"compilerOptions\": { \"rootDir\": \"src\", \"outDir\": \"dist\" }\n}\n",
    )
    .expect("tsconfig");
    std::fs::write(
        root.path().join("src/foo.ts"),
        "export function foo() { return 1; }\n",
    )
    .expect("source");
    std::fs::write(
        root.path().join("app.ts"),
        "import { foo } from './dist/foo';\nfoo();\n",
    )
    .expect("importer");

    let generation =
        crate::cross_file_import_calls::publish_fixture_tree(root.path(), "tsconfig-out-dir");
    let target = symbol(&generation, "src/foo.ts::foo");
    let callers = resolved_callers(&generation, &target);
    assert!(
        callers.keys().any(|name| name.contains("app.ts")),
        "declared outDir must bind ./dist/foo to src/foo.ts: {callers:?}"
    );
}

/// A `noEmit` tsconfig type-checks only; its `outDir` is not a published
/// JavaScript tree, so `./dist/foo` stays unresolved.
#[test]
fn no_emit_tsconfig_does_not_declare_mapping() {
    let root = tempfile::tempdir().expect("no-emit fixture");
    std::fs::create_dir_all(root.path().join("src")).expect("src");
    std::fs::write(
        root.path().join("tsconfig.json"),
        "{\n  \"compilerOptions\": { \"rootDir\": \"src\", \"outDir\": \"dist\", \"noEmit\": true }\n}\n",
    )
    .expect("no-emit tsconfig");
    std::fs::write(
        root.path().join("src/foo.ts"),
        "export function foo() { return 1; }\n",
    )
    .expect("source");
    std::fs::write(
        root.path().join("app.ts"),
        "import { foo } from './dist/foo';\nfoo();\n",
    )
    .expect("importer");

    let generation = crate::cross_file_import_calls::publish_fixture_tree(root.path(), "no-emit");
    let target = symbol(&generation, "src/foo.ts::foo");
    assert!(
        resolved_callers(&generation, &target).is_empty(),
        "noEmit outDir must not invent src/foo.ts"
    );
}

/// A compiler invoked through a package runner still declares the mapping:
/// `npx babel src -d dist` binds `./dist/foo` to `src/foo.ts`.
#[test]
fn runner_invoked_babel_declares_mapping() {
    let root = tempfile::tempdir().expect("runner-babel fixture");
    std::fs::create_dir_all(root.path().join("src")).expect("src");
    std::fs::write(
        root.path().join("package.json"),
        "{\n  \"name\": \"app\",\n  \"scripts\": { \"compile\": \"npx babel src -d dist\" }\n}\n",
    )
    .expect("runner babel script");
    std::fs::write(
        root.path().join("src/foo.ts"),
        "export function foo() { return 1; }\n",
    )
    .expect("source");
    std::fs::write(
        root.path().join("app.ts"),
        "import { foo } from './dist/foo';\nfoo();\n",
    )
    .expect("importer");

    let generation =
        crate::cross_file_import_calls::publish_fixture_tree(root.path(), "runner-babel");
    let target = symbol(&generation, "src/foo.ts::foo");
    let callers = resolved_callers(&generation, &target);
    assert!(
        callers.keys().any(|name| name.contains("app.ts")),
        "npx babel src -d dist must bind ./dist/foo to src/foo.ts: {callers:?}"
    );
}

/// A nested package is a claim boundary: the root `babel src -d .` mapping
/// does not rewrite a missing file inside `packages/widget`, even when the
/// `src/` mirror of that path exists.
#[test]
fn nested_package_missing_file_is_not_claimed_by_root_mapping() {
    let root = tempfile::tempdir().expect("nested-package fixture");
    std::fs::create_dir_all(root.path().join("src/packages/widget")).expect("src mirror");
    std::fs::create_dir_all(root.path().join("packages/widget")).expect("nested package");
    std::fs::write(
        root.path().join("package.json"),
        "{\n  \"name\": \"app\",\n  \"scripts\": { \"compile\": \"babel src -d .\" }\n}\n",
    )
    .expect("root babel script");
    std::fs::write(
        root.path().join("packages/widget/package.json"),
        "{\n  \"name\": \"@app/widget\"\n}\n",
    )
    .expect("nested package manifest");
    std::fs::write(
        root.path().join("src/packages/widget/foo.ts"),
        "export function foo() { return 1; }\n",
    )
    .expect("mirrored source");
    std::fs::write(
        root.path().join("packages/widget/user.ts"),
        "import { foo } from './foo';\nfoo();\n",
    )
    .expect("nested importer");

    let generation =
        crate::cross_file_import_calls::publish_fixture_tree(root.path(), "nested-package");
    let unresolved = unbound_names(&generation);
    assert!(
        unresolved.contains(&"foo"),
        "nested package ./foo must stay unresolved: {unresolved:?}"
    );
    let target = symbol(&generation, "src/packages/widget/foo.ts::foo");
    assert!(
        resolved_callers(&generation, &target).is_empty(),
        "root mapping must not claim a nested package's missing file"
    );
}

/// A `babel src -d ..` build emits into the parent directory, but it still
/// must not claim a sibling package's missing files.
#[test]
fn sibling_package_missing_file_is_not_claimed_by_parent_dir_mapping() {
    let root = tempfile::tempdir().expect("sibling-package fixture");
    std::fs::create_dir_all(root.path().join("packages/widget/src/other")).expect("src mirror");
    std::fs::create_dir_all(root.path().join("packages/other")).expect("sibling package");
    std::fs::write(
        root.path().join("packages/widget/package.json"),
        "{\n  \"name\": \"@app/widget\",\n  \"scripts\": { \"compile\": \"babel src -d ..\" }\n}\n",
    )
    .expect("widget babel script");
    std::fs::write(
        root.path().join("packages/other/package.json"),
        "{\n  \"name\": \"@app/other\"\n}\n",
    )
    .expect("sibling package manifest");
    std::fs::write(
        root.path().join("packages/widget/src/other/foo.ts"),
        "export function foo() { return 1; }\n",
    )
    .expect("mirrored source");
    std::fs::write(
        root.path().join("packages/other/user.ts"),
        "import { foo } from './foo';\nfoo();\n",
    )
    .expect("sibling importer");

    let generation =
        crate::cross_file_import_calls::publish_fixture_tree(root.path(), "sibling-package");
    let target = symbol(&generation, "packages/widget/src/other/foo.ts::foo");
    assert!(
        resolved_callers(&generation, &target).is_empty(),
        "sibling package missing file must stay unresolved, not bind widget's src mirror"
    );
}

/// `exports.Name = Local` forwards a local binding as a named CommonJS
/// export, so a destructured require followed by `new` binds the
/// constructor's caller.
#[test]
fn named_commonjs_export_binds_constructor_require() {
    let root = tempfile::tempdir().expect("named-cjs-export fixture");
    std::fs::create_dir_all(root.path().join("src")).expect("src");
    std::fs::write(
        root.path().join("src/plugin.js"),
        "class Internal {}\nexports.Plugin = Internal;\n",
    )
    .expect("plugin source");
    std::fs::write(
        root.path().join("src/factory.js"),
        "const { Plugin } = require('./plugin');\nmodule.exports = () => new Plugin();\n",
    )
    .expect("factory source");

    let generation =
        crate::cross_file_import_calls::publish_fixture_tree(root.path(), "named-cjs-export");
    let target = symbol(&generation, "src/plugin.js::Internal");
    let callers = resolved_callers(&generation, &target);
    assert!(
        callers.keys().any(|name| name.contains("factory.js")),
        "new Plugin after require(\"./plugin\") must bind through exports.Plugin: {callers:?}"
    );
}

/// Type-only imports still produce Uses from the methods that name the
/// class. Callers of that class must list those methods.
#[test]
fn type_imported_class_has_usage_callers() {
    let root = tempfile::tempdir().expect("type-import fixture");
    std::fs::create_dir_all(root.path().join("src")).expect("src");
    std::fs::write(
        root.path().join("src/Compiler.ts"),
        "export class Compiler {\n  run() {}\n}\n",
    )
    .expect("compiler source");
    std::fs::write(
        root.path().join("src/JsonpTemplatePlugin.ts"),
        "import type { Compiler } from './Compiler';\n\
         export default class JsonpTemplatePlugin {\n\
           apply(compiler: Compiler) {\n\
             compiler.run();\n\
           }\n\
         }\n",
    )
    .expect("plugin source");

    let generation =
        crate::cross_file_import_calls::publish_fixture_tree(root.path(), "type-import-compiler");
    let target = symbol(&generation, "src/Compiler.ts::Compiler");
    let inbound = generation
        .edges()
        .iter()
        .filter(|edge| edge.to_occurrence == target)
        .map(|edge| format!("{:?} {:?}", edge.kind, edge.authority))
        .collect::<Vec<_>>();
    let names = generation
        .symbols()
        .symbols
        .iter()
        .map(|symbol| (symbol.occurrence.clone(), symbol.qualified_name.clone()))
        .collect::<std::collections::BTreeMap<_, _>>();
    let walked = generation
        .edges()
        .iter()
        .filter(|edge| edge.to_occurrence == target && edge.kind == RelationEdgeKindV1::Uses)
        .filter_map(|edge| names.get(&edge.from_occurrence).cloned())
        .collect::<Vec<_>>();
    assert!(
        walked
            .iter()
            .any(|name| name.contains("JsonpTemplatePlugin") || name.contains("apply")),
        "type-imported Compiler must walk apply through Uses: walked={walked:?} inbound={inbound:?}"
    );
}
