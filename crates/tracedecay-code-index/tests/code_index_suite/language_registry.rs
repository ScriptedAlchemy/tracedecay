use tracedecay_code_index::languages::{LanguageRegistry, StaticLanguageRegistry};

#[test]
fn core_profile_admits_its_languages_and_omits_optional_grammars() {
    let registry = StaticLanguageRegistry::try_new().unwrap();
    let languages = registry
        .descriptors()
        .into_iter()
        .map(|descriptor| descriptor.language.as_str())
        .collect::<Vec<_>>();
    assert_eq!(
        languages,
        [
            "astro",
            "bash",
            "c",
            "cpp",
            "csharp",
            "dart",
            "go",
            "java",
            "json",
            "kotlin",
            "markdown",
            "nix",
            "pascal",
            "php",
            "powershell",
            "protobuf",
            "python",
            "ruby",
            "rust",
            "scala",
            "svelte",
            "swift",
            "toml",
            "typescript",
            "vbnet",
        ],
        "this suite must exercise the shipped grammar set, without dev-only extras"
    );

    let extractors = tracedecay_code_extraction::LanguageRegistry::new();
    for extension in ["cob", "f90", "lean", "lua"] {
        assert!(registry.descriptor_for_extension(extension).is_none());
        assert!(
            extractors
                .extractor_for_file(&format!("optional.{extension}"))
                .is_none(),
            "an omitted language must not dispatch to an extractor"
        );
    }
}
