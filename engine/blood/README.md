# Blood in the native engine

The Node addon links Blood 0.0.29 statically. Both the standalone CLI and T3
enter through the existing Node-API methods. Consumers need no Blood installation.
Bazel pins the compiler, standard library and verification package. The build
stages regular files in an isolated directory because Blood rejects symlinked
manifests. Both archive formats require the same checked, linted and tested
workspace. The release workspace omits test dependencies and files ending in
`_tests.blood`, so edits to those files rerun verification without rebuilding
the static library. Build with Clang 16 or newer on Apple silicon macOS or Linux.

```sh
bazel build //engine/blood:archive
bazel build //engine/node:addon
TRACEDECAY_ENGINE_ADDON=bazel-bin/engine/node/tracedecay_engine_node.node \
  node --test engine/node/tests/*.cjs
```

On Windows x64 the archive target uses Blood's library-mode LLVM IR because
0.0.29 cannot emit COFF archives directly. Clang compiles each shard with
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
  TRACEDECAY_ENGINE_ADDON=bazel-bin/engine/node/tracedecay_engine_node.node \
  node engine/node/tests/support/generation-benchmark.cjs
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
separate engine block with the project scope behind it. Only the owning
JavaScript thread admits work, samples, signals, finalizes or retires a job. The
[Node-API queue](../node/node_api.c) lends the worker exclusive access to the
engine and a separate atomic cancellation cell. The queue releases the request
there after settlement or on setup failure. Word refresh uses the same queue
with a separate ticket directory so multiple refreshes can wait on a shared
index.

The [Blood dispatcher](engine.blood) allocates storage for a candidate, lends
the entry the current generation and asks it to fill the new
[header](generation.blood). An entry writes only on success. The linear
candidate distinguishes an uninitialized allocation from a ready generation.
After the atomic claim, a linear settlement identifies exactly what must be
released. A header names three Blood boxes: the roster, the sealed generation
with its index and charge, and the report. Addresses never leave the native
engine or serve as snapshot identities.

An outline has a slot of its own. It stands in for the graph until the next
index, and a sample hides both. A sample holds navigation aside. Cancellation and failed builds leave both
live generations unchanged. Ending a sample restores navigation before
releasing the sample.

Explicit close blocks admission and signals an active worker. Garbage
collection also closes admission but lets a pending promise finish even
if its caller has released the engine object. Blood detaches an idle
engine immediately. Otherwise retirement releases the cell and detaches
the closed engine. Detachment releases both generations and frees the engine
block exactly once. The lifecycle
handle survives explicit close until both finalization and retirement.

The finite model covers the four combinations of worker presence and
closure, allocation refusal and repeated retirement. It assumes serialized
admission and eventual worker retirement. It checks detachment decisions,
excluding the actual destructors and pointer lifetimes. Node exercises
repeated close during a replacement with both generation slots occupied.

[Job control](cancellation.blood) allocates a state byte and a start time per
job and retires them when the last worker or abort listener releases its handle.
Blood decides which transitions may compete and interprets the result.
The C host supplies an atomic acquire load and an acquire-release
compare-exchange.
Blood reads the monotonic clock itself and checks a queued job before its
provider runs. [Settlement](jobs.blood) claims completion before the final
clock sample for both generation work and ranking. Blood refuses publication
at 30,000 ms or later. Cancellation takes precedence over expiry. A failed compare-exchange refuses the operation. A bridge
error prevents publication and is reported separately from cancellation.
The decision model checks three job states and two invalid codes with and
without expiry. The competing-task test uses Blood atomics. Node tests
exercise the atomic operations of the host. Neither verifies every thread schedule.

