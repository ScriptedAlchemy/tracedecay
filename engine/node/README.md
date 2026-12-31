# In-process Node code engine

The addon links the C host in this directory with the [Blood engine](../blood/README.md). Build it and run its tests from the TraceDecay root.

```sh
bazel build //engine/node:addon
TRACEDECAY_ENGINE_ADDON=bazel-bin/engine/node/tracedecay_engine_node.node node --test engine/node/tests/*.cjs
```

Load the built `.node` file with `require` or `createRequire`. Each engine owns one project and worktree scope.

```js
const { CodeEngine } = require('./bazel-bin/engine/node/tracedecay_engine_node.node');
const engine = new CodeEngine('example.project', 'example.worktree');

async function run() {
  try {
    await engine.index([
      { path: 'src/lib.rs', source: 'pub fn target() {}' },
    ]);
    return await engine.impact('src/lib.rs', 'target');
  } finally {
    engine.close();
  }
}

run().then(console.log, error => {
  console.error(error);
  process.exitCode = 1;
});
```

- `declarationNames(files)` uses the language extractors to return each path's language, distinct declaration names and partial flag. It accepts the same bounded source rows as `index`. The reader uses these names to choose files. This job leaves the sealed graph intact and cannot supply locations or call edges.
- `outline(files, retained?, headCommit?)` keeps the declarations of these files without resolving relations and resolves to `{ summary, coverage, partialPaths }`. Until the next index, every read answers from the outline, with the IDs that a graph would give. The sealed graph stays as it is. `retained` names unchanged files of whatever answered last. A test is a declaration of a test file or one with a test marker, because only a graph knows which declarations a test reaches.
- `index(files, headCommit?)` resolves to `{ generation, headCommit?, coverage }`. Supply the complete source roster for the scope you want to query, including saved edits. Paths are canonical repository-relative logical paths. The optional caller-provided HEAD labels the snapshot and can stay fixed across edits. The addon admits up to 512 rows, 1 MiB of UTF-8 per file, and 8 MiB of UTF-8 source total. A roster with no supported source rejects.
- `indexRetained(files, retained, headCommit?)` accepts new or changed source bodies in `files`. Each `retained` row supplies a path and its original checkout digest in `sha256:<hex>` format. Together these lists specify the next roster. A retained row must match the active generation of this engine. Omitting a path drops it from the roster. The same size and file limits apply to both lists together.
- `facts(resolveImports?)` resolves to the files, symbols, relations, imports and unresolved references of the active generation, up to 8 MiB. When they do not all fit, the smallest files are kept whole and `notRead` lists each file left out. Relations to a file left out are omitted with it. Other reads still cover that file. The tests observe an index through it; the reader asks for answers instead.
- `search(words, limit, tiers, shown?)` ranks every declaration by its name and resolves to a page. `tiers` lists `{ path, tier }` for generated files (1) and copies of other projects (2), which rank behind the project's own.
- `dependencies(path, direction, limit, shown?)` resolves to a page of what the files declare that `path` imports from (`imports`) or that import from it (`imported-by`), with their import statements. The page lists the file nodes of `path` and each related file, and `edges` joins each pair once per import statement, and once more at the first call and the first other use between them. Every shown file gets its first edge before any file gets a further one, and `limit` caps the further edges.
- `unusedCandidates(path?)` resolves to `{ names, withheld }`: private functions that nothing in the sample uses. The caller counts how often the checkout spells each name, and `unused(path, names, limit, shown?)` resolves to a page of those that are mentioned once and that no decorator, lifecycle attribute or escaped spelling uses. A review is withheld when a file was not read completely.
- `map(fingerprint, files, streets, names?, shown?)` resolves to `{ notRead, guesses, uncheckedImports, structures, rows? }` for a map of the sample. `files` gives the order in which files take turns, and `streets` the ones whose building is described in `structures`. `rows` holds up to 200 `nodes` and `edges`, with connections between files first, and the counts of its coverage. The SHA-256 of the fingerprint, both ends, the kind and the authority names an edge. With the `names` that are mentioned once it also holds the `unused` functions, which make room from calls inside one file and leave the map before a connection between files does.
- A page is `{ summary, notRead, unresolvedImports, withheld, rows? }`. `rows` holds the parts of an answer as a reader sees them: `nodes`, `files`, `sourceDigests`, `resultLimitReached` and, for a search, `matches`. It is absent when the file is not in the sample. `shown` can ask for `identity` and name a `frame: { bytes, host }`. The rows of a page or a map are then cut until their JSON and the caller's own `host` bytes fit, or left out when nothing does.
- `users(facts)` finds the files that can use some declarations, and the ones that lead there. The host alone can read the checkout, so the search says what it has to know: it resolves to `{ asked: { paths, words, ahead, files } }` until `facts` hold enough, and then to `{ files, direct, support }`. A fact is a list of texts that starts with what it is about: `['wanted', path, name, kind, visibility, qualifiedName]` for each declaration, `['path', path, 'listed']` or `['path', path]` for a path that the checkout lists or not, `['word', word, ...files]` for the files that hold a word, and `['leads', path, leads]`. Words of `ahead` are needed next, for a host whose searches are slow. `direct` files name the file of a declaration and not only its package.
- `leads(files, name?)` resolves to one text for each `[path, source]`: what the file imports, passes on and renames, and whether it spells `name`. It means something only to `users` and `loaders`.
- `loaders(facts, searched)` finds the files that load the module of one declaration as a whole and never spell its name, with the same facts. `searched` says that a word only names files that can hold it.
- `marks(path, name, line)` resolves to the decorators and attributes at a declaration, through which other code can call it.
- `places(path?, containing?)` resolves to `{ notRead, files }`. Each file has `{ path, language, definitions, calls? }`. An opened `path` is the only file and lists every call between its own declarations with byte offsets. A call is `listed` when it is proven and stands inside its caller, and has a `line` when it is spelled as one name. Without a path, `definitions` holds the declarations whose name contains the text in any case.
- `impact(path, symbol?)` resolves to `{ generation, path, sourceDigest?, selection, symbols, callers, tests, coverage, importers?, leftOut? }`. Each entry in the first three result lists has `{ path, name, line, qualifiedName? }` with a one-based declaration line. A question about a whole file also lists its `importers` as `{ path, sha256, line }` with the first import of each file, and qualifies the names that the file declares more than once. `leftOut` names files that the importers could not be read from. `sourceDigest` hashes the supplied file bytes. Selection is `file`, `symbol`, `symbol_not_found`, `symbol_ambiguous`, or `file_not_indexed`. The engine retains the immutable generation across reads. Callers come from direct verified call edges. Tests are the declarations identified by the canonical test attribution that reach a selected symbol through any number of verified calls. A type mention, import or containing declaration does not establish reachability.
- Coverage is `partial` for the supplied roster with static-candidate relation semantics. Counters show indexed, partial and unsupported files, plus canonical edge abstentions. `notRead` lists each excluded path and reason, including source and parser work limits. A file with more than 4 MiB of extracted facts keeps the part that fits, from the start of the file, and appears in `partialPaths`. Excluded files have no facts and do not count as indexed. When no source can be read, the job still resolves with zero indexed files and every reason. A long call name is shortened to its member, such as `….send`, and does not exclude its file. Cancellation and the overall job deadline still stop publication. `testProviderState` reports the production attribution state within that scope. For a dense snapshot, `testAttributionLimited` identifies when the potential test-to-symbol pairs exceed the work budget and test attribution is unavailable. `resultLimitReached` flags any result list truncated at 256 entries.
- `selectProjectCodeV1(operation, limit, depth, path?, name?, filter?, shown?)` resolves one bounded selection for `status`, `symbols`, `callers`, `callees`, `references`, `impact`, `tests`, `affected` or `path` to `{ summary, state, unresolvedImports, notes, guessed, method?, rows? }`. `filter` can narrow the selector by `line`, supply `ranges` for `affected` or the `to` selector for `path`. Depth is limited to 4, or 8 for `path`. `rows` holds the parts of an answer as a reader sees them: `nodes`, `edges`, `files`, `unresolvedReferences`, `selection`, `sourceDigests`, `resultLimitReached` and, where they apply, `symbolGroups` and `pathSearch`. It is absent for `status` and when a file is not in the sample or a route does not fit. `notes` says what a reader has to know about the rows. `tests` shows the declaration alone when attribution was skipped.
- `method` names a Rust method whose calls through a receiver could be recognized by their spelling. The caller has to count the methods of that name, because the sample holds only files that can use this one. With `member: true` in the filter such calls join the answer as guesses, and `guessed` counts the last nodes that only a guess joins.
- With a `frame: { bytes, host, notes, spare }` in `shown` a selection gives up open references, repeated sites of a relation, descriptions and most digits of its identifiers before it selects fewer rows. The caller keeps so many of the `notes`, and drops `spare` bytes of its own afterwards. The state is `too-large` when nothing fits.
- `reached(operation, limit, depth, path?, name?, filter?)` takes the same arguments and resolves to every declaration the operation's walk arrives at: `{ path, name, qualifiedName, kind, visibility, hop }`. `hop` 0 is the selected declaration, and `path` walks from its `to` end. The reader looks these names up in the word index to choose the next files.
- `roomProgram(path?)` resolves to a list of JSON strings describing files of the active read generation for the map, one per file. The texts are entries of `files` in a `bramblewick.program/1` description. With a path it opens that file: every body in Rust, Python and Go gets its blocks, steps and exits, and other languages list their declarations. Without a path it names the declarations of every file. A file that no answer can show is left out.
- `program(files, entry?, names?)` describes JavaScript and TypeScript files that are read together, as one JSON text for each in the order of their paths. The texts are entries of `files` in a `bramblewick.program/1` description too. It needs no index and leaves the active generation alone. Calls lead through relative imports between these files, and everything else is outside. With `entry`, only that file and what it imports is read. With `names`, the bodies come without their blocks. A program admits 65,536 files and 512 MiB of UTF-8. A file with syntax that the parser cannot read says so in `diagnostics` and keeps the rooms of the rest.
- `shapes(files)` resolves to one JSON text for each JavaScript or TypeScript file: counts of its declarations, calls, branches and the like, and `shape`, a digest of its syntax and names. The map builds houses from them. A file that cannot be read whole gives `null`.
- `account(operation, depth, sources, root, others, path?, name?, filter?)` lists the places that the answer of a `selectProjectCodeV1` walk leaves unexplained. `sources` holds the texts of the indexed files, and `others` names further files below `root`, which the job reads itself. `places` lists every place where a followed name stands in any of these texts and that no relation, import, local variable or other declaration explains, at most 20 of a file, with its line and zero-based UTF-16 column, and `morePlaces` counts the rest.
- `cancel()` returns true when it accepts a cancellation request for active work. The rejected rebuild leaves the previous generation available. An instance accepts one asynchronous job at a time, with a 30-second cooperative work budget. The native boundary throws synchronously for invalid inputs, busy or closed instances, and rejects the promise for worker failures.
- `close()` is idempotent. It cancels active work cooperatively and refuses new jobs. Each successful index replaces the previous generation in memory. The caller supplies source discovery and the optional HEAD label. Restarting the process requires indexing the roster again. Closing an engine that indexed also returns freed allocator pages to the kernel on glibc hosts. Otherwise an idle process would keep the memory of its largest build.

