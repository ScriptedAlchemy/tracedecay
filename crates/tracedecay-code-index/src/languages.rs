//! Versioned language registry port (Plan 25, "Deterministic extraction").
//!
//! One versioned `LanguageDescriptorV1` per language is shared by
//! extraction, structural search, outline, rewrite, analyzer routing, and
//! host LSP projection. Duplicate language tables and parser acquisition
//! paths are forbidden; descriptors, not extractors, select grammars and
//! capabilities.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use tracedecay_domain::{
    DomainError, ExpandoBehaviorV1, ExtractorRevision, GrammarRevision, LanguageCapabilitySetV1,
    LanguageDescriptorRevision, LanguageDescriptorV1, LanguageId, LanguageRegistryRevision,
    canonical_sha256,
};

/// The versioned language registry contract. Grammar, aliases, extensions,
/// expando behavior, and extractor revision are selected through this one
/// registry (Plan 25).
pub trait LanguageRegistry {
    /// The revision of the whole registry, recorded on every generation.
    fn registry_revision(&self) -> LanguageRegistryRevision;

    /// Resolve a descriptor by canonical language identity.
    fn descriptor(&self, language: &LanguageId) -> Option<&LanguageDescriptorV1>;

    /// Resolve a descriptor by lowercase file extension (no leading dot).
    fn descriptor_for_extension(&self, extension: &str) -> Option<&LanguageDescriptorV1>;

    /// Resolve a descriptor by alias or host language identifier.
    fn descriptor_for_alias(&self, alias: &str) -> Option<&LanguageDescriptorV1>;

    /// Every registered descriptor, in canonical language-identity order.
    fn descriptors(&self) -> Vec<&LanguageDescriptorV1>;

    /// The descriptor revision recorded for one language.
    fn descriptor_revision(&self, language: &LanguageId) -> Option<LanguageDescriptorRevision>;
}

/// Map a human-readable extractor language name to its canonical language
/// identity (lowercase, punctuation-free). Shared by the registry and the
/// extractor adapter so descriptor and parser selection can never disagree
/// about canonical identity.
pub(crate) fn canonical_language_id(language_name: &str) -> String {
    match language_name {
        "C#" => "csharp".to_owned(),
        "C++" => "cpp".to_owned(),
        "F#" => "fsharp".to_owned(),
        "Objective-C" => "objc".to_owned(),
        "VB.NET" => "vbnet".to_owned(),
        "GW-BASIC" => "gwbasic".to_owned(),
        "MS BASIC 2.0" => "msbasic2".to_owned(),
        other => other.to_lowercase(),
    }
}

/// Languages whose extractors identify stable member spans, enabling
/// `SymbolMember` child chunks (Plan 25).
///
/// Markdown qualifies: a heading owns its whole section, and nested headings
/// are stable child spans. That is what keeps a chunk from splitting mid
/// section, an oversized section splits at its sub-heading boundaries via
/// `structural_segments` instead of at an arbitrary byte window, and a section
/// that fits the budget stays one chunk.
fn has_stable_member_spans(language: &str) -> bool {
    matches!(
        language,
        "markdown"
            | "rust"
            | "go"
            | "java"
            | "scala"
            | "typescript"
            | "python"
            | "c"
            | "cpp"
            | "csharp"
            | "kotlin"
            | "swift"
            | "svelte"
            | "astro"
            | "dart"
            | "php"
            | "ruby"
            | "lua"
            | "zig"
            | "objc"
            | "perl"
            | "haskell"
            | "ocaml"
            | "clojure"
            | "erlang"
            | "elixir"
            | "fsharp"
            | "julia"
            | "r"
            | "pascal"
            | "vbnet"
    )
}

