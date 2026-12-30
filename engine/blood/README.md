# Blood in the native engine

The Node addon links Blood 0.0.25 statically. Both the standalone CLI and T3
enter through the existing Node-API methods. Consumers need no Blood installation.
Bazel pins the compiler, standard library and verification package. The build
stages regular files in an isolated directory because Blood rejects symlinked
manifests. Both archive formats require the same checked, linted and tested
workspace. The release workspace omits test dependencies and files ending in
`_tests.blood`, so edits to those files rerun verification without rebuilding
the static library. Build with Clang 16 or newer on Apple silicon macOS or Linux.

```sh
bazel build //engine/blood:archive
bazel build //crates/tracedecay-engine-node:addon
TRACEDECAY_ENGINE_ADDON=bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node \
  node --test crates/tracedecay-engine-node/tests/*.cjs
```

On Windows x64 the archive target uses Blood's library-mode LLVM IR because
0.0.25 cannot emit COFF archives directly. Clang compiles each shard with
the target flags from Blood's manifest, then llvm-lib bundles the objects
into engine.lib for the same addon. Both tools must be on PATH alongside
the MSVC toolchain and Windows SDK. Linux with LLVM can cross-build the
archive with `bazel build //engine/blood:windows_archive`. Only a Windows
build can verify the final link and run the Node tests on that platform.

## Comparing generation builds

After building the addon, run this command once per revision with the same
Bazel configuration, machine, Node version and libuv pool size. The example
uses Node's default pool, matching the T3 reader benchmark. A large inherited
`UV_THREADPOOL_SIZE` can increase process memory and startup costs.

```sh
env -u UV_THREADPOOL_SIZE \
  TRACEDECAY_ENGINE_ADDON=bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node \
  node crates/tracedecay-engine-node/tests/support/generation-benchmark.cjs
```

Each fresh engine indexes 96 TypeScript files, resolves imports and finds
the callers of the first function. Compare the output hashes first. Only the
generation ID is normalized. Timings are in milliseconds for the three calls
together, with one warmup and three measured iterations. `medianRunPhasesMs`
breaks down the iteration with the median total so its three entries add up
to that total. Each phase includes the Node bridge. Peak RSS includes
Node, the warmup and JSON serialization. Small differences between runs can
reflect machine load or allocator behavior.

## Ownership

[Engine admission](lifecycle.blood) allocates a lifecycle handle and a
separate engine block. The [Node bridge](../../crates/tracedecay-engine-node/src/blood.rs)
initializes the aligned provider payload with the project scope. Only the owning JavaScript thread admits work, samples, signals,
finalizes or retires a job. The [Node-API queue](../node/node_api.c) lends the
worker exclusive access to the engine and a separate atomic cancellation
cell. Rust supplies the typed operation and converts its result on the
JavaScript thread. The queue releases the request there after settlement
or on setup failure. Word refresh uses the same queue with a separate
ticket directory so multiple refreshes can wait on a shared index.

The [Blood dispatcher](engine.blood) allocates storage for a candidate, lends
the provider the current generation and asks it to initialize the new payload.
The provider writes only on success. The linear candidate distinguishes an
uninitialized allocation from a ready generation. After the atomic claim,
a linear settlement identifies exactly what must be released. Blood calls
the Rust destructor only for initialized payloads and frees the allocation
through the same C allocator that created it. Addresses never leave the
native engine or serve as snapshot identities.

A sample holds navigation aside. Cancellation and failed builds leave both
live generations unchanged. Ending a sample restores navigation before
releasing the sample. Rust owns the canonical extraction records inside
each generation and supplies the destructors for those records.

Explicit close blocks admission and signals an active worker. Garbage
collection also closes admission but lets a pending promise finish even
if its caller has released the engine object. Blood detaches an idle
engine immediately. Otherwise retirement releases the cell and detaches
the closed engine. Detachment releases both generations, drops the
provider payload and frees the engine block exactly once. The lifecycle
handle survives explicit close until both finalization and retirement.

The finite model covers the four combinations of worker presence and
closure, allocation refusal and repeated retirement. It assumes serialized
admission and eventual worker retirement. It checks detachment decisions,
excluding the actual destructors and pointer lifetimes. Node exercises
repeated close during a replacement with both generation slots occupied.

[Job control](cancellation.blood) allocates a state byte and a start time per
job and retires them when the last worker or abort listener releases its handle.
Blood decides which transitions may compete and interprets the result.
The caller supplies an atomic acquire load and an acquire-release
compare-exchange, from Rust for engine jobs and the C host for ranking.
Blood reads the monotonic clock itself for engine jobs and checks a queued
job before its provider runs. The ranking host still supplies elapsed whole
milliseconds. [Settlement](jobs.blood)
claims completion before the final clock sample for both generation work
and ranking. Blood refuses publication at 30,000 ms or later. Cancellation
takes precedence over expiry. A failed compare-exchange refuses the operation. A bridge
error prevents publication and is reported separately from cancellation.
The decision model checks three job states and two invalid codes with and
without expiry. The competing-task test uses Blood atomics. Node tests
exercise the actual host callbacks. Neither verifies every thread schedule.

