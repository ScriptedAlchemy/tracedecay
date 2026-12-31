"""Pinned parser sources. Read only C and header files from the archives."""

# Registry digests identify the original .crate archives, including their
# generated parse tables. No grammar generators or Rust build scripts run.
_CRATES = {
    "runtime": ("tree-sitter", "0.27.3", "8221f172d73e6d0f86fda99359d832340b3d96fa9e7a16893dd3dba485621efc"),
    "kotlin": ("arborium-kotlin", "2.18.2", "d2be9de4405957a7e6f9684d4774a8e743bb501ce5956d3e91da77e8e18a6fe6"),
    "lean": ("arborium-lean", "2.18.2", "02e3e3af99597613fc97e63696fdec5020506ffd9849bc4172b8e01056afa936"),
    "bash": ("tree-sitter-bash", "0.25.1", "9e5ec769279cc91b561d3df0d8a5deb26b0ad40d183127f409494d6d8fc53062"),
    "batch": ("tree-sitter-batch", "0.3.2", "d35f8d68cb5418f6fba9ff21fc02625ae14d59929d0937bbf719ab073b2315e1"),
    "c": ("tree-sitter-c", "0.24.2", "a9b2eb57a55fed6b00812912e730b7a275cf4fe98bfd6a5d76263d4438371728"),
    "c-sharp": ("tree-sitter-c-sharp", "0.23.5", "c1aac67f1ad71de1d6d39708d34811081c26dfa495658de6c14c34200849357c"),
    "clojure-orchard": ("tree-sitter-clojure-orchard", "0.2.8", "67b854ba5935d62a713280b867c09cae08c6ad2286895734b5550ed02122d8fd"),
    "cpp": ("tree-sitter-cpp", "0.23.4", "df2196ea9d47b4ab4a31b9297eaa5a5d19a0b121dceb9f118f6790ad0ab94743"),
    "dart-orchard": ("tree-sitter-dart-orchard", "0.3.2", "3fcc68a1fd54afbeabc13b64a07b1ef611805690800fa2a57c1d1b90970a902e"),
    "elixir": ("tree-sitter-elixir", "0.3.5", "66dd064a762ed95bfc29857fa3cb7403bb1e5cb88112de0f6341b7e47284ba40"),
    "erlang": ("tree-sitter-erlang", "0.16.0", "ceb442e728225d601db0661f60d64e166bd9b9a55c587f71d4e4f27378717cce"),
    "fortran": ("tree-sitter-fortran", "0.5.1", "ce58ab374a2cc3a2ff8a5dab2e5230530dbfcb439475afa75233f59d1d115b40"),
    "fsharp": ("tree-sitter-fsharp", "0.3.12", "87affbae0d85926cebaa1abb18660904540708ab2c9ed7547f4809e6188125db"),
    "glsl": ("tree-sitter-glsl", "0.2.0", "df0ee57cbf4c2b35d3a7f17a01bf33c0ef2e85987cb85e516ac8c6904c4e62ac"),
    "go": ("tree-sitter-go", "0.25.0", "c8560a4d2f835cc0d4d2c2e03cbd0dde2f6114b43bc491164238d333e28b16ea"),
    "gwbasic": ("tree-sitter-gwbasic", "0.2.0", "87f9d9d9fef555166cc1e31e57754d199552c24559424179323c27456e64a9aa"),
    "haskell": ("tree-sitter-haskell", "0.23.1", "977c51e504548cba13fc27cb5a2edab2124cf6716a1934915d07ab99523b05a4"),
    "hlsl": ("tree-sitter-hlsl", "0.2.0", "0ef1d03e58f55c1e313ac3418540f941a49a59605bd9447e1441091fafbd5df6"),
    "java": ("tree-sitter-java", "0.23.5", "0aa6cbcdc8c679b214e616fd3300da67da0e492e066df01bcf5a5921a71e90d6"),
    "javascript": ("tree-sitter-javascript", "0.25.0", "68204f2abc0627a90bdf06e605f5c470aa26fdcb2081ea553a04bdad756693f5"),
    "json": ("tree-sitter-json", "0.24.8", "4d727acca406c0020cffc6cf35516764f36c8e3dc4408e5ebe2cb35a947ec471"),
    "julia": ("tree-sitter-julia", "0.23.1", "4144731a178812ee867619b1e98b3b91e54c1652304b26e5ebe3175b701de323"),
    "lua": ("tree-sitter-lua", "0.5.0", "8daaf5f4235188a58603c39760d5fa5d4b920d36a299c934adddae757f32a10c"),
    "md": ("tree-sitter-md", "0.5.3", "2efd398be546456c814598ee56c0f51769a77241511b4a58077815d120afa882"),
    "msbasic2": ("tree-sitter-msbasic2", "0.2.0", "a555f9f0ccd1a94b602d11477b77d5db2957056b090767b70780435068afa7e2"),
    "nix": ("tree-sitter-nix", "0.3.0", "4952a9733f3a98f6683a0ccd1035d84ab7a52f7e84eeed58548d86765ad92de3"),
    "objc": ("tree-sitter-objc", "3.0.2", "9ca8bb556423fc176f0535e79d525f783a6684d3c9da81bf9d905303c129e1d2"),
    "ocaml": ("tree-sitter-ocaml", "0.24.2", "7d19db582b3855f56b5f9ec484170fbfb9ee60b938ec7720d76d2ee788e8b640"),
    "pascal": ("tree-sitter-pascal", "0.10.2", "adb51e9a57493fd237e4517566749f7f7453349261a72a427e5f11d3b34b72a8"),
    "php": ("tree-sitter-php", "0.24.2", "0d8c17c3ab69052c5eeaa7ff5cd972dd1bc25d1b97ee779fec391ad3b5df5592"),
    "powershell": ("tree-sitter-powershell", "0.26.4", "3faf304d44b9ddd4a7d97804bb8de7daf564336dd5a526dc6de5b39238243022"),
    "python": ("tree-sitter-python", "0.25.0", "6bf85fd39652e740bf60f46f4cda9492c3a9ad75880575bf14960f775cb74a1c"),
    "qbasic": ("tree-sitter-qbasic", "0.2.0", "32fcea65fab003a3fe41980be136590da1c3a51eeabde3973e972890e2292e78"),
    "r": ("tree-sitter-r", "1.3.0", "ffc9954ec870dcad6cffdd302b405306c68cf031ed79a78cd9746f6740d9fe20"),
    "ruby": ("tree-sitter-ruby", "0.23.1", "be0484ea4ef6bb9c575b4fdabde7e31340a8d2dbc7d52b321ac83da703249f95"),
    "scala": ("tree-sitter-scala", "0.26.15", "c5b7977ba9e6f0747363d02815f94b85156fce0ac60a9a66fc84b27d97e0122f"),
    "sequel": ("tree-sitter-sequel", "0.3.13", "711e236e1ae0708f911d8413c3b5656f522416cba683ea91589aebc49eda1b5a"),
    "swift": ("tree-sitter-swift", "0.7.4", "2688c06564afa397313e0db17d140a73e2c6a47f3884794614246167c9dd5dfd"),
    "toml-ng": ("tree-sitter-toml-ng", "0.7.0", "e9adc2c898ae49730e857d75be403da3f92bb81d8e37a2f918a08dd10de5ebb1"),
    "typescript": ("tree-sitter-typescript", "0.23.2", "6c5f76ed8d947a75cc446d5fccd8b602ebf0cde64ccf2ffa434d873d7a575eff"),
    "vb-dotnet": ("tree-sitter-vb-dotnet", "0.1.0", "180e4a199378505f9305c3d01d6ece8a8d34035f310de1c727693f8a2296025e"),
    "zig": ("tree-sitter-zig", "1.1.2", "ab11fc124851b0db4dd5e55983bbd9631192e93238389dcd44521715e5d53e28"),
}