/// Root markers used by analyzer routing and host LSP projection.
fn root_markers(language: &str) -> Vec<String> {
    let markers: &[&str] = match language {
        "rust" => &["Cargo.toml"],
        "go" => &["go.mod"],
        "java" => &["pom.xml", "build.gradle"],
        "scala" => &["build.sbt"],
        "kotlin" => &["build.gradle.kts", "settings.gradle.kts"],
        "typescript" => &["package.json", "tsconfig.json"],
        "python" => &["pyproject.toml", "setup.py"],
        "c" => &["Makefile"],
        "cpp" => &["CMakeLists.txt"],
        "php" => &["composer.json"],
        "ruby" => &["Gemfile"],
        "dart" => &["pubspec.yaml"],
        "elixir" => &["mix.exs"],
        "erlang" => &["rebar.config"],
        "haskell" => &["stack.yaml", "cabal.project"],
        "ocaml" => &["dune-project"],
        "clojure" => &["deps.edn", "project.clj"],
        "julia" => &["Project.toml"],
        "nix" => &["flake.nix"],
        "zig" => &["build.zig"],
        "swift" => &["Package.swift"],
        "perl" => &["Makefile.PL", "cpanfile"],
        "r" => &["DESCRIPTION"],
        _ => &[],
    };
    let mut markers: Vec<String> = markers.iter().map(|marker| (*marker).to_owned()).collect();
    markers.sort();
    markers.dedup();
    markers
}

/// Additional host language identifiers beyond the lowercase extractor name
/// and the canonical identity.
fn extra_aliases(language: &str) -> Vec<&'static str> {
    match language {
        "csharp" => vec!["c#"],
        "cpp" => vec!["c++"],
        "fsharp" => vec!["f#"],
        "objc" => vec!["objective-c"],
        "typescript" => vec!["javascript"],
        "vbnet" => vec!["vb.net"],
        "gwbasic" => vec!["gw-basic"],
        _ => vec![],
    }
}

/// The static language registry: one versioned `LanguageDescriptorV1` per
/// language whose extractor is compiled into this build. Descriptor language
/// facts are owned here; parser acquisition stays in
/// `tracedecay_code_extraction::LanguageRegistry`, which this registry enumerates so
/// the descriptor set always covers exactly the compiled extractor set.
pub struct StaticLanguageRegistry {
    revision: LanguageRegistryRevision,
    /// Descriptors in canonical language-identity order.
    descriptors: Vec<LanguageDescriptorV1>,
    by_language: HashMap<String, usize>,
    by_extension: HashMap<String, usize>,
    by_alias: HashMap<String, usize>,
}

impl StaticLanguageRegistry {
    /// Build the registry from the compiled-in extraction registry. Every
    /// extension the extraction registry dispatches on is attributed to the
    /// extractor that would actually parse it, so descriptor extension
    /// admission and parser selection share one dispatch order.
    pub fn new() -> Self {
        Self::from_extraction_registry(&tracedecay_code_extraction::LanguageRegistry::new())
    }