[Generation materialization](materialization.blood) decides reuse from parent
identity observations, plans extraction windows, allocates and sorts the file
table, seals the symbol table and then resolves relations. Blood tracks the
initialized prefix and requests charges for retained and temporary bytes.
The Rust host supplies the snapshot, typed records and destructors.
The [record allocator](records.blood) reserves each table before filling it
and releases only initialized values if a producer stops early. An unchanged
file shares its records with its parent. Changed files are parsed from their
new bytes. No parse tree is stored in a published generation.

[Fact admission](extraction_admission.blood) parses at most the first MiB of a
source and admits up to four MiB of facts per file. Only an oversized file
needs a selection. Declarations come first in source order, each with the edge
that contains it, then other edges, imports and calls. The first row that does
not fit ends the budget, and rows without a kept declaration cost nothing. The
selection holds only the kept IDs. It reserves that workspace before allocating
it and checks for cancellation every 1,024 rows. Blood states the outcome and
its reason from the errors, the cut and the extent of the parse. Rust still
lends the rows of its artifact and applies the decisions.

The [language registry](language_registry.blood) derives a descriptor for each
compiled parser and hashes the whole set into the revision that generations
record. Tests check every row of the table for canonical and unambiguous names,
so a registry is only refused for an unknown or repeated ordinal.
[Snapshot intake](snapshot_intake.blood) refuses repeated, unordered and
noncanonical files, then present files without a registered language.

[File facts](file_facts.blood) collects declarations, calls, edges, imports,
arities, Go method sets and TypeScript evidence in one record. The
[document walk](item_extraction.blood) sends every visitor's findings to one
graph. It parses Rust macro bodies and the inline text of Markdown blocks
itself, and a refused parse keeps its place among the document's errors. Blood
[orders and deduplicates the rows](file_facts_order.blood) before Rust reads them.
[Storing a file](file_store_facts.blood) turns the facts of one file into the
[record](file_store.blood) that generations share, or refuses them with the
[first rule they break](file_refusal.blood). Names and IDs stay views into the
text of the facts until the record copies what it keeps.
[Declared symbols](file_symbols.blood) are in the order of source span,
qualified name and kind. Equal spans share the earliest enclosing row.
Blood counts the repeats of each qualified name and kind, then uses the
[canonical writer](identity.blood) to bind each logical identity to the file
and each physical occurrence to the source bytes. The record lists symbols by
occurrence, and every other table names them by ordinal in that list.

A generation [orders the symbols of all files](generation_seal.blood) by
occurrence, rejects a repeated one, and orders imports by path. Rust still
hands over parser rows and reads typed records, so a [bridge](file_bridge.blood)
takes each file's facts, lends its record back,
[seals the generation](generation_store.blood) with relations that name symbols
by ordinal, and lends the sealed order. A generation is charged for both
copies.

[Same-file resolution](file_resolution.blood) indexes the spellings of
[declarations](file_candidates.blood) and the file's imports once. An ID that
several symbols share, or none has, binds nothing. That takes precedence over
an unsupported relation. The last extracted arity applies before
[candidate selection](local_targets.blood). Rust impl aliases yield to inherent
methods. Eligible Rust cfg variants bind together only when they share a
qualified name and symbol kind.

A reference that finds no target [stays open](file_retention.blood) for the
generation if another file could declare it. A resolved reference suppresses an
open one only at the same caller, relation kind and exact byte span. A fallback
declaration span cannot prove a call. A TypeScript receiver row survives only
if an open call remains at that caller and span. The same
[relation masks](relation_mask.blood) apply to local, imported and cross-file
targets. Syntax-exact edges bypass the masks.

[Cross-file selection](cross_selection.blood) follows explicit Rust imports,
enclosing globs and qualified paths. It handles cfg variants and shares
[method identity rules](rust_methods.blood) with same-file resolution. It reads
imports, references and names in the stored files. Its [index](cross_index.blood)
adds one fixed-size row per symbol, the files that declare each name and the
[source roots](cross_roots.blood) that Cargo manifests and entry points imply.
Blood admits the size of the index before building it.

[Relations](relations.blood) asks the TypeScript answers, the other module
answers and then this selection about each file, and reports the file once its
relations are admitted. Go interfaces follow. The result joins the relations
of each file, ordered by symbol ordinals. [Import targets](import_targets.blood)
come from the same lookups when a query asks for them.

[Module resolution](module_resolution.blood) uses project paths and package
evidence for Python, Java, Go and Ruby. It reads the stored files directly
and keeps only ordinals and package tables beside them. A
[binding table](binding_table.blood) holds one answer for each import or
reference. A name from outside the project still makes a Python star import
ambiguous, while a missing one does not.

[TypeScript module resolution](ts_modules.blood) builds one source and
package index per batch of distinct importer and specifier pairs. Blood
checks relative paths, inherited compiler aliases, workspace packages
and base URLs. Declared TypeScript and Babel output directories map back
to source in longest-prefix order. [Manifest pairs](manifest_pairs.blood)
decodes the few `package.json`, compiler configuration and `Cargo.toml` pairs
that resolution reads, from the source text that their symbols keep. A
malformed or shortened pair contributes nothing.

