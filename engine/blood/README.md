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
initializes the aligned provider payload with the project scope and worker
runtime. Only the owning JavaScript thread admits work, samples, signals,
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
each generation and supplies the destructors for those records and the
worker runtime.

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
table, and sequences resolution, sealing and validation. Blood tracks the
initialized prefix and requests charges for retained and temporary bytes.
Rust builds typed extraction records, binds returned occurrence ordinals,
computes canonical hashes and seals manifests and projections.
The bounded model
checks refusal and cleanup with simulated providers. It cannot prove actual
allocation sizes, provider behavior or Rust destructor safety.

[Sealed records](records.blood) allocates tables for
canonical edges, abstentions, imports, unresolved calls, lineage rows and
the aggregate chunk and symbol handles. The latter two tables are reserved
before filling, populated from borrowed per-file records and sorted in place.
Blood checks the byte count before allocation,
publishes only a complete table and destroys the initialized prefix on a
short write. The Rust extraction provider constructs typed values directly
in the table and drops their nested fields. Blood orders the aggregate
chunk and symbol handles through typed comparisons. Generation clones
share immutable handles. The final handle returns the table to Blood for
destruction and release. Extraction fills the file table in bounded windows.
A producer error stops the fill and returns its cause after prefix cleanup.
Validation checks strict occurrence order directly on the published table.
The resolution and lineage providers still construct temporary vectors.
The construction charge covers both arrays during transfer and counts
nested values once. The Rust allocator test cannot see C allocations, so
its live-byte bound alone cannot establish that Blood releases a table.

The bounded tests cover every initialized prefix for zero through four rows,
oversize rejection and allocation refusal. They assume the provider reports
the initialized count truthfully. They do not verify the record layout,
Rust destructors or nested string allocations.

[Extraction budgets](extraction_budget.blood) admit up to four MiB of
facts per file. Only oversized files need a selection table. Blood computes
[admission costs and source order](extraction_admission.blood) from borrowed
declarations and calls. Blood reserves a
containment edge for each admitted declaration, then fits other edges,
imports and calls in order. Missing endpoints cost nothing. The host reserves
the selection workspace before allocating it, and Blood checks for
cancellation while scanning and sorting. Rust applies the selections to the
typed records and marks incomplete evidence partial.

[Extraction sealing](extraction_seal.blood) orders graph rows by their
canonical bytes and omits operational timestamps and reference extensions
from the digest. Rust lends serialized records and hashes the selected byte
ranges. The same ordered import rows feed both the extraction digest and
the independent parser evidence digest.

[Parsed ranges](parsed_prefix.blood) stop at the first gap or earlier
excluded byte. Blood computes the line starts for this prefix and
[orders declarations](symbol_plan.blood) by span, qualified name and kind.
The planner excludes structural nodes, clamps parser coordinates, associates
sorted derive names with every matching node and counts occurrences for each
qualified name and kind. Equal spans share the earliest enclosing row. Rust
validates the returned ordinals and binds canonical identities.

[Generation symbol ordering](symbol_order.blood) sorts by occurrence and
rejects repeated occurrences before checking for duplicate identities.
Applying the occurrence permutation resets each ordinal to its own
position. Blood reuses the same buffer for the identity check. Rust
compares the typed keys and swaps the existing record handles.

[Same-file resolution](file_resolution.blood) indexes declarations and
import scopes once per file. [Graph construction](file_graph.blood) uses
that index for syntax endpoints, callable arities, Go method sets and
TypeScript type evidence. A missing or ambiguous endpoint takes precedence
over an unsupported relation. The last extracted arity applies before
candidate selection. Rust impl aliases yield to inherent methods.
Eligible Rust cfg variants bind together only when they share a qualified
name and symbol kind.

[Reference filtering](reference_sites.blood) suppresses a cross-file
candidate only when a resolved reference has the same caller occurrence,
relation kind, and exact byte span. A fallback declaration span cannot
prove a call. Blood keeps a TypeScript receiver row only if an unresolved
call remains at that caller and span. Blood applies the same [relation masks](relation_mask.blood) to
local, imported and cross-file targets. Syntax-exact edges bypass the masks.
The host validates ordinals and binds the canonical identities.

[Cross-file selection](cross_selection.blood) follows explicit Rust imports,
enclosing globs and qualified paths. It handles cfg variants and shares
[method identity rules](rust_methods.blood) with same-file resolution.
[Module resolution](module_resolution.blood) uses project paths and package
evidence for Python, Java, Go and Ruby.

[TypeScript module resolution](ts_modules.blood) builds one source and
package index per batch of distinct importer and specifier pairs. Blood
checks relative paths, inherited compiler aliases, workspace packages
and base URLs. Declared TypeScript and Babel output directories map back
to source in longest-prefix order. The host decodes JSON, supplies the
sealed file ordinals and preserves the distinction between an external
dependency and a missing project target.