_GIT = {
    "large": ("ScriptedAlchemy/tokensave-large-treesitters", "c79cf9b77a4ec49d1d30af2d1a8279a37ca1aea4", "32e7b0b253b1fe6116e9ddf543ed46ebd517b0458586d023b2aab6a920f78b12"),
    "perl": ("ganezdragon/tree-sitter-perl", "5b97493ce70686e22ec8b9ea261437147e342b49", "3ec896a9fdcd538cb04ab6c36402ecabc794ce83a53218737536265d42d4ae0d"),
    "rust": ("ScriptedAlchemy/tree-sitter-rust", "d737577441bf238d18be428ee6207779a55140aa", "31e7d6b853f5f45c5d5a9f2ad8df50e5ca2227d324487a8a4bae82f2ba4d72d7"),
}

# Notices in licenses/ for the archives that omit their own.
_NOTICES = {
    "cpp": ["cpp"],
    "fortran": ["fortran"],
    "glsl": ["glsl"],
    "gwbasic": ["legacy-basic-tree-sitter"],
    "haskell": ["haskell"],
    "hlsl": ["hlsl"],
    "java": ["java"],
    "json": ["json"],
    "julia": ["julia"],
    "kotlin": ["kotlin"],
    "large": ["cobol", "dockerfile", "protobuf", "quint"],
    "lean": ["lean"],
    "lua": ["lua"],
    "md": ["markdown"],
    "msbasic2": ["legacy-basic-tree-sitter"],
    "objc": ["objc"],
    "qbasic": ["legacy-basic-tree-sitter"],
    "ruby": ["ruby"],
    "toml-ng": ["toml"],
    "typescript": ["typescript"],
    "zig": ["zig"],
}