[TypeScript binding](ts_bindings.blood) keeps one scope of ordinals per
source and leaves only a qualified name open to another lookup. The
[export walk](ts_exports.blood) visits each module and name once per
lookup. Named exports shadow declarations and wildcard exports. Multiple
paths to one occurrence bind, while distinct occurrences remain ambiguous.
[Receiver resolution](ts_receivers.blood) uses exact caller spans and
looks up an awaited return type in the factory's defining module. Import
queries keep the direct file and the defining symbol separate.

[Go interface satisfaction](go_seal.blood) reads the method rows of the
generation's files in place. [Go names](go_keys.blood) qualify every type
token by package and module path, and intern owners, selectors and
signatures. Interface embeddings [expand](go_expansion.blood) once, and
[promoted selectors](go_promotion.blood) are walked by depth. Multiple paths
to a shared interface at the same depth tie. The
[implementor index](go_satisfaction.blood) checks every required signature
before it adds an edge. A generic or empty interface, or one that embeds a
type outside the project, gains no edge. Each edge names symbol ordinals and
carries the span of the implementing type. The tables and every growth of the
edge rows are admitted before they are allocated.

[Symbol spans](symbol_spans.blood) determine which source bytes accompany a declaration.
[Body and signature pieces](symbol_pieces.blood) split at stable member boundaries
or overlapping UTF-8 windows. Blood [folds blank gaps](symbol_fold.blood) into
adjacent pieces that fit the byte limit. Only the resulting span survives.

[Index tasks](index_tasks.blood) run a whole job on one joined thread with the
stack that extraction needs. Its units, one per file, run on at most the
[admitted width](parallelism.blood) of lanes on Blood's task pool, and their
rows come back in input order. An engine runs one job at a time, so the pool
is the only CPU budget of the process. It has one runnable token per CPU and
hands a joining thread's token on. A job at width 1 never starts the pool.

A trap in a plain Blood closure ends the job that started it. Each unit
therefore calls one exported function through `contain`, which logs the trap
and returns its code as that unit's failure. The other units still finish.
A trapped call runs no cleanup. It loses the buffers of its own file but
nothing that its caller owns.

[Resident memory](resident_memory.blood) sets the pressure thresholds.
The [ledger](memory_ledger.blood) tracks reservations and keyed generation charges.
[Platform sampling](memory_platform.blood) reads process and container limits
through the C host. [Footprint](footprint.blood) totals retained allocations
using element layouts from the host.

[Telemetry](telemetry.blood) serves every native crate through the
[domain host](../../crates/tracedecay-domain/src/telemetry.rs). Set
`TRACEDECAY_SPAN_TIMINGS=1` to log each span close and state event to stderr.
A close line carries its own time plus the count, total and longest close for
that name. With any other value Blood allocates no state and only errors are
logged. Blood reads the monotonic clock, measures one in 32 hot-loop passes
and writes each line whole. The sampling count is shared by every hot loop.
Rust reads the setting once. Blood locks its shared mutex only to update
totals or the sampling count. Lines from concurrent spans can therefore appear
out of order. Names must be source literals. Blood refuses new names after 128
and logs the refusal as an error. Steps written in Blood run inside `timed`, or
`timed_sample` in a hot loop, with the same process handle. It is zero when
timings are off, and it may cross an export into parallel work. No lock is held
while a step runs, so a trap in it only loses its own close line.

[Generation planning](generation_planning.blood) identifies the languages
present in a snapshot, checks the repository prefix and sequence number of
its parent and hashes the inputs of the next identity. [Intake](snapshot_intake.blood)
checks and hashes the snapshot rows that Rust lends. The selector receives a
generation identifier only after assembly succeeds.

[Generation assembly](assembly.blood) selects reuse or fresh extraction,
allocates the prepared index and reservation slots, and charges the index
plus the roster with saturating arithmetic. The [generation
header](generation.blood) is a typed borrowed header carrying `Roster`,
`IndexStorage` and the report handle. Rust supplies canonical extraction,
index population and the shared process memory service. Rust owns the staging
destructors and nested provider records. A provider returns success only after
writing its slot. Blood destroys initialized values and releases storage in
reverse allocation order on refusal. At retirement, Blood calls the destructor
callback for published values, drops the report and frees the index,
reservation and roster blocks.

[Generation report storage](generation_report.blood) copies the ID, provider,
counts and omissions into a `std.hot` shared box. The stored copy is independent
of returned JavaScript results. The [report renderer](report_render.blood)
borrows that box during impact.

The [assembly model](assembly_tests.blood) covers fresh and reusable scopes,
ordinary and saturating charges, unread and invalid inputs, and failure at
each provider or allocation step. It checks cleanup across two closes.
The model assumes synchronous callbacks that honor the initialization
contract. It cannot verify Rust destructors or pointer validity.

