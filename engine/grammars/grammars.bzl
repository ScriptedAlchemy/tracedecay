"""Full provider keys, C exports, parser directories and external scanners."""

load("@rules_cc//cc:cc_library.bzl", "cc_library")

GRAMMARS = {
    "bash": ("tree_sitter_bash", "bash/src", "bash/src/scanner.c"),
    "batch": ("tree_sitter_batch", "batch/src", None),
    "c": ("tree_sitter_c", "c/src", None),
    "c_sharp": ("tree_sitter_c_sharp", "c-sharp/src", "c-sharp/src/scanner.c"),
    "clojure": ("tree_sitter_clojure_orchard", "clojure-orchard/src", None),
    "cobol": ("tree_sitter_COBOL", "large/vendor/tree-sitter-cobol/src", "large/vendor/tree-sitter-cobol/src/scanner.c"),
    "cpp": ("tree_sitter_cpp", "cpp/src", "cpp/src/scanner.c"),
    "dart": ("tree_sitter_dart_orchard", "dart-orchard/src", "dart-orchard/src/scanner.c"),
    "dockerfile": ("tree_sitter_dockerfile", "large/vendor/tree-sitter-dockerfile/src", "large/vendor/tree-sitter-dockerfile/src/scanner.c"),
    "elixir": ("tree_sitter_elixir", "elixir/src", "elixir/src/scanner.c"),
    "erlang": ("tree_sitter_erlang", "erlang/src", "erlang/src/scanner.c"),
    "fortran": ("tree_sitter_fortran", "fortran/src", "fortran/src/scanner.c"),
    "fsharp": ("tree_sitter_fsharp", "fsharp/fsharp/src", "fsharp/fsharp/src/scanner.c"),
    "glsl": ("tree_sitter_glsl", "glsl/src", None),
    "go": ("tree_sitter_go", "go/src", None),
    "gwbasic": ("tree_sitter_gwbasic", "gwbasic/grammar-src", None),
    "haskell": ("tree_sitter_haskell", "haskell/src", "haskell/src/scanner.c"),
    "hlsl": ("tree_sitter_hlsl", "hlsl/src", "hlsl/src/scanner.c"),
    "java": ("tree_sitter_java", "java/src", None),
    "javascript": ("tree_sitter_javascript", "javascript/src", "javascript/src/scanner.c"),
    "json": ("tree_sitter_json", "json/src", None),
    "julia": ("tree_sitter_julia", "julia/src", "julia/src/scanner.c"),
    "kotlin": ("tree_sitter_kotlin", "kotlin/grammar/src", "kotlin/grammar/scanner.c"),
    "lean": ("tree_sitter_lean", "lean/grammar/src", "lean/grammar/scanner.c"),
    "lua": ("tree_sitter_lua", "lua/src", "lua/src/scanner.c"),
    "markdown": ("tree_sitter_markdown", "md/tree-sitter-markdown/src", "md/tree-sitter-markdown/src/scanner.c"),
    "markdown_inline": ("tree_sitter_markdown_inline", "md/tree-sitter-markdown-inline/src", "md/tree-sitter-markdown-inline/src/scanner.c"),
    "msbasic2": ("tree_sitter_msbasic2", "msbasic2/grammar-src", None),
    "nix": ("tree_sitter_nix", "nix/src", "nix/src/scanner.c"),
    "objc": ("tree_sitter_objc", "objc/src", None),
    "ocaml": ("tree_sitter_ocaml", "ocaml/grammars/ocaml/src", "ocaml/grammars/ocaml/src/scanner.c"),
    "pascal": ("tree_sitter_pascal", "pascal/src", None),
    "perl": ("tree_sitter_perl", "perl/src", "perl/src/scanner.c"),
    "php": ("tree_sitter_php", "php/php/src", "php/php/src/scanner.c"),
    "powershell": ("tree_sitter_powershell", "powershell/src", "powershell/src/scanner.c"),
    "protobuf": ("tree_sitter_protobuf", "large/vendor/tree-sitter-protobuf/src", None),
    "python": ("tree_sitter_python", "python/src", "python/src/scanner.c"),
    "qbasic": ("tree_sitter_qbasic", "qbasic/grammar-src", None),
    "quint": ("tree_sitter_quint", "large/vendor/tree-sitter-quint/src", None),
    "r": ("tree_sitter_r", "r/src", "r/src/scanner.c"),
    "ruby": ("tree_sitter_ruby", "ruby/src", "ruby/src/scanner.c"),
    "rust": ("tree_sitter_rust", "rust/src", "rust/src/scanner.c"),
    "scala": ("tree_sitter_scala", "scala/src", "scala/src/scanner.c"),
    "sql": ("tree_sitter_sql", "sequel/src", "sequel/src/scanner.c"),
    "swift": ("tree_sitter_swift", "swift/src", "swift/src/scanner.c"),
    "toml": ("tree_sitter_toml", "toml-ng/src", "toml-ng/src/scanner.c"),
    "tsx": ("tree_sitter_tsx", "typescript/tsx/src", "typescript/tsx/src/scanner.c"),
    "typescript": ("tree_sitter_typescript", "typescript/typescript/src", "typescript/typescript/src/scanner.c"),
    "vbnet": ("tree_sitter_vb_dotnet", "vb-dotnet/src", None),
    "wgsl": ("tree_sitter_wgsl", "wgsl/src", "wgsl/src/scanner.c"),
    "zig": ("tree_sitter_zig", "zig/src", None),
}

