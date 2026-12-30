# Native grammar sources

[grammars.bzl](grammars.bzl) maps each key to its C entry point, the directory
containing `parser.c`, and the external scanner, if present. The first directory
component identifies its archive in [sources.bzl](sources.bzl). Registry
versions and SHA-256 digests identify the original crate archives. Git archives
are pinned to a revision and SHA-256. Bazel compiles the generated C unchanged,
with a separate include path for each parser. `//engine/grammars:runtime` is
the sole runtime: the C library of the pinned tree-sitter crate archive. It is
optimized in every build mode, because each file's speed depends on it, and
compiled without assertions. `runtime_renamed` is the same library for a test
that puts its own functions in front of three of them.

`//engine/grammars` links every parser behind a sorted table of entry points,
and the Blood engine depends on it. Blood searches that table by exact key. It
has 50 keys. The Markdown inline parser, used for fragments, is linked without
one.
PHP-only, OCaml interface/type and F# signature grammars are excluded.
The language registry maps Metal to C++, Astro and Svelte to TypeScript, and
selects JavaScript, TypeScript or TSX by extension.

## Source exceptions

- Kotlin and Lean use Arborium 2.18.2. Only the parser and scanner are
  compiled. Their former Cargo build-script path patch is unnecessary.
- The pinned large source archive supplies COBOL (including the sequence-area
  EOF scanner fix), Dockerfile, Protobuf and Quint. Both Markdown parsers come
  from tree-sitter-md 0.5.3, avoiding duplicate symbols.
- The Rust fork includes struct-pattern field attributes. The Perl pin
  retains the parser sources of 1.1.2.
- [WGSL 0.0.6](vendor/tree-sitter-wgsl/PROVENANCE.md)
  uses the checked-in parser, scanner and generated header.

## Compilation and notices

C11 builds use `-w -fvisibility=hidden` and Arborium adds `-Os`.
MSVC uses `/std:c11 /utf-8 /bigobj /w`.

`//engine/grammars:licenses` collects bundled notices and [upstream
licenses](licenses) omitted by the packages. The latter come from each
package's VCS revision or the Arborium README's upstream revision.
`_NOTICES` in [sources.bzl](sources.bzl) assigns them to their archives. The
three BASIC packages share the legacy-basic-tree-sitter notice. The
large bundle omits notices for its four selected vendor directories.
The repository writes `components.json`, which names the archive, version,
URL, digest and notices behind each directory, for the release inventory.
COBOL, Dockerfile and Protobuf notices come from yutaro-sakamoto/tree-sitter-cobol,
camdencheek/tree-sitter-dockerfile and mitchellh/tree-sitter-proto respectively.
Quint's vendored README specifies Apache-2.0.