The finite [retirement model](generation_model_tests.blood) covers sealed and
unsealed headers across zero through three prepared rows. It checks one
destructor callback, one report drop and one release per nonzero block in
retirement order. It assumes matching C layouts and valid C lifetimes for the
borrowed header and provider records. It excludes destructor bodies and raw
pointer safety.

[Word refresh](word_refresh.blood) schedules readers in batches of 32 files.
Each reader scans straight into a row, combining evidence for repeated
spellings. It keeps its own vocabulary, file stamps and hosted versions until
the readers join. [Labels](word_labels.blood) add words that no identifier
spells: a generated header, and modules that a script can export as a whole.
Blood tests [Unicode word boundaries](word_unicode.blood) and merges
vocabularies in reader order. It remaps rows in parallel and publishes each
reader's files in order. A spelling that cannot fit leaves the whole file out
of the view. [Source selection](word_sources.blood) handles Git eligibility,
batch responses and decoding. The [Node host](../node/words.md) supplies files,
processes, the clock and asynchronous work.

[View queries](word_queries.blood) read the pinned rows once per call for
ranking, part coverage and exact holders. Blood locks the shared vocabulary
only while looking up identifiers or scoring the prefix visible to the view.
It releases the lock before calling [Node-API](node_values.blood) on the JS
thread. The host resolves the functions at addon load and supplies the C
property descriptor and typed-array layouts. Each result owns its buffers,
including repeated names in a single request.

The [word index](words.blood) admits up to 33,554,432 packed entries
(128 MiB of identifiers and evidence). Blood allocates immutable rows,
ranks declarations and titles, checks part coverage and looks up exact
evidence. A zero evidence mask denotes a use, so missing names need a
separate value. The [vocabulary](vocabulary.blood) owns append-only UTF-8
text and offsets for worker batches and the shared index. Blood assigns
ordinals, checks the 64 MiB text budget, and scores the vocabulary in one
call per search. A failed growth can leave spare capacity. Only a complete
word advances both logical lengths. Blood stores a hash and one-based ordinal
in each occupied slot and compares the original UTF-8 bytes on hash matches.
The table has no deletions and grows before occupancy exceeds three quarters.
Merging a worker batch numbers its spellings in order and then frees them.
Only the table of shared ordinals remains to translate its rows. Rust lowercases
Unicode per identifier and pins shared rows across views with Arc. The
[word pool](word_pool.blood) follows collision chains and compares the packed
words before sharing a row. Under capacity pressure it rebuilds the directory
with only the rows pinned outside the pool. The eight-state model varies
liveness for three colliding rows and substitutes an equality predicate for
raw memory reads. The last view returns
each allocation to Blood even after the checkout cache has been cleared.
The two-identifier model exhausts the evidence bits for split search terms.
A second model checks compact equality and prefix matching against explicit
separator removal for names up to three characters over a four-byte alphabet.
Neither model covers concurrent refreshes or Unicode case conversion.
A native test forces a single probe chain through two failed resizes and
checks that retry preserves previous ordinals. This exercises allocation
refusal at the index boundary, without proving raw memory safety or all
allocation failure sequences.

The [checkout cache](checkouts.blood) owns the sixteen most recently
selected roots. Each root stores its full name and a resizable table of
file rows. The host supplies randomized path keys, platform stamps and
hosted versions. Blood copies version bytes, distinguishes a missing
version from an empty version, and checks the stamp only for settled disk
rows. A read joins its lanes before changing the table. Only the completed
prefix enters a view. An omitted file expires on its 32nd missed refresh.
A new root is allocated before evicting the oldest one. A failed file
allocation leaves its prior row intact. Publication is per row, so a later
failure can leave earlier complete rows cached.

Each live row may hold a strong reference to a shared word block. Blood
acquires and releases this reference through the Arc provider. Views
retain independent references. The 33-state age model checks reset and
expiration. It assumes serialized refreshes and distinct file keys. It
does not prove pointer safety, reference counts or absence of hash
collisions. Native tests exercise chain growth and replacement. Node tests
exercise version changes, root eviction and views retained across clear.

[Source admission](source_admission.blood) orders validated paths, refuses
duplicates before reading their payloads and budgets incoming source bytes.
[Capture](source_admission_capture.blood) walks the sorted prior roster once
to match paths and reject stale retained digests. It decides which new files
are unsupported and which are parsed for import statements, and finds the
statement around a binding. Blood hashes source bytes and the ordered roster.
Rust supplies language registrations, import spans and the Node argument reader.

[Discovery](discovery.blood) queues new sources for one parallel parse, then
limits their names to a shared budget and marks files partial in roster order.

The [file roster](roster.blood) allocates contiguous slots for the sorted
provider records and their extraction flags. Blood checks capacity and the
combined byte budget for new and retained files before each insertion.
Retained bytes accumulate with saturating addition only after successful file
admission, and a refused file leaves them unchanged.
Blood adds the source and statement bytes of each record and searches the
sorted rows, while Rust compares one canonical logical path at a time.
Rust initializes the granted slot immediately and destroys the initialized prefix before Blood frees
the block. The extraction provider retains the strings, source buffers and
statement spans within those records. Outlines use the same roster. Source
validation at the Node boundary still bounds incoming JavaScript strings.