The [publication proof](job_outcome.proof) covers all eight combinations
of claim, expiry and success. Status 1 requires all three conditions to
permit publication, and every eligible job gets status 1. The
[source proofs](#source-proofs) also cover admission, expiry and settlement.

[Building a generation](generation_build.blood) shares every file whose
occurrence and language the parent has and reads the others in windows as wide
as the job. The first failed file in the order of the roster is the error, and
a trap names the file, its digest and its place. The build then orders the
files, seals the symbols, resolves relations across all files and orders the
imports. It states all bytes that it holds before each step that grows them. It
never changes the parent, and a refusal releases whatever it made. No parse
tree is kept in a published generation.

[One file](generation_unit.blood) is one export, because only an export contains
a trap. Everything that crosses it is flat. Its reservation pays for the
selection of its facts and ends with it.

The [generation job](generation_job.blood) plans the identity, opens the
construction charge, builds, seals the index and takes the charge that the
published generation keeps until it retires. Answers read a shared reference, so
no box stays claimed while they run. The [index entries](index_entries.blood)
capture the files, run the job on a thread of its own and fill the header last,
because nothing after that may refuse the job. An outline reads the same files
without resolving them and publishes nothing.

[Fact admission](extraction_admission.blood) parses at most the first MiB of a
source and admits up to four MiB of facts per file. Only an oversized file
needs a selection. Declarations come first in source order, each with the edge
that contains it, then other edges, imports and calls. The first row that does
not fit ends the budget, and rows without a kept declaration cost nothing. The
selection holds only the kept IDs. It reserves that workspace before allocating
it and checks for cancellation every 1,024 rows. Blood states the outcome and
its reason from the errors, the cut and the extent of the parse. One call takes
a file from its source to the record that generations share: it parses,
extracts, admits and [stores](file_store_facts.blood). The job's control cell
stops the parse.

The [language registry](language_registry.blood) derives a descriptor for each
compiled parser and hashes the whole set into the revision that generations
record. Tests check every row of the table for canonical and unambiguous names,
so a registry is only refused for an unknown or repeated ordinal.

[File facts](file_facts.blood) collects declarations, calls, edges, imports,
arities, Go method sets and TypeScript evidence in one record. The
[document walk](item_extraction.blood) sends every visitor's findings to one
graph. It parses Rust macro bodies and the inline text of Markdown blocks
itself, and a refused parse keeps its place among the document's errors. Blood
[orders and deduplicates the rows](file_facts_order.blood).
`//engine/blood:extraction_test` checks these rows, with one
[file](extraction/tests) for each language. All of its tests share one
[program](extraction/main.c), which links the engine with an
[export](extraction/extraction.blood) that prints the facts of a file as JSON.
The addon does not contain that export. `//engine/blood:extraction_heap_test`
cancels reads throughout the parser's work and checks that they release its
heap.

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
occurrence, rejects a repeated one, and orders imports by path. Its relations
name symbols by ordinal. A [stored generation](generation_store.blood) is
charged for its tables and for every file, shared ones included, so releasing
either of two generations leaves the other covered.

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

A job may use the [processors](processors.blood) that the scheduler gives the
process, within the CPU quota of its cgroup and of every group above it. The
C host counts processors and Blood reads the quota, for cgroup v1 and v2. The
count follows the rules of Rust's `available_parallelism`.

A trap in a plain Blood closure ends the job that started it. Each unit
therefore calls one exported function through `contain`, which logs the trap
and returns its code as that unit's failure. The other units still finish.
A trapped call runs no cleanup. It loses the buffers of its own file but
nothing that its caller owns. `//engine/blood:containment_test` links these
lanes and the ledger with an export that traps. On Linux and macOS,
`//engine/blood:job_trap_test` runs whole jobs of the addon's engine and gives
one wrong node end at each place in turn. After every trap the published
generation still answers, and its files can be reused. A trap in the parse of an
accounted file costs that file its syntax, and the account still answers.

[Resident memory](resident_memory.blood) sets the pressure thresholds.
The process has one [ledger](memory_ledger.blood), whose handle the C host
keeps. Each reservation is a linear value that is released once. A job's
reservations share an operation, and ending the operation returns whatever a
trapped unit still held. A published generation has a charge of its own.
[Platform sampling](memory_platform.blood) reads process and container limits
through the C host. [Charges](footprint.blood) saturate, so one that cannot be
stated is refused.

[Telemetry](telemetry.blood) logs what the engine's steps cost. Set
`TRACEDECAY_SPAN_TIMINGS=1` to log each span close and state event to stderr.
A close line carries its own time plus the count, total and longest close for
that name. With any other value Blood allocates no state and only errors are
logged. Blood reads the monotonic clock, measures one in 32 hot-loop passes
and writes each line whole. The sampling count is shared by every hot loop.
The [C host](../node/engine.c) reads the setting once, when the addon loads, and
every job carries the process handle that it opened. Blood locks its shared mutex only to update
totals or the sampling count. Lines from concurrent spans can therefore appear
out of order. Names must be source literals. Blood refuses new names after 128
and logs the refusal as an error. A step runs inside `timed`, or `timed_sample`
in a hot loop. The handle is zero when timings are off, and it may cross an
export into parallel work. No lock is held while a step runs, so a trap in it
only loses its own close line.

[Generation planning](generation_planning.blood) identifies the languages
present in a snapshot, checks the repository prefix and sequence number of
its parent and hashes the inputs of the next identity.

[Generation report storage](generation_report.blood) copies the ID, provider,
counts and omissions into a `std.hot` shared box. The stored copy is independent
of returned JavaScript results. The [report renderer](report_render.blood)
borrows that box during impact.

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
It releases the lock before calling [Node-API](result_values.blood) on the JS
thread. The host resolves the functions at addon load and supplies the
typed-array layout. Each result owns its buffers,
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
Only the table of shared ordinals remains to translate its rows. Blood lowercases
Unicode per identifier, and the C host counts the views that pin a shared row. The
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

Each live row may hold a strong reference to a shared word block. The C host
counts these references, and Blood asks it to take and release them. Views
hold references of their own. A file whose content was never read is not known
by its version or its times, so the next refresh tries it again. The 33-state age model checks reset and
expiration. It assumes serialized refreshes and distinct file keys. It
does not prove pointer safety, reference counts or absence of hash
collisions. Native tests exercise chain growth and replacement. Node tests
exercise version changes, root eviction and views retained across clear.

[Source inputs](source_inputs.blood) take the files of one call in the byte
order of their paths. The [C reader](../node/sources.c) hands over one
JavaScript value at a time. Blood refuses a bad path, a duplicate or a source
over the budget from what it has seen, before the next value is read.
[Capture](source_capture.blood) finds each file's language, hashes it, reads
its [import statements](source_imports.blood) and matches it with the roster of
the previous generation. A stale retained digest refuses the job.

[Discovery](discovery.blood) reads the declaration names of each supplied file
on the shared task pool. A trap leaves only its own file without names. Blood
then limits the names to a shared budget and marks files partial in path order.

A question about uses starts before there is a generation, because the host
has to know which files to index. The [search for users](name_users.blood)
runs from the start each time with everything the host has said so far. Where
it needs more, it [ends and says what](inquiry.blood). For
[scripts](script_users.blood) a file has to import the declaration, directly or
through files that pass it on, under any name that one of them gives it. For
[Rust](rust_users.blood) a crate or a module has to lead there. What a file
says about other modules, its [leads](file_leads.blood), is
[read from its words](source_leads.blood). A parser would miss a type that a
comment imports and code inside a text. A declaration can also be used
[without its name](unnamed_uses.blood), through a mark or by a file that loads
its whole module.

The [file roster](roster.blood) holds the captured files with their ranks, the
unread files with their reasons and the content identity of the snapshot.
Generations share the source of an unchanged file, so replacing one keeps its
text in place. New and retained files share one byte budget. The roster states
the source and statement bytes that its generation is charged. Outlines use the
same roster.

[Sealing](index_seal.blood) derives the tables that answers need beside the
records of a generation. It joins each record to the roster by path and
occurrence, checks that every relation joins two symbols and has a known kind,
and refuses a symbol outside its source. Queries rely on those checks. Each
file keeps its rank and a one-based record, where zero is a file that no answer
can show. Each symbol has a 20-byte [anchor](anchors.blood). A zero site slot
means that the declaration cannot be displayed. Sites are located with one
file's line offsets at a time. The [index](sealed_view.blood) holds no text.
Names, kinds and signatures are read from the record of the symbol, and a query
borrows both through one `SealedView`. Its bytes are charged to the generation
until retirement.

The [read entries](read_entries.blood) answer facts, selections, places, reach,
impact and accounts for the Node host. Each takes the grant and the request
of its job and leaves one tape. A stopped entry leaves nothing, and
[settlement](settlement.blood) finds out why it stopped. An entry holds
references to the generation and its index. It never keeps one of their
boxes claimed while it walks, parses or reads a file, so a trap in one query
leaves the generation to the next.

[Evidence binding](evidence.blood) drops a reference that a relation from the
same symbol explains, by kind and both byte offsets. The others are kept as the
symbol and the row in its record, in the order of the records. A relation's
class follows from its kind and authority, so no table repeats it.

[Ordinal sets](attribution.blood) are bitmaps with one bit for each symbol.

[Test roots](test_roots.blood) are read from a sealed generation. A callable
symbol is a test when its file is a test file or a test marker annotates it.
The coverage walk follows the ordered edges and counts what every test
reaches, summed over the tests. A generation over the limit is limited. Its
bitmap then names potential tests, which select no route.

- [Fact transfer](facts.blood) charges a fixed cost for each row and every text
  in it, and admits complete files in increasing byte order. Canonical file
  order breaks ties. [Fact answers](fact_answer.blood) write the rows of the
  admitted files straight from the records. Both endpoints of a relation must
  survive admission, while an import may name a target that was left out.
  [Facts](fact_answer.blood), [query answers](result_answer.blood),
  [impact](impact_query.blood) and [reports](report_render.blood) store cells in
  an owned [tape](result_tape.blood). [Node delivery](result_values.blood)
  converts those records to JavaScript on the calling thread.
- [Pages](declaration_page.blood) list declarations of a whole generation. They
  read the same budget of facts, so a file that does not fit is left out whole.
  A [search](search_answer.blood) scores names in lower case. The
  [neighbors of a file](dependency_answer.blood) come from resolved imports and
  proven calls and uses. The [review](unused_candidates.blood) of a map names private
  functions without a use in its sample.
  [Rows](answer_rows.blood) carry what a reader sees. Their
  [places](source_places.blood) count UTF-16 units behind the UTF-8 signature.
  A page knows the [size of its JSON](json_size.blood) and is cut until it fits
  the frame that it shares with its host. The models compare sizes with written
  JSON, places with a walk over the characters, scores with a list of rules and
  every small frame with arithmetic.
- A review of unused code starts without an index. A
  [listing](unused_listing.blood) keeps what each file spells once, and reads from
  its syntax tree [what it imports](unused_leads.blood), whether that spells
  what it takes, and [what a computed path can mean](unused_loads.blood) as a
  [pattern](unused_paths.blood). The host only asks about names that stand once in
  all text, so the [rule](unused_exports.blood) looks for code that takes a module
  whole. It settles each export as unused, kept, kept by the first file that takes its
  module, or in a file that nothing but a test or a story imports. An import without a
  certain place keeps its project. [Settings](unused_settings.blood) place an alias and
  name code that a tool loads, and other [texts](unused_texts.blood) can name a module.
  One question can mean the whole checkout for each of thousands of imports, so
  [sorted paths](unused_spans.blood) answer it once. The host indexes only the files with
  a hint, and the [answer](unused_answer.blood) [parses](unused_syntax.blood) one
  again only where a Python decorator or an escaped spelling could use the
  declaration. It reads attributes from the text.
- A [map](map_answer.blood) shows up to 200 nodes and edges of a sample. Edges
  between files come first, in the order of their digests, and then the files
  take turns with their declarations. A frame takes edges before nodes. A
  review of unused functions takes the room of calls inside one file and is
  left out before a connection between files is. The models compare the choice
  with sets as bit masks and the cut with a list of all states.
- [`places`](places_answer.blood) lists declarations of a file. An opened file also
  gives every call between its own declarations, and the host draws the
  statements around them. The models compare the owner of a Go method with runs
  of characters and the listed calls with every kind, authority and span.
- [Impact selection](impact.blood) decides whether to walk incoming calls.
  [Impact queries](impact_query.blood) project calls, walk incoming callers and
  list symbols, callers and tests separately, keeping the first 256 distinct
  display keys of each without limiting traversal seeds. Cancellation is checked
  during projection and traversal, while listing and before delivery. The small
  membership oracle checks all four-row streams over three keys with two slots.
  Query tests cover ambiguity, duplicate callers, limits, interruption and a
  limited attribution. Node covers duplicate calls at capacity and late
  insertions. A question about a [whole file](module_impact.blood) adds its
  importers and the qualified names that tell its declarations apart.
- [Queries](query.blood) validates bounded selectors and filters.
  [Selection](selector_execution.blood) resolves path endpoints in order, picks
  the traversal view and admits results. Ambiguous or missing endpoints stop
  the search. A withheld candidate or an incomplete route makes the result
  unavailable. Sets hold the admitted nodes, relations, citations and member
  calls in the order of admission. New edges require both endpoints. A visible
  source can still be returned if the target does not fit. The bounded model
  compares all three-edge streams from five example edges at limits one through
  three with independent sets.
- The [answer of a selection](selection_answer.blood) places every edge and open
  reference for an editor. Calls through a receiver named after a Rust type can
  join it as guesses. In a small frame it first gives up what a reader misses
  least, and then selects fewer rows. Each path and identifier is stored once.
  The models check receiver names, guesses at every limit, short identifiers and
  the form that every frame shows.
- [Reference selection](reference_budget.blood) emits member sites first, sorts
  the other open references by source order and budgets related and supplemental
  evidence independently. Equal keys keep their extraction order. Blood checks
  token spans against declaration anchors. The ordering test covers
  interruption and mixed evidence. It cannot establish correct extraction for
  arbitrary languages.
- [Declaration selection](declarations.blood) sorts anchored declarations by
  path rank, line, byte offset and ordinal once when sealing. Blood retains
  16 bytes per declaration, charged to the generation. Queries filter files,
  lines and ranges in that order and count matches beyond the display limit.
  Cancellation is checked every 256 rows.
  File impact uses all matches, even when its display rows are truncated.
  Affected symbols list every caller group before import context.
- [Parsing](parse_document.blood) looks up compiled [C grammars](../grammars/README.md)
  through the [provider](grammar_provider.blood). Blood owns parser setup,
  [work limits](parse_policy.blood), [scanner fitting](grammar_fit.blood),
  recovery, trees and cleanup. The parser's callbacks read the job's
  [control cell](jobs.blood) themselves, so a cancelled or expired job stops
  the parse without a call into its host. No tree leaves Blood.

- [Components](grammar_component.blood) use the same rewrite to blank all of
  an Astro or Svelte file except its script, so TypeScript positions are those
  of the component. A failed rewrite is the file's parse error.
- [Rust recovery](recovery_rust.blood) handles a Rust 2024 `safe` modifier
  on a function or static in an unsafe extern block. The retry must parse
  cleanly and preserve every original byte position.

- For [C](recovery_c.blood), [C++](recovery_cpp.blood),
  [Fortran](recovery_fortran.blood) and [TypeScript](recovery_typescript.blood),
  Blood walks the damaged tree and proposes a repair. TypeScript can also
  parse `f<typeof import("m")>(x)` as two comparisons without reporting an
  error. For that tree shape the retry substitutes one byte in the import
  keyword. The extractor keeps the original source positions and skips
  calls inside type queries. A damaged argument list must have just one
  trailing comma after an intact expression. Blood checks for ASCII
  substitutions that preserve line endings before retrying once.
  C++ can retain a corrected prefix when Blood verifies that the
  [damaged suffix](recovery_suffix.blood) has the same top-level symbols and
  byte ranges and still contains an unrecovered site.
- [Syntax recovery](recovery_sites.blood) visits damaged subtrees in source
  order. It records the first error or missing token and every inserted
  semicolon. A C++ retry needs only the first definite error. Blood
  [checks ownership](recovery_coverage.blood) against extracted callables.
  A semicolon must fall strictly inside a callable to leave its coverage
  intact. The same module spells the reason that callers read.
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
  document's [plan](parse_policy.blood) with its one repair and keeps the
  completed table. The nesting cut does not apply because the walk is not
  recursive. A cancelled or expired job outranks a finished walk but
  does not replace a parse failure. Only a completed walk returns rows.
  [The answer](syntax_tape.blood) names the digest of the source it describes.
  [The catalog](catalog.blood) lists every language that the addon ships.
- [Item extraction](item_extraction.blood) walks a borrowed Tree-sitter cursor.
  The [item graph](item_graph.blood) tracks declaration ordinals and scope.
  C and C++ share the [iterative call walk](shader_calls.blood) with shaders.

- [Rooms](flow_rooms.blood) show what each body of an opened file runs. The
  [syntax rows](flow_syntax.blood) of the walk get a parent each, and the
  parser's tree is gone before anything reads them. Each grammar states what its
  nodes do in evaluation order: [Rust](flow_rust.blood),
  [Python](flow_python.blood) and [Go](flow_go.blood). A node without a rule is
  drawn as an explicit unknown. All of them draw through one
  [graph](flow_graph.blood) of blocks, steps and exits. People keep notes under
  the addresses of steps and bodies, so these are digests of the text and its
  binding, never of a position. A body is drawn whole or not at all. The nesting
  of a visit is counted, because a tree can be deeper than any stack.
- [`roomProgram`](flow_entries.blood) joins those rooms with the [declarations
  and call edges](native_places.blood) of the index. An edge resolves a bare call only when the caller leaves
  the name alone and the file binds it once.
- [Script programs](script_program.blood) draw the rooms of JavaScript and
  TypeScript files that are read together. They need no index. The addresses
  under which people keep notes were first made from the tree of the TypeScript
  compiler, so the parser's rows are [lowered](script_lowering.blood) to a
  [tree of the same shape](script_tree.blood), with
  [its operators grouped again](script_operators.blood).
  [A text of the same length](script_fitting.blood) hides syntax that the
  grammar lacks. [Scopes](script_scopes.blood) bind the names of one file and
  [modules](script_modules.blood) follow them through relative imports. A call
  through a member is only ever a candidate, and only when the
  [value](script_values.blood) in front of it is written in the project.
  A file with a gap in its syntax keeps the rooms of the rest, and no call into
  it is sure. [Shapes](script_shape.blood) give each file its house on the
  street.
- [Inheritance](inheritance.blood) selects owners, base links and same-name
  candidates from sealed endpoint pairs. Structural flags share the class
  byte with the public traversal mask but never authorize a public edge.
  Blood walks base types and implemented interfaces using the compressed
  rows and breadth-first traversal. The accounting query keeps the resulting
  candidate set and the followed symbol-to-name map in Blood. Both are
  released with the query.
- [Relation selection](projection.blood) admits verified edges by view, direction,
  and endpoint. Blood stores a four-byte canonical ID per selected relation and
  builds row keys directly from the sealed relations. During relation
  selection, an admitted containment edge suppresses file membership for the
  requested declaration. Otherwise Blood returns its file for display after
  traversal. Membership
  consumes no walk budget.
- [Dependency projection](dependencies.blood) joins resolved bindings to
  their declarations, gives each imported statement one module edge, and orders
  direct uses before transitive module imports. A local use, type import, or
  re-export cannot alone propagate impact to a whole module. Import targets come
  from the resolvers of the build. An edge keeps the ordinal of its import, and
  its name is read from the record when the edge is shown.
  The 32-state import model varies the target, name length, re-export, type and
  module flags for a repeated statement. It checks edge keys, source ordinals and
  ordering. It assumes correct input from language resolution. Eight cases check
  propagation through one intermediate file. A separate 1,024-state model checks
  two paths into a shared dependent and a cycle back to the first importer.
- [Graph construction and traversal](graph.blood) allocate compressed rows
  in Blood for the duration of a query. The key scratch buffer is released
  before traversal. Grouped walks share the rows and each gets a fresh
  breadth-first queue. [Walk reporting](walk.blood) sorts each row using
  [source order](traversal_order.blood), selects endpoints from the relations
  and import links, and returns what it visited and the evidence it collected.
  [Graph state](traversal.blood) holds projected relations and imports. Evidence
  is ordered by rank, path ordinal and span, and names and kinds break ties
  bytewise.
  [Selection](selector_execution.blood) admits edges, direct callers and routes
  from that report.
- [Accounting names](account_names.blood) groups reached declarations by
  canonical spelling before source reads. A name counts as callable only
  when every declaration in its group is callable. Blood sorts home slots
  by file and sets and clears the corresponding flags around each visit.
  It orders and packs the spellings, and finds the group of an override by
  binary search. Spellings and kinds come from the records of the symbols.
  A 64-state model checks all presence and callable combinations for three
  symbols with two spellings across two files. It checks a visit to
  unindexed text as well as both files.
- [Reach and accounting](accounting.blood) distinguish the public walk from
  the names whose uses still need explaining. Both count the full traversal
  against the budget. [Accounting execution](account_execution.blood)
  refuses truncated walks before reading files and omits names at the last
  hop. Neither needs a list of followed edges. Blood builds a
  [per-query evidence index](account_evidence.blood) from the sealed
  relations, their anchors and the targets of the imports. It partitions them
  by file and joins relations by end offset. Sealed import
  order determines the first enclosing binding, including unresolved ones.
  It compares the local name of an import with the spelling in use.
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
  read the checkout, or from [disk](checkout_text.blood). Readers borrow the
  text of a supplied file from the inputs of the job. At most 64 readings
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
  Node's worker pool and holds the queue permit through promise settlement.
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
  Lookup scans outstanding tickets for one word index. Only the JavaScript
  thread touches the directory. The C host supplies the clock and withdraws the
  registration before it frees the worker cell.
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
of all cheaper files and earlier ties. Answer tests check the charge for every
row and text, a budget at and one byte under the exact cost, endpoint closure
and every interruption. Addon tests exercise the full transfer limit with
15,000 declarations and check omission reports.

The roster test covers every sequence of three files of zero to three bytes
against a two-byte budget. It checks which files are listed, the remaining
budget and the bytes charged. Node exercises a retained file with new input one
file over the budget and at exactly eight MiB.

The projection test checks both directions and near restrictions across three
views. Its fixed rows include an annotation and an observed call, and it checks
when containment suppresses the file membership result.

The binding model checks all 64 subsets of six reference sites against the
relations that explain them, including two targets per site, other sources and
one-field differences.

Anchor tests cover out-of-bounds offsets, blank text and final lines.

The query model checks all 32 combinations of source and target outcomes
(missing, unique, ambiguous or withheld) and route budget sufficiency.
It runs the production selection over a small sealed view. Node tests cover
actual name resolution, absent files and bounded route rendering.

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
Every one of these finite models is explored in full: by a loop where its
states are plain numbers, and otherwise by the verifier.
The tests also enumerate three-file invalidation decisions and exercise
sample restoration and floating-point boundaries.

A separate path model checks 1,728 combinations of graph, target, depth
and budget, including refusal before the target and a zero-hop answer.
The ordinal model replays 768 subsets and generation sizes and checks both
sides of two word boundaries. Reference and impact models each check 768
streams for order and limits.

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
model plans two files over 162 parents that kept, edited, added or dropped them
and checks which of them are shared. Further models check stable rows
for 256 interleaved adjacency streams, declaration order for 512 input
combinations, 1,296 packed word streams and 121 collision histories for
the spelling index. These small inputs exercise insertion and reuse.
They do not cover arbitrary table growth.

### Source proofs

The Blood addon workflow checks the production package with
[Bloath 0.9.0](https://github.com/komplexkonjugat/bloath/tree/v0.9.0).
To reproduce on Linux x86-64, run both commands.

```sh
bazel build //engine/blood:proofs
bazel test //engine/blood:model_subjects_test --test_output=errors
```

Bloath uses a Blood 0.0.29 frontend. The proof action links the same
production sources as the release archive in a private workspace. Each
selected function must return `PROVED`. See `bazel-bin/engine/blood/*.json`
for the verdict, subject and mode.

| Contract | What must hold for every admitted input |
| --- | --- |
| [Job outcomes](job_outcome.blood) | Admission before allocation, the 30-second deadline, publication, and which result can settle a job |
| [Graph queries](graph_policy.blood) and [relations](evidence.blood) | Query size and depth, relation authority and role bounds, and whether shadowing disqualifies a call |
| [Memory](memory_policy.blood) | When measured pressure blocks growth above the bookkeeping floor |
| [Extraction](repair_decision.blood) and [source positions](source_shape.blood) | Eligible arguments, retry acceptance, complete extraction, and protection of non-ASCII bytes and line endings |

The separate `--safety` checks cover indexing in grammar, token and
occurrence scans, parser chunk lengths, variadic argument counts, word
capacity, and shifts in span and result encoding. They establish local
bounds and arithmetic safety. They make no claim about the returned
meaning, termination or compiled machine code.

For a new return-value guarantee, put `ensures` on the production
function, add a [proof attachment](https://github.com/komplexkonjugat/bloath/blob/v0.9.0/docs/PROOFS.md)
and register the function under `_CONTRACTS` in [BUILD.bazel](BUILD.bazel).
Use `_SAFETY` for a bounds or arithmetic check. Test a deliberately broken
copy against the same proof. The [compiler inventory](models/subjects_test.cjs)
checks for production callers and accounts for each production function
with a postcondition. It lists the remaining unproved functions separately.

The [support matrix](https://github.com/komplexkonjugat/bloath/blob/v0.9.0/docs/SUPPORT.md)
limits scalar contracts to 64 total input bits. Keep larger state, effects
and unsupported types in the native models. The proof starts at the function
boundary. The [TypeScript tests](extraction/tests/typescript.cjs), for
example, check the actual trees that supply the inputs to the retry rules,
including a misparse with no syntax error.

### Formal models

[`models`](models) holds larger models, which take longer than the tests beside
the code. No archive depends on them. `bazel test //engine/...` runs them, and
this command runs nothing else:

```sh
bazel build //engine/blood:verified_models
```

Each model calls the production functions, visits every state of a finite space
and compares with an oracle that states the rule in another way. Each one also
has to fail for a wrong variant of itself. Its file says what the space is.

- **Jobs:** cancellation, close and publication race with both generation slots
  occupied. Every job settles once, every wait ends, and the ledger returns to
  what the published generation holds.
- **Word index:** histories of partial, cancelled and complete refreshes over
  two checkouts, the pool with its pins, readers, tickets and text decoding. A
  file counts as checked only if the refresh read or confirmed it, and every
  refresh gives its slots back.
- **Updates:** a generation that is built from its parent equals a clean build
  after every two edits, for TypeScript, Rust, Go, Python, Java and Ruby.
- **Resolution:** exports, imports, method sets, visibility and walks over all
  small projects of a given shape.
- **Rooms:** every body of up to two levels of nesting in Python, Rust, Go and
  scripts is drawn, and all its runs of up to six steps are compared with an
  interpreter of the same program. Further models cover what a call may claim
  and the budget that bodies share. For scripts they also cover every grouping
  of three operators, each way to shadow or rebind a called name, and a name
  that three modules pass on to each other.
- **Answers:** pages, maps and selections, their order, their places and the cut to
  a frame, and every history of outlines, indexes and samples.
- **Users:** every way to export, pass on and import a declaration in small
  checkouts that the model answers for like a host. A search may name a file too
  many, and never one too few, and it asks for nothing twice.
- **Text:** byte positions, repairs, queries, budgets and the transfer of an
  answer to JavaScript.

A test whose name starts with `KNOWN BUG` records a wrong answer that the engine
still gives. A change that corrects the answer turns it into an ordinary test.

Threads, C code and the parsers are outside these models. Where a model needs
them, it steps through their protocol or supplies their results.

The models do not prove C pointer lifetimes,
unbounded graphs, parser correctness or scheduling fairness. The addon
conformance tests exercise these interfaces with actual Node workers.