[TypeScript binding](ts_bindings.blood) assigns dense scopes to the
TypeScript sources while preserving their original file ordinals. The
[export walk](ts_exports.blood) visits each module and name once per
lookup. Named exports shadow declarations and wildcard exports. Multiple
paths to one occurrence bind, while distinct occurrences remain ambiguous.
[Receiver resolution](ts_receivers.blood) uses exact caller spans and
looks up an awaited return type in the factory's defining module. Import
queries keep the direct file and the defining symbol separate.

[Go interface satisfaction](go_seal.blood) runs over the generation's
bound method sets. Blood qualifies type tokens by package, expands interface
embeddings and walks promoted selectors by depth. Multiple paths to a shared
interface at the same depth tie. The [implementor index](go_satisfaction.blood)
checks every required signature before emitting an edge. A generic or empty
interface, or one that embeds a type outside the project, gains no edge.
The host charges the output and binds each row to its canonical occurrence
and span.

[Lineage](lineage.blood) resolves a generation in canonical occurrence order.
Rust lends symbol text to Blood, which ranks each field across both generations and
[groups symbols](lineage_index.blood) by file identity, qualified name,
and symbol kind. It excludes shared files when it selects ancestors for
fresh symbols and consumes each selected ancestor once. Among content
matches of the same kind, a unique qualified name match takes precedence
over a same-file rename.

Blood [assigns confidence](lineage_delivery.blood) to moves and renames.
A single remaining content match gives `Exact` confidence. A selection
with alternatives gives `Structural` confidence. Blood reuses one buffer
to return alternatives in prior occurrence order. An abstention consumes
no ancestor and uses the first candidate as its representative.
Rust validates each decision, maps ordinals to occurrence IDs, and computes
the canonical evidence digest. For abstentions, Rust omits the ancestor
from the digest.

[Parse eviction](parse_eviction.blood) tracks document keys, active openings,
recency and byte charges. Blood evicts the oldest entries until both the
document and byte limits hold. Rust pins the Tree-sitter documents and
releases evicted pins under the pool lock. A late completion cannot replace a
newer tree for the same path.

[Index tasks](index_tasks.blood) start a joined root thread with the
extractor's stack allowance. Blood's shared task pool claims file ordinals
and joins all lanes before returning borrowed rows. Each active unit holds
a [CPU permit](cpu_permits.blood) from its owner's semaphore. Nested work
yields its unit while joining. A settled generation keeps its admission
budget and no dedicated indexing thread. File results are consumed in input
order, including contained parser failures.

[Resident memory](resident_memory.blood) sets the pressure thresholds and
admits or refuses changes to the reservation ledger. [Footprint](footprint.blood)
totals retained allocations using element layouts from the host.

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
and Rust reports the refusal.

[Chunk planning](chunk_plan.blood) borrows the parsed UTF-8 prefix and its
line starts. Blood splits oversized bodies at stable member boundaries,
places overlapping windows on character boundaries and emits the signature,
preamble and gap pieces. It [folds contiguous whitespace windows](chunk_fold.blood)
into an abutting piece when the result fits the byte cap, preferring the
preceding piece. [Binding](chunk_binding.blood) links children to the first
body or member piece and publishes each symbol's folded span. Rust computes
each canonical ID once, and Blood orders the rows by span, grain and ID.
Folding, binding and ordering check for cancellation in bounded intervals, and
a stopped pass publishes nothing.
The split path used for identity survives any widening of the display span.

[Technical token scanning](technical_tokens.blood) finds whole terms such as
paths, flags and error codes, and splits every token into subtokens. Blood
reports each lowercase subtoken once, at its first appearance. Rust checks
the spans, lowercases the subtokens and mints typed terms. Term validation
asks the same classifier, so it accepts only shapes the scan can produce.
The same file blanks JSON comments without changing any byte offset.

[Diagnostic scanning](error_terms.blood) recognizes compiler errors,
runtime errors and panics in that priority order within each line. Blood
trims Unicode whitespace and reports byte ranges. Rust validates each
range against the borrowed chunk, adds its base offset and records the
typed term.

[Manifest planning](incremental_plan.blood) rejects repeated file occurrences,
orders chunk ordinals in parallel runs and decides whether a successor can
share its parent's reused partition. Rust compares typed keys and swaps
reference-counted handles on Blood's instructions. Generation construction
reserves temporary space for file references, duplicate detection, run
ordering and merging, then releases each charge when the phase ends.
Comparisons and swaps check for cancellation and deadlines in bounded
intervals. An interrupted table is discarded before publication.