[Source indexing](anchors.blood) allocates one zeroed layout for file ranks,
admission, symbol labels and anchors. Each file uses eight bytes. Each
symbol has a 20-byte anchor and a 56-byte label on supported 64-bit hosts.
The label borrows simple names, qualified names and kinds from the immutable
symbol records. Rust keeps those records alive until the layout is released. A zero file slot distinguishes an absent anchor from file zero.
A zero site slot with a valid anchor means the declaration cannot be rendered.
The provider lends file occurrences and symbol spans. Blood checks bounds
and locates sites using one file's line offsets at a time. The layout is
charged to the generation until retirement or failed preparation.

[Evidence binding](evidence.blood) joins references against relation sites
by source occurrence, kind and both byte offsets. Rust interns canonical
occurrences, including distinct IDs for unpublished sources. Blood retains
one eight-byte word per edge or reference, with a minimum of one word,
plus a class byte per edge.
An edge stores two one-based symbol slots. An unresolved reference stores
its source slot. Zero denotes a missing endpoint and the maximum 64-bit
word denotes a bound reference. Traversal, facts and name accounting borrow
the table in canonical order. Failed joins and retired generations release
it through the same allocator.

[Ordinal sets](attribution.blood) validate ordinals before allocating immutable
bitmaps.

[Test roots](test_roots.blood) are read from a sealed generation. A callable
symbol is a test when its file is a test file or a test marker annotates it.
The coverage walk follows the ordered edges and counts what every test
reaches, summed over the tests. A generation over the limit is limited. Its
bitmap then names potential tests, which select no route.

- [Index planning](index.blood) uses canonical scope and file comparisons to
  decide which files need extraction. The Rust index provider captures and
  seals snapshots and holds the typed records for each file.
- [Fact transfer](facts.blood) charges fixed row costs, derives relation counts
  from the retained graph and admits complete files in increasing byte order.
  Canonical file order breaks ties. The [read loop](fact_transfer.blood)
  checks cancellation between pages and selects symbols, relations and
  unresolved references from packed evidence in pages of 256 rows. Both
  endpoints of a relation must survive admission. [Fact answers](fact_answer.blood) and
  [query answers](result_answer.blood) store result cells in an owned
  [tape](result_tape.blood). [Node delivery](result_values.blood) converts
  those records to JavaScript on the calling thread.
- [Impact selection](impact.blood) decides whether to walk incoming calls.
  [Impact queries](impact_query.blood) project calls, walk incoming callers,
  and stream symbol, caller and test ordinals into separate bounded outputs,
  keeping the first 256 distinct display keys without limiting traversal
  seeds. Cancellation is checked during projection and traversal, while
  streaming each list and before delivery. The bridge compares path, name and
  line and hydrates the delivered slots. The small membership oracle checks
  all four-row streams over three keys with two slots; query tests cover
  ambiguity, duplicate callers, limits, walk interruption and rejection.
  Node covers duplicate calls at capacity and late insertions.
- [Query dispatch](query.blood) validates bounded selectors and filters, checks
  generation availability, resolves path endpoints in order and selects the
  traversal view. [Selection](selector_execution.blood) handles candidates,
  traversal plans and result limits. Ambiguous or missing endpoints stop
  the search. A withheld candidate or incomplete route makes the result
  unavailable. Rust supplies symbol evidence, graph rows and Node results.
- [Result admission](render.blood) keeps membership in a Blood vector for
  the life of one query. Sorted ranges distinguish file and declaration
  citations, nodes, relations, direct callers, member sources and sites.
  New edges require both endpoints. A visible source can still be returned
  if the target does not fit. Starting a group clears only its caller range.
  The bounded model compares all three-edge streams from five example edges
  at limits one through three with independent sets. It checks emission flags,
  hidden targets and duplicates. It assumes consistent edge identities and
  serial access to the borrowed buffer.
- [Reference selection](reference_budget.blood) emits member sites first,
  sorts borrowed record handles by source order and budgets related and
  supplemental evidence independently. Equal keys keep their extraction
  order. Blood walks the reference slots and checks token spans against
  declaration anchors. Rust supplies typed evidence, compares tied names
  and writes the Node response. The ordering test covers refusal and
  mixed evidence. It cannot establish pointer lifetimes, comparator laws
  or correct extraction for arbitrary languages.
- [Declaration selection](declarations.blood) sorts anchored declarations by
  path rank, line, byte offset and ordinal once when sealing. Blood retains
  16 bytes per declaration, charged to the generation. Queries filter files,
  lines and ranges in that order and count matches beyond the display limit.
  Blood compares the borrowed names directly and checks cancellation
  every 256 rows.
  File impact uses all matches, even when its display rows are truncated.
  Blood lends the ordered prefix directly to each consumer. For affected
  symbols it compacts admitted ordinals in place and visits every caller
  group before adding import context. The group model checks each subset
  of four ordinals and interrupts delivery at every provider call.
