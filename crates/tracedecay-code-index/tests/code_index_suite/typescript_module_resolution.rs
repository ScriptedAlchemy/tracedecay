//! Cross-file TypeScript edges through the import forms a monorepo actually
//! writes: workspace package names, tsconfig `paths` aliases (with
//! `extends`), dotted extensionless file names, and barrel re-exports. The
//! fixture is the redacted monorepo under the extraction crate's fixtures.

use std::collections::BTreeMap;
use std::path::Path;

use tracedecay_code_index::production::CodeIndexPublishedGenerationV1;
use tracedecay_domain::{EdgeAuthorityV1, RelationEdgeKindV1, SymbolOccurrenceId};

use crate::{
    production_orchestration::ActiveControl,
    support::{
        endpoint, file_dependents, fixture_files, publish, symbol, unbound_calls,
        unbound_calls_naming,
    },
};

const FIXTURE_ROOT: &str = "../tracedecay-code-extraction/fixtures/typescript-monorepo";

const FOO: (&str, &str) = ("src/foo.ts", "export function foo() { return 1; }\n");

fn published_fixture() -> CodeIndexPublishedGenerationV1 {
    publish(&fixture_files(Path::new(FIXTURE_ROOT)))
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
fn resolved_callers<'g>(
    generation: &'g CodeIndexPublishedGenerationV1,
    target: &SymbolOccurrenceId,
) -> BTreeMap<&'g str, usize> {
    callers_with_authority(generation, target, EdgeAuthorityV1::NameResolved)
}

fn callers_with_authority<'g>(
    generation: &'g CodeIndexPublishedGenerationV1,
    target: &SymbolOccurrenceId,
    authority: EdgeAuthorityV1,
) -> BTreeMap<&'g str, usize> {
    let mut callers = BTreeMap::new();
    for edge in generation.edges().iter().filter(|edge| {
        edge.to_occurrence == *target
            && edge.kind == RelationEdgeKindV1::Calls
            && edge.authority == authority
    }) {
        let caller = endpoint(generation, &edge.from_occurrence);
        *callers.entry(caller.qualified_name.as_str()).or_default() += 1;
    }
    callers
}