Updates build privately after the code index checks checkout identity and parser compatibility. Unchanged files share immutable extraction artifacts with the active generation, even when the caller supplies all bodies through `index`. The engine resolves references against the new roster so a change to one file can update callers in other files.

The engine replaces the active generation only after validating the index, preparing query state, reserving resident memory and checking cancellation. A failed or cancelled candidate leaves the active generation intact. Closing the engine releases the retained index.

## Shared checkout reads

The standalone reader and hosted worker use the same Effect scope for discovery, sampling, admission, verification and cancellation. A scope retains up to two physical checkouts. Aliases share the engine and generation counter. A temporary map, place or lineage read borrows the checkout's idle engine. `beginSample()` sets aside its navigation generation and `endSample()` restores it. An interrupted read waits for its native job, then keeps the published generation. The owner records a successor's roster in the same settlement that reports its promotion. An engine whose first index never published is closed. A temporary read outside the retained set closes its engine after use.

The engine parses changed bytes and joins edges against the sealed generation. In the 64-file, 498-node workload in `plugin/t3/test/code/nativeSelector.test.ts`, a direct caller query transferred two files, two symbols and one relation. An outline transferred one file and one symbol. Cold status returned a census with zero graph rows. After an equal-length edit, the next index received one source body and 63 retained digests.