- [Parsing](parse_document.blood) looks up compiled [C grammars](../grammars/README.md)
  through the [provider](grammar_provider.blood). Blood owns parser setup,
  [work limits](parse_policy.blood), [scanner fitting](grammar_fit.blood),
  recovery and cleanup. Rust lends source bytes and a cancellation callback
  and takes ownership of the accepted tree for extraction.

- [Components](grammar_component.blood) use the same rewrite to blank all of
  an Astro or Svelte file except its script, so TypeScript positions are those
  of the component. A failed rewrite is the file's parse error.
- [Rust recovery](recovery_rust.blood) handles a Rust 2024 `safe` modifier
  on a function or static in an unsafe extern block. The retry must parse
  cleanly and preserve every original byte position.

- For [C](recovery_c.blood), [C++](recovery_cpp.blood),
  [Fortran](recovery_fortran.blood) and [TypeScript](recovery_typescript.blood),
  Blood walks the damaged tree and proposes a repair. Blood checks for
  ASCII substitutions that preserve line endings before retrying once.
  C++ can retain a corrected prefix when Blood verifies that the
  [damaged suffix](recovery_suffix.blood) has the same top-level symbols and
  byte ranges and still contains an unrecovered site.
- [Syntax recovery](recovery_sites.blood) visits damaged subtrees in source
  order. Blood counts outermost errors and missing tokens, records the first
  diagnostic and sends inserted semicolons separately. A C++ retry needs
  only the first definite error. Rust checks the report before publishing
  the document. Blood [checks ownership](recovery_coverage.blood) against
  extracted callables. A semicolon must fall strictly inside a callable
  to leave its coverage intact.
- [Nesting limits](syntax_walk.blood) use a Tree-sitter cursor to detect a
  child beyond the extractor limit. Only then does Blood copy the source for
  repair. Blood masks the affected subtrees in place, preserving byte offsets
  and line endings. If a repaired tree is still too deep, the next passes
  mask the enclosing top-level items and finally the root. Blood reparses
  with the remaining fuel and reports partial coverage.
- [Syntax traversal](syntax_walk.blood) walks the recovered Tree-sitter tree
  in preorder. Blood filters punctuation, checks the row limit before
  polling for cancellation and interns kind and field names by spelling in
  first-seen order. It sends each new spelling once and keeps the
  five-column rows until every subtree is closed.
- [Syntax queries](syntax_query.blood) decide whether a file can be read,
  choose its grammar key, limit the read to 400,000 rows and five seconds
  and name the resulting state. Blood looks up the grammar, parses under the
  document's [plan](parse_policy.blood) with its one repair, reports the clock
  and job, and copies the completed table. The nesting cut does not apply
  because the walk is not recursive. A cancelled job or a failed check of the
  job outranks a finished walk, and neither replaces a parse failure. Only a
  completed walk returns rows.
- [Item extraction](item_extraction.blood) walks a borrowed Tree-sitter cursor.
  The [item graph](item_graph.blood) tracks declaration ordinals and scope.
  C and C++ share the [iterative call walk](shader_calls.blood) with shaders.

- [Inheritance](inheritance.blood) selects owners, base links and same-name
  candidates from sealed endpoint pairs. Structural flags share the class
  byte with the public traversal mask but never authorize a public edge.
  Blood walks base types and implemented interfaces using the compressed
  rows and breadth-first traversal. The accounting query keeps the resulting
  candidate set and the followed symbol-to-name map in Blood. Both are
  released with the query. Blood orders name lookups. Rust retains
  the canonical relation rows for reporting individual source locations.
- [Relation selection](projection.blood) admits verified edges by view, direction,
  endpoint, and anchor availability. Blood stores a four-byte canonical ID
  per selected relation and builds row keys directly from generation slots.
  File impact may cross published symbols without anchors. Project queries
  require both anchors. During relation selection, an admitted containment
  edge suppresses file membership for the requested declaration. Otherwise
  Blood returns its anchored file for display after traversal. Membership
  consumes no walk budget.
- [Dependency projection](dependencies.blood) joins resolved bindings to
  anchors, deduplicates module statements, and orders direct uses before
  transitive module imports. A local use, type import, or re-export cannot
  alone propagate impact to a whole module. Rust supplies resolved paths,
  statement spans and UTF-16 lengths. Blood lends the provider at most
  1,024 rows at a time, checks cancellation between batches and allocates
  an exact-size table of selected import edges and builds adjacency keys
  directly from it. Rust borrows names by import ordinal and calls the Blood
  release function when the graph drops, including after cancellation.
  The 32-state import model varies anchor presence, binding length,
  re-export, type and module flags for a repeated statement. It checks
  edge keys, source ordinals and ordering before allocation. It assumes
  correct input from language resolution. Eight cases check propagation
  through one intermediate file. A separate 1,024-state model checks two
  paths into a shared dependent and a cycle back to the first importer.