#[test]
fn workspace_package_alias_dotted_and_barrel_imports_bind_every_call_site() {
    let generation = published_fixture();
    let main = "apps/web/src/main.ts::main";
    let test_case = "apps/web/test/report.helpers.test.ts::report helpers::joins rows";

    // (a) `@fixture/shared` by manifest name, through `exports["."]` mapped
    // from `dist/` to `src/`, then through the barrel: `export * from` for
    // `format` (a blocklisted ubiquitous name that an explicit import still
    // binds), `export { sum as add } from` for `add`, and the `./math`
    // subpath export for `sum`.
    let format = symbol(&generation, "packages/shared/src/format.ts::format");
    assert_eq!(
        resolved_callers(&generation, &format),
        BTreeMap::from([(main, 2)])
    );
    let sum = symbol(&generation, "packages/shared/src/math.ts::sum");
    assert_eq!(
        resolved_callers(&generation, &sum),
        BTreeMap::from([(main, 2)])
    );

    // (b) `./report.helpers` and `../src/report.helpers` name
    // `report.helpers.ts`; four call sites across two files.
    let build_report = symbol(&generation, "apps/web/src/report.helpers.ts::buildReport");
    assert_eq!(
        resolved_callers(&generation, &build_report),
        BTreeMap::from([(main, 1), (test_case, 2)])
    );

    // (c) `./lib` resolves to `lib/index.ts`, whose `export { reexported }
    // from "./x"` forwards to the defining file.
    let reexported = symbol(&generation, "apps/web/src/lib/x.ts::reexported");
    assert_eq!(
        resolved_callers(&generation, &reexported),
        BTreeMap::from([(main, 1)])
    );

    // tsconfig `paths` from the nearest config, `extends` for the base.
    let widget = symbol(&generation, "apps/web/src/widgets/widget.ts::widget");
    assert_eq!(
        resolved_callers(&generation, &widget),
        BTreeMap::from([(main, 1)])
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
    let generation = publish(&[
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
    ]);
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
            BTreeMap::from([("consumer.ts::run", count)])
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
    let consume = "apps/web/src/hop-consumer.ts::consumeHops";

    let hopped = symbol(&generation, "apps/web/src/hops.ts::hopped");
    assert_eq!(
        resolved_callers(&generation, &hopped),
        BTreeMap::from([
            (consume, 1),
            (
                "apps/web/test/shadowing.test.ts::hopped::calls the import",
                1,
            ),
        ])
    );
    let inner = symbol(&generation, "apps/web/src/hops.ts::inner");
    assert_eq!(
        resolved_callers(&generation, &inner),
        BTreeMap::from([(consume, 1)])
    );
    // The local `renamed` is not what `export { inner as renamed }` exports.
    let renamed = symbol(&generation, "apps/web/src/hops.ts::renamed");
    assert!(resolved_callers(&generation, &renamed).is_empty());
    let relay_target = symbol(&generation, "apps/web/src/hop-target.ts::relayTarget");
    assert_eq!(
        resolved_callers(&generation, &relay_target),
        BTreeMap::from([
            (consume, 1),
            (
                "apps/web/test/shadowing.test.ts::calls the imported relay",
                1,
            ),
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
    let shadowed = "apps/web/test/shadowing.test.ts::relayed::calls the local helper";
    assert_eq!(
        callers_with_authority(&generation, &helper, EdgeAuthorityV1::SyntaxExact),
        BTreeMap::from([(shadowed, 1)])
    );
    let relay_target = symbol(&generation, "apps/web/src/hop-target.ts::relayTarget");
    assert!(
        !resolved_callers(&generation, &relay_target).contains_key(shadowed),
        "the in-scope helper shadows the import"
    );
}

#[test]
fn default_and_namespace_imports_bind_every_call_site() {
    let generation = published_fixture();
    let defaults = "apps/web/src/consumers.ts::consumeDefaults";
    let namespaces = "apps/web/src/consumers.ts::consumeNamespaces";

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
            BTreeMap::from([(defaults, expected)]),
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
            BTreeMap::from([(namespaces, 1)]),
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

    // `gaps.ts` imports `missing` from a module that is not indexed and `gone`
    // from a workspace subpath the package does not export, so the empty list
    // for the same-named decoys is incomplete. A default import through a
    // barrel's `export *` names project code that does not export it.
    let main = "apps/web/src/main.ts";
    let consumers = "apps/web/src/consumers.ts";
    for (file, importers, incomplete) in [
        ("packages/shared/src/format.ts", &[main][..], false),
        (
            "apps/web/src/report.helpers.ts",
            &[main, "apps/web/test/report.helpers.test.ts"],
            false,
        ),
        ("apps/web/src/lib/x.ts", &[main], false),
        ("apps/web/src/decoys.ts", &[], true),
        ("apps/web/src/defaults/welcome.ts", &[consumers], false),
        ("apps/web/src/tools.ts", &[consumers], false),
        ("packages/shared/src/strings.ts", &[consumers], false),
        ("packages/shared/src/defaulted.ts", &[], true),
    ] {
        let expected = importers.iter().map(|path| (*path).to_owned()).collect();
        assert_eq!(
            file_dependents(&generation, file),
            (expected, incomplete),
            "{file}"
        );
    }
    // `consumers.ts` adds a namespace without the member (`absentMember`).
    for name in ["missing", "gone", "absentMember"] {
        let target = symbol(&generation, &format!("apps/web/src/decoys.ts::{name}"));
        assert!(
            !unbound_calls_naming(&generation, &[target]).is_empty(),
            "{name}"
        );
    }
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
    let view = "export function renderView() {}\n";
    let config = |source: &str, output: &str| {
        format!(r#"{{"compilerOptions":{{"rootDir":"{source}","outDir":"{output}"}}}}"#)
    };
    let generation = publish(&[
        ("tsconfig.base.json", config("src", "dist").as_str()),
        (
            "tsconfig.browser.json",
            config("web", "dist/browser").as_str(),
        ),
        (
            "tsconfig.legacy.json",
            config("legacy", "dist/browser").as_str(),
        ),
        ("src/browser/view.ts", view),
        ("web/view.ts", view),
        ("legacy/view.ts", view),
        (
            "app.ts",
            "import { renderView } from './dist/browser/view';\n\
             export function main() { renderView(); }\n",
        ),
    ]);
    let target = symbol(&generation, "web/view.ts::renderView");
    assert_eq!(
        resolved_callers(&generation, &target),
        BTreeMap::from([("app.ts::main", 1)])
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
    let generation = publish(&[
        (
            "package.json",
            "{\n  \"name\": \"webpack-external-import\",\n  \"files\": [\"webpack\", \"index.js\"],\n  \
             \"scripts\": { \"compile\": \"babel src -d .\" }\n}\n",
        ),
        (
            "src/webpack/index.js",
            "class URLImportPlugin {\n  constructor(opts) { this.opts = opts; }\n}\n\
             module.exports = URLImportPlugin;\n",
        ),
        (
            "manual/webpack/webpackConfigFactory.js",
            "const URLImportPlugin = require(\"../../webpack\");\n\
             module.exports = (siteId) => {\n\
               return new URLImportPlugin({ manifestName: `website-${siteId}` });\n\
             };\n",
        ),
    ]);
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
    let generation = publish(&[
        (
            "package.json",
            "{\n  \"name\": \"app\",\n  \"main\": \"index.js\"\n}\n",
        ),
        FOO,
        ("app.ts", "import { foo } from './foo';\nfoo();\n"),
    ]);
    assert_eq!(unbound_names(&generation), ["foo"]);
    let foo = symbol(&generation, "src/foo.ts::foo");
    assert!(
        !generation
            .edges()
            .iter()
            .any(|edge| edge.to_occurrence == foo),
        "undeclared ./foo must not invent an edge to src/foo.ts"
    );
}

/// `./dist/foo` names `src/foo.ts` only when a build declares that mapping: a
/// tsconfig `rootDir`/`outDir` pair that emits, or a script that runs babel.
#[test]
fn only_a_declared_build_maps_dist_to_its_source() {
    for (path, manifest, maps) in [
        (
            "tsconfig.json",
            r#"{ "compilerOptions": { "rootDir": "src", "outDir": "dist" } }"#,
            true,
        ),
        // A `noEmit` config only checks types.
        (
            "tsconfig.json",
            r#"{ "compilerOptions": { "rootDir": "src", "outDir": "dist", "noEmit": true } }"#,
            false,
        ),
        // A package runner still runs the compiler.
        (
            "package.json",
            r#"{ "name": "app", "scripts": { "compile": "npx babel src -d dist" } }"#,
            true,
        ),
        // `echo` only mentions it.
        (
            "package.json",
            r#"{ "name": "app", "files": ["dist"], "scripts": { "hint": "echo babel src -d dist" } }"#,
            false,
        ),
        (
            "package.json",
            r#"{ "name": "app", "files": ["dist"] }"#,
            false,
        ),
    ] {
        let generation = publish(&[
            (path, manifest),
            FOO,
            ("app.ts", "import { foo } from './dist/foo';\nfoo();\n"),
        ]);
        let target = symbol(&generation, "src/foo.ts::foo");
        let callers = resolved_callers(&generation, &target);
        assert_eq!(!callers.is_empty(), maps, "{manifest}: {callers:?}");
        assert!(callers.keys().all(|name| name.contains("app.ts")));
    }
}

/// Comments inside `compilerOptions` are part of the pair the resolver decodes.
/// A `//` inside a string is not a comment.
#[test]
fn comments_inside_compiler_options_keep_path_aliases() {
    let generation = publish(&[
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
    ]);
    let tool = symbol(&generation, "src/lib/tool.ts::tool");
    assert_eq!(
        resolved_callers(&generation, &tool),
        BTreeMap::from([("src/main.ts::run", 1)])
    );
}

/// A nested package is a claim boundary: the root `babel src -d .` mapping
/// does not rewrite a missing file inside `packages/widget`, even when the
/// `src/` mirror of that path exists.
#[test]
fn nested_package_missing_file_is_not_claimed_by_root_mapping() {
    let generation = publish(&[
        (
            "package.json",
            "{\n  \"name\": \"app\",\n  \"scripts\": { \"compile\": \"babel src -d .\" }\n}\n",
        ),
        (
            "packages/widget/package.json",
            "{\n  \"name\": \"@app/widget\"\n}\n",
        ),
        ("src/packages/widget/foo.ts", FOO.1),
        (
            "packages/widget/user.ts",
            "import { foo } from './foo';\nfoo();\n",
        ),
    ]);
    assert_eq!(unbound_names(&generation), ["foo"]);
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
    let generation = publish(&[
        (
            "packages/widget/package.json",
            "{\n  \"name\": \"@app/widget\",\n  \"scripts\": { \"compile\": \"babel src -d ..\" }\n}\n",
        ),
        (
            "packages/other/package.json",
            "{\n  \"name\": \"@app/other\"\n}\n",
        ),
        ("packages/widget/src/other/foo.ts", FOO.1),
        (
            "packages/other/user.ts",
            "import { foo } from './foo';\nfoo();\n",
        ),
    ]);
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
    let generation = publish(&[
        (
            "src/plugin.js",
            "class Internal {}\nexports.Plugin = Internal;\n",
        ),
        (
            "src/factory.js",
            "const { Plugin } = require('./plugin');\nmodule.exports = () => new Plugin();\n",
        ),
    ]);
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
    let generation = publish(&[
        (
            "src/Compiler.ts",
            "export class Compiler {\n  run() {}\n}\n",
        ),
        (
            "src/JsonpTemplatePlugin.ts",
            "import type { Compiler } from './Compiler';\n\
             export default class JsonpTemplatePlugin {\n\
               apply(compiler: Compiler) {\n\
                 compiler.run();\n\
               }\n\
             }\n",
        ),
    ]);
    let target = symbol(&generation, "src/Compiler.ts::Compiler");
    let inbound = generation
        .edges()
        .iter()
        .filter(|edge| edge.to_occurrence == target)
        .map(|edge| {
            let source = endpoint(&generation, &edge.from_occurrence);
            (edge.kind, source.qualified_name.as_str())
        })
        .collect::<Vec<_>>();
    assert!(
        inbound.iter().any(|(kind, name)| {
            *kind == RelationEdgeKindV1::Uses
                && (name.contains("JsonpTemplatePlugin") || name.contains("apply"))
        }),
        "type-imported Compiler must walk apply through Uses: {inbound:?}"
    );
}