    /// Build the registry from an existing extraction registry.
    pub fn from_extraction_registry(
        extractors: &tracedecay_code_extraction::LanguageRegistry,
    ) -> Self {
        // Group each dispatched extension by the extractor that claims it,
        // keyed by canonical language identity for deterministic ordering.
        let mut by_language: BTreeMap<String, (String, BTreeSet<String>)> = BTreeMap::new();
        for extension in extractors.supported_extensions() {
            let probe = format!("probe.{extension}");
            let extractor = extractors
                .extractor_for_file(&probe)
                .expect("every supported extension resolves to an extractor");
            let language = canonical_language_id(extractor.language_name());
            let entry = by_language
                .entry(language)
                .or_insert_with(|| (extractor.language_name().to_owned(), BTreeSet::new()));
            entry.1.insert(extension.to_lowercase());
        }

        let mut descriptors = Vec::with_capacity(by_language.len());
        for (language, (language_name, extensions)) in by_language {
            let mut aliases: BTreeSet<String> = BTreeSet::new();
            aliases.insert(language_name.to_lowercase());
            aliases.insert(language.clone());
            for alias in extra_aliases(&language) {
                aliases.insert(alias.to_owned());
            }
            // The latest revision binds persisted symbol content digests to the
            // exact source span published by chunk projection. Rust v4 added
            // parser-backed import visibility for re-export resolution;
            // TypeScript v3 added variable type-relation evidence; protobuf and
            // SQL v3 retained canonical schema evidence. Rust v8 names dotted
            // calls on typed bindings only from explicit type annotations or
            // struct-literal initialisers (never method calls or constructor-like
            // names), records restricted `pub` re-export scopes separately
            // from unrestricted exports, and resolves inherent impl methods across files of
            // the owning type. Every language moved one revision when clone-body
            // eligibility gained its token bound and again when it gained the
            // pre-tokenization byte bound: one multi-megabyte literal is only
            // a few tokens but still cannot fit a text-artifact page. Rust v11
            // stopped emitting the bare method name of a dotted call, so an
            // unrelated same-file callable sharing that name is no longer a
            // caller, and types `self` through the enclosing impl or trait.
            // Rust v12 resolves a receiver whose type is a type parameter with
            // one trait bound to `Trait::method`, so that call now has a
            // callee. Only re-extraction removes the poisoned record. Rust v13
            // retains unresolved receiver-call evidence at the parser's member
            // token; re-extracting Rust does not perturb other languages' rows.
            // Rust v14 extracts the items of item-position macro bodies that
            // parse as item lists (`cfg_rt! { ... }`), records other bodies as
            // unexpanded `name!` macro nodes, binds calls to every `#[cfg]`
            // variant of one definition, and retains qualified calls through a
            // declared module whose name is also a blocklisted std name. Rust
            // v15 rewrites a call through a `use` declared in a block to the
            // path that `use` names, so it binds like a module-scope import.
            // Rust v16 does the same for a `use` in an inline `mod` body and
            // rewrites a call under a block or inline-module glob into the
            // glob's module, marking it so an unbound one stays a caller gap.
            // Rust v17 gives `const`/`static` initializers their calls. Rust
            // v18 keeps the path or receiver of a call inside macro arguments
            // and spells in-file `self::`/`super::`/`crate::` calls by their
            // bare name, so both bind. Rust v19 spells a `Self::f` call by
            // its enclosing impl or trait type, so it binds exactly.
            // TypeScript v7 records `export … from` forwarding as public
            // import evidence and retains explicitly imported ubiquitous names
            // as cross-file candidates, so barrels and workspace packages bind.
            // TypeScript v8 records same-module `export { a as b }` clauses as
            // forwarding evidence, and its per-file pass no longer binds calls
            // to test titles or to declarations outside the scope that shadows
            // an import. TypeScript v9 records `export default <name>` the same
            // way and retains member calls on imported names, so default and
            // namespace imports bind. TypeScript v10 attributes calls inside
            // nested arrows, function expressions, and local functions to the
            // enclosing symbol, records JSX component elements as calls, and
            // gives module-scope initializers, class fields, static blocks,
            // decorators, default parameters, enum initializers, and
            // namespace bodies their calls. Other module-scope
            // statements' calls belong to a `<module>` init block, and
            // abstract classes are extracted like classes. Svelte and Astro
            // scripts go through it, so they move to v6.
            // The C-comment docstring languages moved one revision when a
            // docstring stopped absorbing trailing or blank-line-detached
            // comments and `///` lost its stray `/`; QBasic dialects moved when
            // CONST names stopped losing their text before an underscore.
            // Ruby v6 names a receiver call `recv.m`, so `x.clamp` inside
            // `clamp` is no longer bound as recursion. Python v6, Go v7, Java
            // v6, and Ruby v7 record parser-backed import evidence (Go also
            // indexes `go.mod` module paths), so their cross-file calls bind
            // at sealing and unbound qualified calls stay disclosed gaps.
            // Go v8, Python v7, and Dart v6 attribute calls inside function
            // literals, nested defs, and closures to the enclosing function
            // instead of dropping them. Go v8 also extracts grouped
            // `var ( … )` specs and gives package `var` initializers their
            // calls; Python v7 gives constants, class bodies and arguments,
            // decorators, and default values theirs and module-scope
            // statements a `<module>` init block.
            // Go v9 emits interface method specs as methods the interface
            // contains. Java v7, Kotlin and C# v6, and TypeScript v11 (with the
            // Svelte and Astro scripts it extracts, v7) start a declaration
            // past its leading annotations, attributes, or decorators, which
            // `attrs_start_line` keeps, as Rust always has. Java v8 records
            // call argument counts and declared parameter lists, so a call
            // binds the one overload that accepts its arguments.
            // TypeScript v12 (Svelte and Astro v8) retains a member call on a
            // local, `this`, or global receiver as a disclosed caller gap.
            // TypeScript v13 (Svelte and Astro v9) extracts exported, nested,
            // dotted, and `module` namespaces, and retains a member call on a
            // computed receiver as a disclosed caller gap.
            // TypeScript v14 (Svelte and Astro v10) extracts CommonJS
            // `module.exports` / `exports.foo` assignments as public consts,
            // so a JS config that only assigns the export object binds a
            // symbol grain and appears in the indexed-file census.
            // Go v10 records method sets for seal-time interface satisfaction.
            // Rust v20 retains associated owner uses and parser-positioned
            // generic call paths. TypeScript v17 (Svelte and Astro v13)
            // follows immutable receiver aliases and distinguishes parameter
            // bindings from references in defaults and generic bounds.
            // TypeScript v18 (Svelte and Astro v14) binds calls to immutable
            // function expressions and imported Effect.fn wrappers.
            // C, C++, Rust, TypeScript, Python and Swift record callable values and
            // selectors independently of calls. Svelte and Astro reuse the
            // TypeScript extractor. Position-preserving grammar retries affect
            // C, C++ (including Metal), and TypeScript (including masked scripts).
            let extractor_revision = match language.as_str() {
                // Changed callable, scope and source-range evidence invalidates
                // retained extractions even when the source digest is unchanged.
                "rust" => 23,
                "typescript" => 21,
                "svelte" | "astro" => 17,
                "python" | "java" => 9,
                "swift" | "ruby" | "protobuf" => 7,
                "go" => 11,
                // C retains array declarators. C++ and Metal retain template
                // members and the declared names of overloaded operators.
                "c" => 10,
                "cpp" => 11,
                "sql" | "dart" | "kotlin" | "csharp" => 6,
                "metal" => 9,
                "objc" | "glsl" | "pascal" | "qbasic" | "quickbasic" => 6,
                _ => 5,
            };
            let descriptor = LanguageDescriptorV1 {
                language: LanguageId::new(language.clone())
                    .expect("canonical language identity is valid"),
                descriptor_revision: LanguageDescriptorRevision::new(format!(
                    "descriptor.{language}.v1"
                ))
                .expect("descriptor revision is canonical"),
                grammar_revision: GrammarRevision::new(format!(
                    "grammar.tree-sitter.{language}.v1"
                ))
                .expect("grammar revision is canonical"),
                extractor_revision: ExtractorRevision::new(format!(
                    "extractor.{language}.v{extractor_revision}"
                ))
                .expect("extractor revision is canonical"),
                aliases: aliases.into_iter().collect(),
                extensions: extensions.into_iter().collect(),
                root_markers: root_markers(&language),
                expando: ExpandoBehaviorV1::MarkGenerated,
                stable_member_spans: has_stable_member_spans(&language),
                capabilities: LanguageCapabilitySetV1 {
                    extraction: true,
                    structural_search: true,
                    outline: true,
                    rewrite: true,
                    analyzer_routing: false,
                    lsp_projection: false,
                },
            };
            descriptor
                .validate()
                .expect("static language descriptors are canonical");
            descriptors.push(descriptor);
        }
        Self::try_from_descriptors(descriptors)
            .expect("compiled extraction descriptors must be unique")
    }

