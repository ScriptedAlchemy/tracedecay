//! Versioned language registry port (Plan 25, "Deterministic extraction").
//!
//! One versioned `LanguageDescriptorV1` per language is shared by
//! extraction, structural search, outline, rewrite, analyzer routing, and
//! host LSP projection. Duplicate language tables and parser acquisition
//! paths are forbidden; descriptors, not extractors, select grammars and
//! capabilities.

use std::collections::{BTreeSet, HashMap};
use std::mem;

use thiserror::Error;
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

    /// Every registered descriptor, in canonical language-identity order.
    fn descriptors(&self) -> Vec<&LanguageDescriptorV1>;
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

/// A compiled registry is usable only after every parser descriptor is accepted.
#[derive(Debug, Error)]
pub enum LanguageRegistryError {
    #[error("Blood language registry trapped ({0})")]
    Trap(i32),
    #[error("Blood refused the compiled language registry")]
    Refused,
    #[error(transparent)]
    Domain(#[from] DomainError),
}

unsafe extern "C" {
    fn td_compiled_languages(
        text: *const u8,
        text_len: usize,
        ends: *const u64,
        ends_len: usize,
        context: usize,
        field: unsafe extern "C" fn(usize, u32, *const u8, usize) -> u32,
        finish: unsafe extern "C" fn(usize, *const u8, usize, u32, u32, bool) -> u32,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

#[derive(Default)]
struct CompiledDescriptors {
    descriptors: Vec<LanguageDescriptorV1>,
    aliases: Vec<String>,
    extensions: Vec<String>,
    roots: Vec<String>,
    error: Option<DomainError>,
}

impl CompiledDescriptors {
    fn finish(
        &mut self,
        id: &str,
        grammar: u32,
        extractor: u32,
        members: bool,
    ) -> Result<(), DomainError> {
        self.descriptors.push(LanguageDescriptorV1 {
            language: LanguageId::new(id)?,
            descriptor_revision: LanguageDescriptorRevision::new(format!("descriptor.{id}.v1"))?,
            grammar_revision: GrammarRevision::new(format!("grammar.tree-sitter.{id}.v{grammar}"))?,
            extractor_revision: ExtractorRevision::new(format!("extractor.{id}.v{extractor}"))?,
            aliases: mem::take(&mut self.aliases),
            extensions: mem::take(&mut self.extensions),
            root_markers: mem::take(&mut self.roots),
            expando: ExpandoBehaviorV1::MarkGenerated,
            stable_member_spans: members,
            capabilities: LanguageCapabilitySetV1 {
                extraction: true,
                structural_search: true,
                outline: true,
                rewrite: true,
                analyzer_routing: false,
                lsp_projection: false,
            },
        });
        Ok(())
    }
}

unsafe extern "C" fn descriptor_field(
    context: usize,
    kind: u32,
    value: *const u8,
    len: usize,
) -> u32 {
    if context == 0 || value.is_null() || len == 0 || len > isize::MAX as usize {
        return 0;
    }
    // SAFETY: Blood lends the field bytes and exclusive sink only for this callback.
    let (sink, bytes) = unsafe {
        (
            &mut *(context as *mut CompiledDescriptors),
            std::slice::from_raw_parts(value, len),
        )
    };
    let Ok(text) = std::str::from_utf8(bytes) else {
        return 0;
    };
    match kind {
        1 => sink.aliases.push(text.to_owned()),
        2 => sink.extensions.push(text.to_owned()),
        3 => sink.roots.push(text.to_owned()),
        _ => return 0,
    }
    1
}

unsafe extern "C" fn finish_descriptor(
    context: usize,
    value: *const u8,
    len: usize,
    grammar: u32,
    extractor: u32,
    members: bool,
) -> u32 {
    if context == 0 || value.is_null() || len == 0 || len > isize::MAX as usize {
        return 0;
    }
    // SAFETY: the ID and exclusive sink remain live until the callback returns.
    let (sink, bytes) = unsafe {
        (
            &mut *(context as *mut CompiledDescriptors),
            std::slice::from_raw_parts(value, len),
        )
    };
    let Ok(id) = std::str::from_utf8(bytes) else {
        return 0;
    };
    match sink.finish(id, grammar, extractor, members) {
        Ok(()) => 1,
        Err(error) => {
            sink.error = Some(error);
            0
        }
    }
}

/// Blood plans descriptors for the compiled parsers. The domain validates
/// their keys and owns the canonical registry digest.
pub struct StaticLanguageRegistry {
    revision: LanguageRegistryRevision,
    /// Descriptors in canonical language-identity order.
    descriptors: Vec<LanguageDescriptorV1>,
    by_language: HashMap<String, usize>,
    by_extension: HashMap<String, usize>,
}

impl StaticLanguageRegistry {
    /// Build the registry from the compiled-in extraction registry. Every
    /// extension the extraction registry dispatches on is attributed to the
    /// extractor that would actually parse it, so descriptor extension
    /// admission and parser selection share one dispatch order.
    pub fn try_new() -> Result<Self, LanguageRegistryError> {
        Self::try_from_extraction_registry(&tracedecay_code_extraction::LanguageRegistry::new())
    }

    /// Build the registry from an existing extraction registry.
    pub fn try_from_extraction_registry(
        extractors: &tracedecay_code_extraction::LanguageRegistry,
    ) -> Result<Self, LanguageRegistryError> {
        let mut text = String::new();
        let mut ends = Vec::new();
        for extension in extractors.supported_extensions() {
            let extractor =
                extractors
                    .extractor_for_file(extension)
                    .ok_or(DomainError::UnknownReference {
                        field: "compiled language extension",
                    })?;
            let name = extractor.language_name();
            for field in [
                canonical_language_id(name),
                name.to_lowercase(),
                extension.to_lowercase(),
            ] {
                text.push_str(&field);
                ends.push(text.len() as u64);
            }
        }
        Self::from_dispatch(&text, &ends)
    }

    fn from_dispatch(text: &str, ends: &[u64]) -> Result<Self, LanguageRegistryError> {
        let mut sink = CompiledDescriptors::default();
        // SAFETY: Blood borrows both input slices, invokes callbacks serially,
        // and retains no pointers to the sink after this call.
        let (status, trap) = unsafe {
            let status = td_compiled_languages(
                text.as_ptr(),
                text.len(),
                ends.as_ptr(),
                ends.len(),
                std::ptr::from_mut(&mut sink) as usize,
                descriptor_field,
                finish_descriptor,
            );
            (status, blood_last_trap_code())
        };
        if trap != 0 {
            return Err(LanguageRegistryError::Trap(trap));
        }
        if let Some(error) = sink.error {
            return Err(error.into());
        }
        if status != 1
            || !sink.aliases.is_empty()
            || !sink.extensions.is_empty()
            || !sink.roots.is_empty()
        {
            return Err(LanguageRegistryError::Refused);
        }
        Self::try_from_descriptors(sink.descriptors).map_err(LanguageRegistryError::from)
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
        for (index, descriptor) in descriptors.iter().enumerate() {
            by_language.insert(descriptor.language.as_str().to_owned(), index);
            for extension in &descriptor.extensions {
                by_extension.insert(extension.clone(), index);
            }
        }

        let revision = descriptor_revision(&descriptors)?;
        Ok(Self {
            revision,
            descriptors,
            by_language,
            by_extension,
        })
    }
}

pub(crate) fn descriptor_revision<T: serde::Serialize>(
    descriptors: &[T],
) -> Result<LanguageRegistryRevision, DomainError> {
    let digest = canonical_sha256(&("tracedecay.language-registry.v1", descriptors))?;
    let short: String = digest
        .as_str()
        .trim_start_matches("sha256:")
        .chars()
        .take(16)
        .collect();
    LanguageRegistryRevision::new(format!("registry.v1.{short}"))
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

    fn descriptors(&self) -> Vec<&LanguageDescriptorV1> {
        self.descriptors.iter().collect()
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
    fn refused_dispatch_and_invalid_descriptors_do_not_publish_a_partial_registry() {
        assert!(matches!(
            StaticLanguageRegistry::from_dispatch("rrr", &[1, 2, 4]),
            Err(LanguageRegistryError::Refused)
        ));

        // The first descriptor is valid. The next ID starts with a space,
        // so the descriptor callback must preserve the domain's rejection.
        assert!(matches!(
            StaticLanguageRegistry::from_dispatch("rrr ccc", &[1, 2, 3, 5, 6, 7]),
            Err(LanguageRegistryError::Domain(DomainError::NonCanonical {
                field: "LanguageId"
            }))
        ));
    }

    #[test]
    fn descriptor_lookups_are_canonical_and_deterministic() {
        let registry = StaticLanguageRegistry::try_new().unwrap();

        let rust = registry
            .descriptor(&language("rust"))
            .expect("rust descriptor");
        assert_eq!(rust.extensions, vec!["rs".to_owned()]);
        assert!(rust.stable_member_spans);
        assert!(rust.capabilities.extraction);
        assert_eq!(rust.root_markers, vec!["Cargo.toml".to_owned()]);
        assert_eq!(rust.extractor_revision.as_str(), "extractor.rust.v24");

        assert_eq!(
            registry
                .descriptor_for_extension("rs")
                .map(|d| d.language.as_str()),
            Some("rust")
        );
        assert!(registry.descriptor(&language("cobol-nope")).is_none());
        assert!(registry.descriptor_for_extension("nope").is_none());
        assert_eq!(
            registry
                .descriptor(&language("rust"))
                .map(|descriptor| descriptor.descriptor_revision.as_str()),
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
    fn compiled_descriptors_preserve_parser_aliases_and_sorted_roots() {
        let registry = StaticLanguageRegistry::try_new().unwrap();
        let ts = registry.descriptor_for_extension("js").unwrap();
        assert_eq!(ts.aliases, ["javascript", "typescript"]);
        assert_eq!(ts.root_markers, ["package.json", "tsconfig.json"]);
        assert_eq!(ts.extractor_revision.as_str(), "extractor.typescript.v22");
        let cpp = registry.descriptor_for_extension("hpp").unwrap();
        assert_eq!(cpp.aliases, ["c++", "cpp"]);
        assert_eq!(cpp.extensions, ["cc", "cpp", "cxx", "hh", "hpp", "hxx"]);
        let java = registry.descriptor_for_extension("java").unwrap();
        assert_eq!(java.root_markers, ["build.gradle", "pom.xml"]);
        let scala = registry.descriptor_for_extension("scala").unwrap();
        assert_eq!(
            scala.grammar_revision.as_str(),
            "grammar.tree-sitter.scala.v2"
        );
        #[cfg(feature = "full")]
        {
            let r = registry.descriptor_for_extension("r").unwrap();
            assert_eq!(r.extensions, ["r"]);
            let basic = registry.descriptor_for_extension("bas").unwrap();
            assert_eq!(basic.aliases, ["ms basic 2.0", "msbasic2"]);
            assert!(!basic.stable_member_spans);
        }
    }

    #[test]
    #[cfg(feature = "full")]
    fn full_tier_registers_every_compiled_extractor_language() {
        let registry = StaticLanguageRegistry::try_new().unwrap();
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
        let rust = StaticLanguageRegistry::try_new()
            .unwrap()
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
        let rust = StaticLanguageRegistry::try_new()
            .unwrap()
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
        let registry = StaticLanguageRegistry::try_new().unwrap();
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
        let registry = StaticLanguageRegistry::try_new().unwrap();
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
        let registry = StaticLanguageRegistry::try_new().unwrap();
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
