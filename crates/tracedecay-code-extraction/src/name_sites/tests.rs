use super::{NameSiteError, NameSites, name_sites};
use crate::LanguageRegistry;

fn extract(path: &str, source: &str, words: &[u8], ends: &[usize]) -> NameSites {
    name_sites(
        &LanguageRegistry::new(),
        path,
        source,
        words,
        ends,
        &mut || true,
    )
    .expect("name site extraction")
    .expect("a parser for the file")
}

fn roles(path: &str, source: &str, name: &str) -> Vec<String> {
    let found = extract(path, source, name.as_bytes(), &[name.len()]);
    found
        .sites
        .iter()
        .map(|site| {
            let line = source[..site.start].matches('\n').count() + 1;
            let role = match site.role {
                1 if site.default_export => "Default",
                1 => "Declaration",
                2 => "Local",
                3 => "Closing",
                4 => "Export",
                5 => "Type",
                6 => "Value",
                7 => "Import",
                8 => {
                    let root = match (site.root_start, site.root_end) {
                        (0, 0) => "?",
                        (start, end) => &source[start..end],
                    };
                    return format!("{line}:Member({root})");
                }
                10 => "Path",
                11 => "Renamed",
                tag => panic!("unexpected name role {tag}"),
            };
            format!("{line}:{role}")
        })
        .collect()
}

#[test]
fn typescript_sites_keep_locals_members_and_values_apart() {
    let source = "import { it, that as x } from './a';\n\
        it(); [it]; const y = { it };\n\
        function f(it: number) { return it; }\n\
        a.it(); const key = { it: 1 }; a.b.it;\n\
        const { it: z } = a;\n\
        // it\n\
        const text = 'it' + `it ${it}`;\n\
        export { it };\n\
        function g(q = it) { { const it = 1; it; } it; }\n\
        const w = <it.X></it.X>;\n\
        let v: typeof it;\n";
    assert_eq!(
        roles("a.tsx", source, "it"),
        [
            "1:Import",
            "2:Value",
            "2:Value",
            "2:Value",
            "3:Local",
            "3:Local",
            "4:Member(a)",
            "4:Member(?)",
            "4:Member(?)",
            "5:Member(?)",
            "7:Value",
            "8:Export",
            "9:Value",
            "9:Local",
            "9:Local",
            "9:Value",
            "10:Value",
            "10:Value",
            "11:Type",
        ]
    );
}

#[test]
fn a_name_that_leaves_or_enters_a_file_differently_is_followed_or_disclosed() {
    let aliased = "import { it as other } from './a';\nother(); [other];\nexport { other };\n";
    assert_eq!(
        roles("a.ts", aliased, "it"),
        ["1:Import", "1:Import", "2:Value", "2:Value", "3:Renamed"]
    );
    assert_eq!(
        roles("a.ts", "export { it as that } from './a';\n", "it"),
        ["1:Renamed"]
    );
    assert_eq!(
        roles("a.ts", "export default function it() {}\n", "it"),
        ["1:Default"]
    );
    assert_eq!(
        roles("a.ts", "const { it } = await import('./a');\nit();\n", "it"),
        ["1:Member(?)", "2:Value"]
    );
    assert_eq!(
        roles(
            "a.rs",
            "pub use a::it as that;\nuse b::it as those;\nfn f() { those(); }\n",
            "it"
        ),
        ["1:Renamed", "2:Import", "2:Import", "3:Value"]
    );
}

#[test]
fn rust_sites_see_through_macros_attributes_and_nested_scopes() {
    let source = "pub fn it() {}\n\
        #[serde(default = \"it\")]\n\
        struct S { it: u8 }\n\
        fn f(s: S) { s.it; vec![it(1), s.it, S { it: 1 }]; map(it); }\n\
        fn g() { let it = it(); it; }\n\
        fn h() { it(); fn it() {} }\n\
        mod tests { use super::it; }\n";
    assert_eq!(
        roles("a.rs", source, "it"),
        [
            "1:Declaration",
            "2:Value",
            "3:Declaration",
            "4:Member(s)",
            "4:Value",
            "4:Member(s)",
            "4:Member(?)",
            "4:Value",
            "5:Local",
            "5:Value",
            "5:Local",
            "6:Local",
            "6:Local",
            "7:Import",
        ]
    );
    let paths = "#[error(\"no it here\")]\n#[with(\"a::it\")]\nuse it::{a, b};\nuse a::it::b;\n";
    assert_eq!(roles("a.rs", paths, "it"), ["2:Value", "3:Path", "4:Path"]);
}

#[test]
fn requested_aliases_keep_their_group_and_other_aliases_follow_the_import() {
    let source = "import { alpha as first, beta as second } from './lib';\nfirst(); second();\n";
    let found = extract("a.ts", source, b"alphabetafirst", &[5, 9, 14]);
    assert!(!found.broken);
    assert_eq!(found.modules.len(), 1);
    let module = &found.modules[0];
    assert_eq!(&source[module.start..module.end], "'./lib'");
    let sites = found
        .sites
        .iter()
        .map(|site| {
            assert_eq!(site.spelling_start..site.spelling_end, site.start..site.end);
            (&source[site.start..site.end], site.group, site.original)
        })
        .collect::<Vec<_>>();
    assert_eq!(
        sites,
        [
            ("alpha", 1, 0),
            ("first", 3, 0),
            ("beta", 2, 0),
            ("first", 3, 0),
            ("second", 0, 2),
            ("second", 0, 2),
        ]
    );
}

#[test]
fn shadowing_one_alias_leaves_another_alias_of_the_same_name_visible() {
    let source = "import { it as left } from './a';\n\
        import { it as right } from './b';\n\
        function f(left: number) { right(); left(); }\n";
    assert_eq!(
        roles("a.ts", source, "it"),
        [
            "1:Import", "2:Import", "1:Import", "2:Import", "3:Local", "3:Value", "3:Local",
        ]
    );
}

#[test]
fn rust_attribute_paths_keep_the_spelling_of_the_final_name() {
    let source = "#[serde(default = \"util::init\")]\nstruct S;\n";
    let found = extract("a.rs", source, b"init", &[4]);
    assert_eq!(found.sites.len(), 1);
    let site = &found.sites[0];
    assert_eq!(&source[site.spelling_start..site.spelling_end], "init");
    assert_eq!((site.group, site.original), (1, 0));
}

#[test]
fn cancellation_returns_an_error_instead_of_partial_sites() {
    let source = "it();\n".repeat(2048);
    let parsers = LanguageRegistry::new();
    for remaining in [0, 1, 5] {
        let mut checks = 0;
        let result = name_sites(&parsers, "a.ts", &source, b"it", &[2], &mut || {
            checks += 1;
            checks <= remaining
        });
        assert!(matches!(result, Err(NameSiteError::Cancelled)));
    }
}

#[test]
fn failed_checkpoint_returns_a_callback_error() {
    let parsers = LanguageRegistry::new();
    for fail_at in [1, 3] {
        let mut checks = 0;
        let result = name_sites(&parsers, "a.ts", "it();", b"it", &[2], &mut || {
            checks += 1;
            assert_ne!(checks, fail_at, "checkpoint failure");
            true
        });
        assert!(matches!(result, Err(NameSiteError::Callback)));
    }
}