def _sources(ctx):
    downloads = []
    components = {}
    for root, (package, version, digest) in _CRATES.items():
        prefix = package + "-" + version
        url = "https://static.crates.io/crates/%s/%s.crate" % (package, prefix)
        components[root] = {"name": package, "version": version, "purl": "pkg:cargo/%s@%s" % (package, version), "url": url, "sha256": digest}
        downloads.append((root, prefix, ctx.download(url, root + ".tar.gz", sha256 = digest, block = False)))
    for root, (repo, rev, digest) in _GIT.items():
        prefix = repo.split("/")[-1] + "-" + rev
        url = "https://codeload.github.com/%s/tar.gz/%s" % (repo, rev)
        components[root] = {"name": repo.split("/")[-1], "version": rev, "purl": "pkg:github/%s@%s" % (repo, rev), "url": url, "sha256": digest}
        downloads.append((root, prefix, ctx.download(url, root + ".tar.gz", sha256 = digest, block = False)))
    for root, notices in _NOTICES.items():
        components[root]["notices"] = ["engine/grammars/licenses/%s.txt" % notice for notice in notices]
    for root, prefix, pending in downloads:
        pending.wait()
        archive = root + ".tar.gz"
        ctx.extract(archive, root, prefix)
        ctx.delete(archive)
    # Copies, because this repository can outlive the checkout that it was made from.
    wgsl = ctx.attr.wgsl
    for name in ["LICENSE", "src/parser.c", "src/scanner.c", "src/tree_sitter/parser.h"]:
        ctx.file("wgsl/" + name, ctx.read(ctx.path(wgsl).dirname.get_child(name)), executable = False)
    components["wgsl"] = {"path": wgsl.package + "/" + wgsl.name.rpartition("/")[0]}

    # The release inventory reads which archive fills each directory.
    ctx.file("components.json", json.encode_indent(components) + "\n")
    ctx.file("BUILD.bazel", """
load("@//engine/grammars:grammars.bzl", "native_libraries")
package(default_visibility = ["//visibility:public"])
native_libraries()
filegroup(name = "licenses", srcs = glob(["**/LICENSE*"], exclude = ["**/node_modules/**"]))
""")

grammar_sources = repository_rule(
    implementation = _sources,
    attrs = {"wgsl": attr.label(mandatory = True)},
)