- [Graph construction and traversal](graph.blood) allocate compressed rows
  in Blood for the duration of a query. The key scratch buffer is released
  before traversal. Grouped walks share the rows and each gets a fresh
  breadth-first queue. [Walk reporting](walk.blood) sorts each row using
  [source order](traversal_order.blood), selects endpoints from packed pairs
  and import links, and stores requested visits, evidence and routes in Blood.
  [Graph state](traversal.blood) owns projected relations and imports and
  releases them together. Blood allocates seeds and orders evidence by rank,
  path ordinal and span. Rust lends the names and kinds for bytewise tie breaking.
  Routes share a contiguous step buffer. [Selection](selector_execution.blood)
  admits edges, direct callers and routes from that report without leaving
  Blood. Only the visits of a reach report are lent to Rust. The bridge can
  also read adjacency rows directly.
- [Accounting names](account_names.blood) groups reached declarations by
  canonical spelling before source reads. A name counts as callable only
  when every declaration in its group is callable. Blood sorts home slots
  by file and sets and clears the corresponding flags around each visit.
  It orders and packs the spellings, and finds the group of an override by
  binary search. Rust lends the reached ordinals and the sealed strings.
  A 64-state model checks all presence and callable combinations for three
  symbols with two spellings across two files. It checks a visit to
  unindexed text as well as both files.
- [Reach and accounting](accounting.blood) distinguish the public walk from
  the names whose uses still need explaining. Both count the full traversal
  against the budget. [Accounting execution](account_execution.blood)
  refuses truncated walks before reading files and omits names at the last
  hop. Neither needs a list of followed edges. Blood builds a
  [per-query evidence index](account_evidence.blood) from the sealed pairs
  and anchors. It asks for spans, roles and resolved imports 128 rows at a
  time, partitions by file and joins relations by end offset. Sealed import
  order determines the first enclosing binding, including unresolved ones.
  It compares the local name of an import with the spelling in use. Rust
  still resolves import targets and lends the relation spans.
  A 64-state model checks one relation against a parsed or broken mention,
  varying group, inheritance, call kind and span boundaries. It assumes valid
  ordinals and does not cover import resolution or cancellation. Blood decides
  whether a use is explained by a call, another relation, a binding,
  a module path or syntax.
- [Source observations](source_observations.blood) decide whether to request
  syntax extraction, index sites by byte offset and track top-level declarations,
  imports and aliases. Literal matches precede aliases. Equal offsets retain
  input order. Blood keeps the earliest 20 unexplained positions and counts
  displaced results. It computes lines and classifies the retained positions
  before writing them to the [answer](account_answer.blood).
  A 128-state model checks evidence combinations at one use. A separate
  interruption test checks that cancellation suppresses the entire prefix.
  The model assumes valid parser spans and excludes simultaneous readers.
  A bounded model
  compares the selection with independent ordinal ranks for up to three
  positions and two output slots. Node exercises the production cap and CRLF.
- [Accounted files](account_files.blood) come from the query, from a host that
  read the checkout, or from [disk](checkout_text.blood). At most 64 readings
  are held at a time, and they are explained in file order. A reading decodes
  the text and, when a followed name occurs in it, walks the
  [syntax of its names](name_sites.blood). Each reading is an export of its
  own because a trap in a pool closure ends the whole query. The parse inside
  it is contained again: a grammar that fails costs its file the syntax only.
- [Word boundaries](source_matches.blood) are shared by source accounting
  and whole-module search. The [token scanner](token_scan.blood) recognizes
  declarations, member bindings, test titles and star exports. It keeps
  dollar signs and non-ASCII bytes in code identifiers. The independent
  [text pass](text_words.blood) splits Unicode punctuation and emits escape
  suffixes. Both passes intern names directly in the reader's vocabulary.
- [Ranking inputs](rank_inputs.blood) belong to one Blood box per call.
  Node reads JavaScript properties on the calling thread. Blood checks each
  UTF-8 length before Node copies the string, limits each record to 16 KiB
  and the batch to 128 KiB, and validates numeric fields. The worker consumes
  the box. If a call fails before scoring, the C host drops the box.
  The [scorer](ranking.blood) reads the stored strings directly. It tokenizes,
  orders and deduplicates labels, encodes the MAP-C
  role and text vectors, and computes cosine similarity and score components
  in candidate order. Each vector contributes to a running sum before its
  storage is released. Dividing once before normalization preserves rounding.
  The [C host](../node/ranking.c) reads the properties, queues the batch on
  Node's worker pool and holds the queue permit through promise settlement. No
  Rust runs in a ranking call. The addon only registers the function on load.
  The [input model](rank_inputs_tests.blood) checks byte limits, incomplete
  records and refusals with two candidates and a five-byte batch.
  Recorded coefficient digests and score fixtures check specific examples.
  They do not prove equivalence across all Unicode strings or platforms.