    /// Try to build a registry from explicit canonical descriptors.
    pub fn try_from_descriptors(
        mut descriptors: Vec<LanguageDescriptorV1>,
    ) -> Result<Self, DomainError> {
        descriptors.sort_by(|left, right| {
            left.language.as_str().cmp(right.language.as_str()).then(
                left.descriptor_revision
                    .as_str()
                    .cmp(right.descriptor_revision.as_str()),
            )
        });
        validate_descriptors(&descriptors)?;

        let mut by_language = HashMap::new();
        let mut by_extension = HashMap::new();
        let mut by_alias = HashMap::new();
        for (index, descriptor) in descriptors.iter().enumerate() {
            by_language.insert(descriptor.language.as_str().to_owned(), index);
            for extension in &descriptor.extensions {
                by_extension.insert(extension.clone(), index);
            }
            for alias in &descriptor.aliases {
                by_alias.insert(alias.to_lowercase(), index);
            }
        }

        let digest = canonical_sha256(&("tracedecay.language-registry.v1", &descriptors))
            .expect("language registry revision payload serializes canonically");
        let short: String = digest
            .as_str()
            .trim_start_matches("sha256:")
            .chars()
            .take(16)
            .collect();
        let revision = LanguageRegistryRevision::new(format!("registry.v1.{short}"))
            .expect("registry revision is canonical");

        Ok(Self {
            revision,
            descriptors,
            by_language,
            by_extension,
            by_alias,
        })
    }
}