The worker counts the methods of a name in the whole checkout before an unresolved Rust receiver is worth showing. A name match remains a heuristic candidate. Only resolved calls participate in traversal and reaching-test attribution.

## Project memory

The addon also exports `rankBatch(query, tokens, candidates, now, signal?)`. This stateless function takes a query string and its search tokens, prepares one MAP-C query vector, and returns a promise for evidence in candidate order. It shares the encoder and scoring primitives with project-memory fact search. The caller supplies the lexical scores, candidate data and clock. Ranking opens no store.

Each candidate has `content: string`, `entities: string[]` and numeric `fts`, `jaccard`, `trust`, `updatedAt` and `retrievalCount` fields. Both `updatedAt` and `now` use milliseconds. All numbers must be finite and retrieval counts must be nonnegative safe integers. Each result contains `rawCosine`, `holographic`, `decay`, `reinforcement`, `score` and `scoreMillionths`.

A batch admits 32 candidates, 64 tokens or entities per text, 16 KiB of UTF-8 per text including its tokens or entities, and 128 KiB total including the query. Invalid inputs and a third outstanding batch throw synchronously. A batch runs on the Node worker pool with the same cooperative 30-second budget as indexing. Pass an optional `AbortSignal` to cancel pending work.

In `tests/conformance.cjs`, a callback queued in the same event-loop phase completed before the 32-candidate ranking batch. The suite also checks cancellation, reuse of the released capacity and the MAP-C score components.

## Word index

`WordIndex` holds the identifiers of every listed file, for any number of checkouts. One instance serves a process.

- `refresh(root, paths, ticket, buffers?, budgetMs?, git?)` reads the listed files that changed since the last refresh and resolves to a `WordView` of exactly these paths. `buffers` holds `{ path, text }` rows that count instead of the files on disk, for this view only. `cancel(ticket)` stops that refresh. What it read stays. `git` holds the output of `git ls-files --stage --debug -z` and a `git cat-file --batch` command. Files whose times and size still match their index entry are then read from Git's objects. `WordView.fromGit` counts them.
- `clear()` forgets everything.
- `WordView.rank(parts)` scores the files by their best identifier for lowercase `parts`, once over all identifiers and once over those that seem declared there. `holders(names)` lists the files that hold each name as a whole identifier, with the evidence for a declaration. `holdingParts(parts)` lists the files that hold every part.
- `WordView.sizes()`, `leftOut()`, `changed` and `bytes` report file sizes, the files that are too large, unreadable or found no room, the number of files read for this view and the memory of the whole index.

A view does not change after a later refresh. File numbers in its answers are places in `paths`. The index is a hint for choosing files: it knows words, not grammar.