- [Source readers](readers.blood) schedule the checkout reads of a word refresh.
  A Blood atomic assigns disjoint ranges after admission. Each admitted
  range finishes before the join, so a soft stop
  exposes only the completed prefix. The Blood [ticket directory](tickets.blood)
  routes cancellation to the latest registration for each ticket. Retirement
  checks cell identity so a displaced job cannot remove its successor.
  Lookup scans outstanding tickets for one word index. The Node bridge
  serializes access, supplies the clock and withdraws the registration before
  freeing the worker cell, including when a task drops before execution.
  The replacement test checks serialized actions, not thread interleavings.
  A budget
  stop returns a partial view, while explicit cancellation rejects the promise
  and keeps completed reads for the next refresh. A worker error rejects the operation.

## Verification boundary

The archive action runs the native Blood tests before linking. The graph
model explores all directed three-node graphs including loops, every seed
subset and depths zero through three. Its oracle enumerates paths in order
of length, seed and neighbor. It checks the production graph constructor,
traversal, first predecessor, visited count and every hop in the packed
report for all attributed non-seeds. It checks for duplicate destinations,
gaps and trailing steps. This uses ordered input and a modeled edge reader.
It does not verify the host comparator or the FFI transfer.
Separate examples exercise interruption, truncation and early termination.
The declaration property compares the ordered prefix and total against
a line-by-line scan on generated cases. This is sampled evidence.

The fact transfer test enumerates three file costs from zero through three
and budgets from zero through nine. It checks each admission against the sum
of all cheaper files and earlier ties. A 576-state model compares selection
with an independent budget calculation for two files, varying admission,
anchors and cross edges. Addon tests exercise the full transfer
limit with 15,000 declarations and check omission reports and endpoint closure.

The roster model explores 85 sequences of up to three attempts against two
slots and a two-byte budget. It checks capacity, readable counts and byte
charges after each accepted or refused file. Node exercises a retained file
with new input one file over the budget and at exactly eight MiB.

The projection model checks 32 combinations of endpoint anchors, scope,
direction and near restriction across three views. Its fixed rows include
unpublished endpoints, an annotation and an observed call. The same model
checks when containment suppresses the file membership result.

The binding model checks all 64 subsets of six reference sites against the
production join, including two targets per site, unpublished occurrences and
one-field differences. It checks packed endpoints, pending counts and bound
markers. It assumes the provider interns distinct occurrences distinctly.

Anchor tests cover out-of-bounds offsets, blank text, final lines and
unassigned file slots.

The query model checks all 32 combinations of source and target outcomes
(missing, unique, ambiguous or withheld) and route budget sufficiency.
It exercises the production dispatcher with modeled provider replies. Node
tests cover actual name resolution, absent files and bounded route rendering.

The parser model checks the production settlement decision for every combination
of tree availability, fuel exhaustion, interruption, expiry and caller control.
It covers synthetic EOF even when the scanner returns a tree. Extraction tests
exercise real suspended parses, incremental reuse and included ranges.

The publication model explores build failure, successful preparation,
cancellation, deadline expiry, atomic claim and settlement. It assumes the
host's compare-exchange has one winner. It checks refusal precedence,
publication, and which allocation needs destruction or uninitialized storage
release. The temporal check permits stuttering and proves eventual settlement
assuming a continuously enabled worker eventually runs. Removing this fairness
assumption must produce a liveness counterexample. Separate tests cover allocation refusal and closing during a sample.
The verifier requires exhaustive exploration of these finite models.
The tests also enumerate three-file invalidation decisions and exercise
sample restoration and floating-point boundaries.

A separate path model checks 1,728 combinations of graph, target, depth
and budget, including refusal before the target and a zero-hop answer.
The ordinal model replays 768 subsets and generation sizes using the
production allocator. It checks both sides of two word boundaries.
Fact transfer checks 576 two-file plans around the 8 MiB limit. Reference
and impact models each check 768 streams for order, limits and refusal.

Ranking admission has a finite queue model. A 120-case grid checks score
components and rounded millionths at fixed lexical inputs against tabulated
decay and boost values. Unicode tokenization has fixture tests. The reader
model checks 512 single-lane schedules, including stop, denial and read
failure. It assumes atomic claims and excludes simultaneous lanes.

The ticket model replays 1,555 serialized histories against the actual
directory, checking both tickets after each registration and retirement.
It assumes the host lock and distinct live cell addresses. The inheritance
model checks every non-self base graph and owner subset on three types.
It compares the ordered candidates and accounting membership tables with
direct reachability across 512 states, assuming correct name comparisons.
The discovery model checks 2,160 cases of two parsed files around an
oversized one against maximal feasible prefixes. Resource cleanup across the native boundary lacks an end-to-end
model.

The claim model checks 19 schedule prefixes for cancellation and completion
with scripted loads and an indivisible compare-exchange. The invalidation
model checks 2,916 revision chains using supplied identity and scope facts.
It assumes correct identity comparisons. Further models check stable rows
for 256 interleaved adjacency streams, declaration order for 512 input
combinations, 1,296 packed word streams and 121 collision histories for
the spelling index. These small inputs exercise insertion and reuse.
They do not cover arbitrary table growth.

The models do not prove the Rust memory model, C pointer lifetimes,
unbounded graphs, parser correctness or scheduling fairness. The addon
conformance tests exercise these interfaces with actual Node workers.