impl Default for StaticLanguageRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl LanguageRegistry for StaticLanguageRegistry {
    fn registry_revision(&self) -> LanguageRegistryRevision {
        self.revision.clone()
    }

    fn descriptor(&self, language: &LanguageId) -> Option<&LanguageDescriptorV1> {
        self.by_language
            .get(language.as_str())
            .map(|index| &self.descriptors[*index])
    }

    fn descriptor_for_extension(&self, extension: &str) -> Option<&LanguageDescriptorV1> {
        self.by_extension
            .get(extension)
            .map(|index| &self.descriptors[*index])
    }

    fn descriptor_for_alias(&self, alias: &str) -> Option<&LanguageDescriptorV1> {
        self.by_alias
            .get(&alias.to_lowercase())
            .map(|index| &self.descriptors[*index])
    }

    fn descriptors(&self) -> Vec<&LanguageDescriptorV1> {
        self.descriptors.iter().collect()
    }

    fn descriptor_revision(&self, language: &LanguageId) -> Option<LanguageDescriptorRevision> {
        self.descriptor(language)
            .map(|descriptor| descriptor.descriptor_revision.clone())
    }
}

/// Validate a full descriptor set, including every cross-descriptor lookup
/// key, before constructing maps that would otherwise silently overwrite.
pub(crate) fn validate_descriptors(
    descriptors: &[LanguageDescriptorV1],
) -> Result<(), DomainError> {
    let mut languages = BTreeSet::new();
    for descriptor in descriptors {
        descriptor.validate()?;
        let normalized = descriptor.language.as_str().to_lowercase();
        if normalized != descriptor.language.as_str() {
            return Err(DomainError::NonCanonical {
                field: "language registry language identity",
            });
        }
        if !languages.insert(normalized) {
            return Err(DomainError::DuplicateId {
                field: "language registry language",
            });
        }
    }

    let mut aliases = BTreeSet::new();
    let mut extensions = BTreeSet::new();
    for descriptor in descriptors {
        for alias in &descriptor.aliases {
            let normalized = alias.to_lowercase();
            if !aliases.insert(normalized.clone())
                || (languages.contains(&normalized) && normalized != descriptor.language.as_str())
            {
                return Err(DomainError::DuplicateId {
                    field: "language registry alias",
                });
            }
        }
        for extension in &descriptor.extensions {
            if !extensions.insert(extension.clone()) {
                return Err(DomainError::DuplicateId {
                    field: "language registry extension",
                });
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn language(value: &str) -> LanguageId {
        LanguageId::new(value).expect("valid language id")
    }

    #[test]
    fn descriptor_lookups_are_canonical_and_deterministic() {
        let registry = StaticLanguageRegistry::new();

        let rust = registry
            .descriptor(&language("rust"))
            .expect("rust descriptor");
        assert_eq!(rust.extensions, vec!["rs".to_owned()]);
        assert!(rust.stable_member_spans);
        assert!(rust.capabilities.extraction);
        assert_eq!(rust.root_markers, vec!["Cargo.toml".to_owned()]);
        assert_eq!(rust.extractor_revision.as_str(), "extractor.rust.v23");

        assert_eq!(
            registry
                .descriptor_for_extension("rs")
                .map(|d| d.language.as_str()),
            Some("rust")
        );
        assert_eq!(
            registry
                .descriptor_for_alias("rust")
                .map(|d| d.language.as_str()),
            Some("rust")
        );
        assert_eq!(
            registry
                .descriptor_for_alias("javascript")
                .map(|d| d.language.as_str()),
            Some("typescript")
        );
        assert!(registry.descriptor(&language("cobol-nope")).is_none());
        assert!(registry.descriptor_for_extension("nope").is_none());
        assert_eq!(
            registry
                .descriptor_revision(&language("rust"))
                .as_ref()
                .map(|revision| revision.as_str()),
            Some("descriptor.rust.v1")
        );

        // Canonical language-identity order.
        let ids: Vec<&str> = registry
            .descriptors()
            .iter()
            .map(|d| d.language.as_str())
            .collect();
        let mut sorted = ids.clone();
        sorted.sort_unstable();
        assert_eq!(ids, sorted);
    }

    #[test]
    #[cfg(feature = "full")]
    fn full_tier_registers_every_compiled_extractor_language() {
        let registry = StaticLanguageRegistry::new();
        let ids: Vec<&str> = registry
            .descriptors()
            .iter()
            .map(|d| d.language.as_str())
            .collect();
        assert_eq!(
            ids,
            [
                "astro",
                "bash",
                "batch",
                "c",
                "clojure",
                "cobol",
                "cpp",
                "csharp",
                "dart",
                "dockerfile",
                "elixir",
                "erlang",
                "fortran",
                "fsharp",
                "glsl",
                "go",
                "gwbasic",
                "haskell",
                "hlsl",
                "java",
                "json",
                "julia",
                "kotlin",
                "lean",
                "lua",
                "markdown",
                "metal",
                "msbasic2",
                "nix",
                "objc",
                "ocaml",
                "pascal",
                "perl",
                "php",
                "powershell",
                "protobuf",
                "python",
                "qbasic",
                "quickbasic",
                "quint",
                "r",
                "ruby",
                "rust",
                "scala",
                "sql",
                "svelte",
                "swift",
                "toml",
                "typescript",
                "vbnet",
                "wgsl",
                "zig",
            ]
        );
    }

    #[test]
    fn descriptor_set_rejects_duplicate_languages_aliases_and_extensions() {
        let rust = StaticLanguageRegistry::new()
            .descriptor(&language("rust"))
            .expect("rust")
            .clone();

        assert!(
            StaticLanguageRegistry::try_from_descriptors(vec![rust.clone(), rust.clone()]).is_err(),
            "duplicate language identities cannot be silently deduplicated"
        );

        let mut duplicate_alias = rust.clone();
        duplicate_alias.language = language("alternaterust");
        duplicate_alias.aliases = vec!["RUST".to_owned()];
        duplicate_alias.extensions = vec!["alternate".to_owned()];
        duplicate_alias
            .validate()
            .expect("individually canonical descriptor");
        assert!(
            StaticLanguageRegistry::try_from_descriptors(vec![rust.clone(), duplicate_alias])
                .is_err(),
            "aliases must resolve to exactly one descriptor"
        );

        let mut duplicate_extension = rust.clone();
        duplicate_extension.language = language("alternaterustextension");
        duplicate_extension.aliases = vec!["alternaterustextension".to_owned()];
        duplicate_extension.extensions = vec!["rs".to_owned()];
        duplicate_extension
            .validate()
            .expect("individually canonical descriptor");
        assert!(
            StaticLanguageRegistry::try_from_descriptors(vec![rust, duplicate_extension]).is_err(),
            "extensions must resolve to exactly one descriptor"
        );
    }

    #[test]
    fn descriptor_set_rejects_language_case_collisions_in_either_order() {
        let rust = StaticLanguageRegistry::new()
            .descriptor(&language("rust"))
            .expect("rust")
            .clone();
        let mut uppercase = rust.clone();
        uppercase.language = language("Rust");
        uppercase.aliases = vec!["rust-uppercase".to_owned()];
        uppercase.extensions = vec!["rust-uppercase".to_owned()];
        uppercase
            .validate()
            .expect("mixed-case identity is individually well-formed");

        assert!(
            StaticLanguageRegistry::try_from_descriptors(vec![rust.clone(), uppercase.clone()])
                .is_err()
        );
        assert!(
            StaticLanguageRegistry::try_from_descriptors(vec![uppercase, rust]).is_err(),
            "case-collision rejection must not depend on input order"
        );
    }

    #[test]
    #[cfg(feature = "lite")]
    fn lite_tier_extracts_cargo_package_identity() {
        let registry = StaticLanguageRegistry::new();
        for (extension, expected_language) in [
            ("rs", "rust"),
            ("ts", "typescript"),
            ("js", "typescript"),
            ("md", "markdown"),
            ("json", "json"),
            ("toml", "toml"),
        ] {
            assert_eq!(
                registry
                    .descriptor_for_extension(extension)
                    .map(|descriptor| descriptor.language.as_str()),
                Some(expected_language),
                "core code and its documentation and manifests remain admitted"
            );
        }

        let extractors = tracedecay_code_extraction::LanguageRegistry::new();
        let manifest = extractors
            .extractor_for_file("Cargo.toml")
            .expect("Lite must retain Rust's package-name authority")
            .extract_artifact("Cargo.toml", "[package]\nname = \"declared-crate\"\n");
        assert!(manifest.result.errors.is_empty());
        let package_name = manifest
            .result
            .nodes
            .iter()
            .find(|node| node.qualified_name == "Cargo.toml::package::name")
            .expect("the resolver consumes the extracted package.name symbol");
        assert_eq!(
            package_name.signature.as_deref(),
            Some("name = \"declared-crate\"")
        );
    }

    /// Full builds retain the niche extensions alongside the complete
    /// descriptor set checked by `full_tier_registers_every_compiled_extractor_language`.
    #[test]
    #[cfg(feature = "full")]
    fn full_tier_admits_niche_extensions() {
        let registry = StaticLanguageRegistry::new();
        for (extension, language) in [
            ("cob", "cobol"),
            ("f90", "fortran"),
            ("qnt", "quint"),
            ("lean", "lean"),
            ("gw", "gwbasic"),
            ("bas", "msbasic2"),
            ("qb", "qbasic"),
        ] {
            let descriptor = registry
                .descriptor_for_extension(extension)
                .unwrap_or_else(|| panic!("{extension} must be admitted under the extras profile"));
            assert_eq!(descriptor.language.as_str(), language);
            assert!(descriptor.capabilities.extraction);
        }
    }

    #[test]
    #[cfg(feature = "lang-markdown")]
    fn markdown_is_admitted_with_stable_section_spans() {
        let registry = StaticLanguageRegistry::new();
        let markdown = registry
            .descriptor(&language("markdown"))
            .expect("markdown is a lite-tier language");
        assert!(markdown.stable_member_spans);
        assert!(markdown.capabilities.extraction);
        assert!(markdown.capabilities.outline);
        assert_eq!(
            markdown.extensions,
            vec!["markdown".to_owned(), "md".to_owned()]
        );
        assert_eq!(
            registry
                .descriptor_for_extension("md")
                .map(|descriptor| descriptor.language.as_str()),
            Some("markdown")
        );
        assert_eq!(
            registry
                .descriptor_for_extension("markdown")
                .map(|descriptor| descriptor.language.as_str()),
            Some("markdown")
        );
    }
}