[Chunk increments](increment.blood) merge sorted unique manifests in one
pass. Blood owns the cursors, partition decisions and reuse count. A shared
parent permits skipping the individual reuse writes. Rust compares opaque
typed keys and digests, materializes domain rows and seals the canonical
digest. A refused write discards the partial output. The bounded model checks
all five membership and digest cases across three ordered keys in both
sharing modes against direct enumeration, including the emitted ordinals.
It assumes truthful comparisons and does not prove digest serialization,
callback safety or correctness for unbounded manifests.

[Generation planning](generation_planning.blood) compares revision pins
for the languages present in the snapshot and records rebuild causes.
A changed projection can reuse eligible files while requiring a complete
projection. The Node addon consumes the same prepared plan as the index.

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
Blood tests ASCII word boundaries for them. Rust answers for other characters
from `regex-syntax`, because Blood's library has no `\w` property. Blood then
merges vocabularies in reader order, remaps each reader's rows in parallel
and publishes to the word pool and the checkout in read order within each
reader. If a spelling cannot fit,
the view lists the whole file as omitted. Rust supplies checkout bytes, file
stamps, the clock and the references held by Node.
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
statement around a binding. Rust looks up the registered language, hashes
the record and runs the parser. Node lends JavaScript properties and owns
converted strings. The bounded models assume stable path storage and
synchronous providers.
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
The provider resolves occurrence IDs and lends source bytes and chunk spans.
Blood merges spans, rejects cross-file anchors, computes sites with one file's
line offsets at a time, and builds the declaration directory from the layout.
The layout is charged to the generation and released through Blood on retirement
or failed preparation.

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
test attribution bitmaps. A limited generation reports potential tests and
lends no confirmed roots to route selection.

[Root selection](coverage_roots.blood) combines callable flags with test paths
and annotation edges. An annotation outside the chunk table can mark a
callable but cannot itself become a traversal root.
[Attribution planning](attribution_plan.blood) reads borrowed identities from the
sealed generation, places every occurrence that owns a chunk and resolves
symbols and edges to those ordinals.
[Coverage traversal](coverage_walk.blood) builds its graph from the resolved
ordinal pairs and emits unique reachability for each root, including the root,
in sorted order. Blood publishes the occurrence table, coverage offsets,
covered ordinals and root bitmap together after the final cancellation check.
The selector borrows the same bitmap. Blood refuses output beyond the
cumulative 128 Ki occurrence limit supplied by Rust. For a limited generation,
[limited roots](limited_roots.blood) uses fallback annotations and test paths
only to mark potential roots. The three-node model covers all 64 directed
graphs and checks reachability and ordering. It excludes storage, pointer
lifetimes and unbounded cases. The [attribution join](attribution_join.blood)
indexes the canonical evidence and decides what each record still proves.

- [Index planning](index.blood) uses canonical scope and file comparisons to
  decide which files need extraction. The Rust index provider captures and
  seals snapshots, resolves references and stores parsed documents.
- [Fact transfer](facts.blood) charges fixed row costs, derives relation counts
  from the retained graph and admits complete files in increasing byte order.
  Canonical file order breaks ties. The [read loop](fact_transfer.blood)
  checks cancellation between pages and selects symbols, relations and
  unresolved references from packed evidence in pages of 256 rows. Both
  endpoints of a relation must survive admission. Rust measures provider
  strings, resolves imports and renders selected records.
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
- [Parsing](parser.blood) calls the grammar and Tree-sitter C APIs directly.
  Blood creates and destroys each parser, installs the grammar and included
  range, resumes admitted quanta and discards rejected trees. Rust supplies
  source bytes, fuel and clock observations, cancellation and the borrowed
  prior tree. Only an accepted tree transfers to the extraction provider.
  The [parse plan](parse_policy.blood) sets the fuel, skips complete leading
  blank lines in Elixir and refuses Objective-C past its block limit.
  Settlement decides whether the finished tree may accept later edits and
  which cuts leave coverage partial.
- [Scanner limits](grammar_fit.blood) check Markdown, Kotlin, Python, Ruby
  and Perl before parsing. Rust copies the input only when Blood requests
  a rewrite. The second pass preserves byte offsets and line endings.
  The [Objective-C guard](grammar_objc.blood) rejects excessive block depth
  before the scanner runs.
- [Components](grammar_component.blood) use the same rewrite to blank all of
  an Astro or Svelte file except its script, so TypeScript positions are those
  of the component. A failed rewrite is the file's parse error.
- [Incremental edits](minimal_edit.blood) stop at UTF-8 boundaries and
  report byte columns. Blood checks the document limit and
  [prepared source](source_shape.blood), then [chooses](parse_policy.blood)
  between the unchanged tree, a fresh parse and one minimal edit. When the prepared
  edit encloses the source edit, the parser and extraction use that wider
  range while the public report retains the exact source edit. A displaced
  script mask requires a fresh parse. After reparsing, Blood
  expands the edit and structural changes into [extraction ranges](extraction_ranges.blood),
  including attached comments, annotations and same-line siblings. Rust
  publishes the updated document only after range planning succeeds.