def _flags(extra = []):
    return select({
        "@platforms//os:windows": ["/std:c11", "/utf-8", "/bigobj", "/w"],
        "//conditions:default": ["-std=c11", "-w", "-fvisibility=hidden"] + extra,
    })

def native_libraries():
    """Called inside the source repository so includes stay package relative."""
    # A test can put its own function in front of each renamed one.
    for name, renamed in {"runtime": [], "runtime_renamed": ["node_end_byte", "parser_parse_with_options", "tree_delete"]}.items():
        cc_library(
            # `lib.c` includes the whole library, as in the crate's own build.
            name = name,
            testonly = bool(renamed),
            srcs = ["runtime/src/lib.c"],
            textual_hdrs = native.glob(["runtime/src/**/*.c", "runtime/src/**/*.h", "runtime/include/**/*.h"], exclude = ["runtime/src/lib.c"]),
            includes = ["runtime/include", "runtime/src"],
            # Every file's speed depends on this library, so test builds optimize it too.
            copts = _flags() + select({
                "@platforms//os:windows": ["/O2"],
                "//conditions:default": ["-O3"],
            }),
            # Without NDEBUG a failed assertion would end the process.
            local_defines = ["NDEBUG", "_POSIX_C_SOURCE=200112L", "_DEFAULT_SOURCE", "_BSD_SOURCE", "_DARWIN_C_SOURCE"] +
                            ["ts_%s=real_ts_%s" % (function, function) for function in renamed],
        )
    for key, (_, directory, scanner) in GRAMMARS.items():
        root = directory.split("/")[0]
        arborium = key in ["kotlin", "lean"]
        cc_library(
            # A bare C grammar target would produce libc.a and shadow the system library.
            name = "grammar_" + key,
            srcs = [directory + "/parser.c"] + ([scanner] if scanner else []) + native.glob([root + "/**/*.h"], exclude = [root + "/node_modules/**"]),
            includes = [directory] + ([root + "/grammar", directory + "/tree_sitter"] if arborium else []),
            copts = _flags(["-Os"] if arborium else []),
        )

def _table(ctx):
    # The sorted rows and the function relocations share a single source of truth.
    keys = ctx.attr.keys
    output = ctx.actions.declare_file(ctx.label.name + ".c")
    lines = [
        "#include <stddef.h>",
        "typedef struct TSLanguage TSLanguage;",
        "typedef const TSLanguage *(*Entry)(void);",
        "typedef struct { const char *key; size_t length; Entry entry; } Grammar;",
    ]
    for key in keys:
        lines.append("extern const TSLanguage *%s(void);" % GRAMMARS[key][0])
    lines.append("const size_t td_grammar_count = %d;" % len(keys))
    lines.append("const Grammar td_grammars[] = {")
    for key in keys:
        lines.append('    {"%s", %d, %s},' % (key, len(key), GRAMMARS[key][0]))
    lines.append("};")
    ctx.actions.write(output, "\n".join(lines) + "\n")
    return [DefaultInfo(files = depset([output]))]

_grammar_table = rule(implementation = _table, attrs = {"keys": attr.string_list()})

def grammar_table(name, visibility):
    """Every parser, with the table that Blood searches by key."""
    # The inline Markdown parser reads fragments, so no file selects it by key.
    keys = sorted([key for key in GRAMMARS if key != "markdown_inline"])
    _grammar_table(name = name + "_rows", keys = keys)
    cc_library(
        name = name,
        srcs = [":" + name + "_rows"],
        implementation_deps = ["@grammar_sources//:grammar_" + key for key in GRAMMARS],
        visibility = visibility,
    )