- [Incremental extraction](extraction_delta.blood) chooses a full, retained
  or changed-region extraction for each parse report and names the reason
  for every reset. A partial parse, a missing prior extraction, a changed
  row count or a recorded error requires full extraction. For a changed
  region, Blood maps the new spans back
  to the prior source and selects replaced nodes by edit overlap, matching
  identity or inclusion in a re-extracted region. Blood follows parent
  links to include descendants. Rust interns the prior IDs once and uses
  the same selection for graph rows, imports, arities, Go method sets and
  TypeScript receiver evidence. A missing file row requires full extraction.
- For [C](recovery_c.blood), [C++](recovery_cpp.blood),
  [Fortran](recovery_fortran.blood) and [TypeScript](recovery_typescript.blood),
  Blood walks the damaged tree and proposes a repair. Blood checks for
  ASCII substitutions that preserve line endings before Rust retries once.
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
  child beyond the extractor limit. Only then does Rust copy the source for
  repair. Blood masks the affected subtrees in place, preserving byte offsets
  and line endings. If a repaired tree is still too deep, the next passes
  mask the enclosing top-level items and finally the root. Rust reparses
  with the remaining fuel and reports partial coverage.
- [Syntax traversal](syntax_walk.blood) walks the recovered Tree-sitter tree
  in preorder. Blood filters punctuation, checks the row limit before
  polling for cancellation and interns kind and field names by spelling in
  first-seen order. It sends each new spelling once and keeps the
  five-column rows until every subtree is closed.
- [Syntax queries](syntax_query.blood) decide whether a file can be read,
  choose its grammar key, limit the read to 400,000 rows and five seconds
  and name the resulting state. Rust looks up the grammar, parses under the
  document's [plan](parse_policy.blood) with its one repair, reports the clock
  and job, and copies the completed table. The nesting cut does not apply
  because the walk is not recursive. A cancelled job or a failed check of the
  job outranks a finished walk, and neither replaces a parse failure. Only a
  completed walk returns rows.
- [Complexity analysis](complexity.blood) visits each body with a borrowed
  Tree-sitter cursor. Language profiles select counters and nesting rules.
  When the traversal budget runs out, the counters are lower bounds.
- [Item extraction](item_extraction.blood) walks the document with a
  borrowed Tree-sitter cursor. Blood selects changed regions, accounts for
  visited spans and starts each language visitor with a second cursor at
  the declaration. Script and package scopes can cross sibling boundaries,
  so Bash, Batch and Perl restart from the document root after an edit.
  The [item graph](item_graph.blood) owns declaration ordinals, scope
  transitions, qualified names, documentation and relation endpoints.
  Blood emits the file root at ordinal zero and computes the declaration
  metrics. Rust binds canonical graph IDs as it collects the artifact.
  Haskell uses Rust’s Unicode
  uppercase predicate for non-ASCII initials.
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
  binary search. Rust copies the reached names and kinds, lends sealed
  strings by address and passes the packed spellings to the extractor.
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
  Blood lends storage for up to 64 readings, joins the readers and visits
  the initialized cells in file order before reusing the allocation. Blood
  compares the local name of an import with the spelling in use. Rust
  resolves import targets and supplies file slots and syntax observations.
  It initializes the cells and drops their nested values on release.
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
  before calling the renderer once. Rust supplies decoded source text, typed
  syntax facts and the public display strings.
  A 128-state model checks evidence combinations at one use. A separate
  interruption test checks that cancellation suppresses the entire prefix.
  The model assumes valid parser spans and excludes simultaneous readers.
  A bounded model
  compares the selection with independent ordinal ranks for up to three
  positions and two output slots. Node exercises the production cap and CRLF.
- [Word boundaries](source_matches.blood) are shared by source accounting
  and whole-module search. The [token scanner](token_scan.blood) recognizes
  declarations, member bindings, test titles and star exports. It keeps
  dollar signs and non-ASCII bytes in code identifiers. The independent
  [text pass](text_words.blood) splits Unicode punctuation and emits escape
  suffixes. Both passes intern names directly in the reader's vocabulary.
  Rust retains filesystem decoding and grammar-specific
  extraction.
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
- [Source readers](readers.blood) schedule checkout reads and name accounting.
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
  Rust supplies source bytes and result storage. For non-ASCII label
  boundaries the host supplies the Unicode word property from regex-syntax.
  Blood’s alphanumeric predicate omits combining marks used in identifiers.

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

The anchor model explores 40 sequences of up to three chunks, including
repetition, and checks merged spans, sites and isolation of unassigned slots.
Source tests also cover invalid offsets, final lines and cross-file rejection.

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
