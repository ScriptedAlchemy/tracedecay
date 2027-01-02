# Project code queries and CodeGraph

The [TraceDecay reader](engine.ts) supports the comparison queries from the
T3 fork's CodeGraph worker. A resolved import establishes a dependency. Only a call
establishes a caller or a step on a route to a test.

## Who owns a read

T3 and standalone use the same [Effect reader](src/core/codeEngines.ts).
Each reader admits one read at a time. The [host limits](src/core/readLimits.ts)
decide whether a second read waits within its deadline (standalone sessions)
or is refused immediately (the T3 worker). Cancelling a waiter leaves the
active read alone. Cancelling active work holds the permit until Git exits
or the native job settles. Otherwise a retry could race a previous index build.
The [Git service](src/core/git.ts) retries a failed spawn once on `EAGAIN`.

The reader chooses the source sample and verifies it before publishing.
The [native engine](../../engine/node/README.md#shared-checkout-reads)
keeps parsed files and joins calls in memory. In the
[64-file selector test](test/code/nativeSelector.test.ts), five more caller
queries interleaved with five outlines required no rebuild. Each caller query
brought back two symbols and one relation from a graph of 498 nodes.
[Memory ranking](../../engine/node/README.md#project-memory)
runs on the Node worker pool so a batch can score while the event loop
continues serving requests.

## What the counts cover

On a fresh reader, `status` builds the graph when the sources fit the context
sample. In a larger checkout it answers `unindexed` at once and reads no file,
because the first question decides which files matter.

When the files that match a query would exceed the graph
budget, the reader checks their declarations before ranking them. A comment
that looks like a definition can no longer displace a parsed exact match.
The reader reuses unchanged name lists across queries, then verifies the
selected graph against the checkout before serving any symbol or relation.
After a focused query, `status` describes that graph and reports the number of
files with cached name hints separately. The two counts overlap. If a focus
file was deleted, `status` refreshes the sample without it and reports
`unindexed` if no source files remain in the sample.

### The word index

The addon keeps an index of the identifiers in every source file of a checkout.
To list other mentions of a name, it also takes in the words of all other text
files. It answers which files hold a name, so no question scans the checkout. The first
question reads each listed file once. Later questions compare the size, times and
inode of each listed file, and read only files that changed. Files written less
than two seconds before a question are read again, because a second change within
one clock tick leaves no trace. Text that an editor holds and has not saved counts
instead of the file.

Windows scans each file that a program opens, so the first read of ten thousand
files can take longer than a question may. There, when 1,024 or more files are new
to the index, it takes the text of unchanged files from Git's local objects. A file
counts as unchanged when its size, times and NTFS change time prove that nothing
touched it since Git wrote its index. Everything else is read from disk: edited,
untracked and unmerged files, files that are assumed unchanged or outside a sparse
checkout, files with a `filter`, `ident` or `working-tree-encoding` attribute, and
blobs that this clone does not have. Git never fetches them. Later questions compare
the files on disk as described above.

One index serves every reader, agent and checkout of a process. Files with the
same words are stored once, so another worktree of a repository adds little. The
index is never written to disk. Nothing runs while nobody asks, and after 15 idle
minutes its memory is given back.

Files over 1 MiB are not read. The index holds at most 32 million entries, about
128 MiB, and 64 MiB of text. Coverage says how many files a limit left out.

The index also notes where a name seems to be declared: after a keyword such as
`class` or `fn`, as a member of a type, or in the title of a test. It follows
brackets, comments and strings but no grammar, so it is wrong now and then. Its
answers only choose files. Every symbol and relation in an answer comes from the
parser.

### Which files a list of symbols reads

In a checkout with more than 64 source files, the symbols of one file are read from
that file alone. A bare name is looked up in the files that hold it. A question about
its uses goes on from the declaration found there. When none of
them seems to declare the name, other files fill the sample up to 64. `coverage` and
a later `status` describe that sample, so they can report a single file.

### Which files a search reads

A search takes the files that seem to declare a matching name, the best name
first, and parses them to learn which names they really declare. Within one rank,
project files come before generated files, and those before vendored ones. Small
files come before large ones. The search ends once it has more matches than the
answer shows and no other file seems to declare a better one. Then come at most
256 of the files that only use the name. If 256 files or fewer hold the exact name
without seeming to declare it, they are read with the first group. Coverage says
when a better match may be in a file that was left out.

A search shows declarations only, so the engine lists them without resolving calls
and imports between files. When one sample holds the whole checkout, it builds the
graph instead, which later questions share.

The kind of a file decides only its place in this order:

- **Generated.** `.gitattributes` marks it `linguist-generated`, its name says so
  (`.gen.`, `.generated.`, `_generated/`), or one of its first ten lines says that
  the file itself is generated, such as `@generated`, `Code generated by … DO NOT
  EDIT` or `Generated by …`. A comment about generated IDs does not count.
- **Vendored.** It is marked `linguist-vendored`, or it is under `.repos`,
  `third_party` or `node_modules`. `vendor` and `vendored` count only at the root
  of the checkout or beside a `go.mod`, `Cargo.toml`, `composer.json` or
  `Gemfile`, because `src/vendor/` can be the project's own code. A question that
  names a vendored file reads that package as project code.

Coverage says how many files were left out, how many of those were generated or
vendored, and that a match may be among them.

A deadline does not throw this work away. The parsed names stay for 15 minutes,
including when the standalone server closes the reader or another question
about the same checkout does not use them.

### Which files an outgoing query reads

In a large checkout, `callees` with a JavaScript or TypeScript file and
`dependencies` in the imports direction start at that file. The native module
resolver looks up its imports against listed paths, workspace packages and
compiler aliases. Each step follows the scripts found by the previous step.
After the requested depth, up to four more steps can follow re-exports.
The graph then parses the sample and resolves the actual edges.

The reader opens at most 512 candidates. Manifest discovery uses up to 256
files and 1 MiB. The graph admits up to 400 files and 2,560 KiB, including
the manifests of the selected scripts. Coverage stays partial and reports
when files or manifests did not fit. A result limit applies separately.

### Which files a question about uses reads

`callers`, `references`, `impact`, `tests`, `affected` and `path` follow uses of
a declaration. In a checkout too large for one sample the reader does not guess
which nearby files matter. It asks the word index and the engine, and goes on step by step:

1. Read the file of the declaration.
2. Ask the engine which declarations the walk has reached so far.
3. Look up the files that hold their names. Follow JavaScript and Rust re-exports
   and Python import aliases through successive names, including JavaScript default
   exports, until no new name or forwarding module is found. A JavaScript file
   also has to hold the name of a module that leads
   there, or it is not even read. Keep a file only if one of its imports, a barrel, a package name, its
   crate or its module can lead to the declaration. The engine decides this. `src/core/nameUses.ts`
   gives it the paths, words and files that it asks for. It still has to
   resolve every use before it becomes an edge.
4. Add the files that such a path runs through: barrels, enclosing Rust modules,
   `package.json`, `tsconfig.json`, `Cargo.toml` and `go.mod`. Index the result,
   and repeat from step 2 until the depth is reached or no name is new.

A checkout that fits in one sample is read whole. The manifests from step 4
come after its sources, within 256 files and 1 MiB in all. A name search and a
map leave them out, because their keys would show up as declarations.

One walk reads at most 400 files and 2,560 KiB. Once it is full it takes no
further step. It also stops growing 11 seconds after the question, because T3 waits 18 seconds for a reply. The word index stops reading
files after 14 seconds and keeps what it read. A walk that has no use to show yet may still take its first step until
then, because it could only fail otherwise. If no step was taken by then, the answer is a retryable timeout.
`tla/walkDeadline.tla.ts` checks these limits. The answer never says that a declaration has no users because time ran out. Files close to the
declaration come first. The next question about the same declaration goes on from the same
walk, whatever its operation. If time ran short, it reads more of the files that were left out. If
the kind or visibility of a followed declaration changed, it looks for the users of that one again. Vendored folders are searched only for a
declaration inside one of them.

### Where the file names come from

An answer needs the names of the tracked files and of those that are neither
tracked nor ignored. Git reads the tracked ones from its index, which is quick.
To find the others it looks into every folder. On a checkout of 40,000 files that
takes two seconds, and over ten on a busy disk. `listNames` in
`src/core/checkoutListing.ts` avoids this where it can.

#### While a listing is kept

A reader keeps the last listing of two checkouts for up to 15 minutes. It is used
again while the index, the Git settings, every ignore file and the change time of
every folder are the same. When up to 256 folders changed, only those are read, and
Git is asked about each name that the listing does not have. So a new, deleted or
replaced file needs no whole listing. A new folder, a staged file, a commit, another
branch or a changed ignore rule does.

No listing is kept when a stale one could go unnoticed: on Windows, on network and
other file systems that may not stamp folders, across mounts, with
`core.excludesFile` or an include in the repository's settings, and beside another
repository that is not ignored. A listing is also discarded from the cache if
an outside rule file such as `.git/info/exclude` changes or disappears while Git
is listing names.

#### A whole listing

The standalone server and CLI have Git list the checkout.

In T3, Git never looks through the checkout. The worker reads the entries of every
tracked folder, and Git judges by path only what its index lacks. This gives the
same names as a listing by Git, also right after a change, in about a quarter of the
time.

If a slow disk does not let that finish within 5 seconds, the worker takes the names
in T3's file index. A snapshot can predate a change that T3 already observed.
The worker reads the journal from the snapshot revision before using the names,
including on the first query. If T3 lost that revision, the worker starts again
within the same time and page limits. Git confirms each name and looks up a file that the
question names. A note says that new files can be missing, because T3 learns of some
changes late and of others never. Those are edits of `.git/info/exclude`, force-added
files and `git rm --cached`. T3 picks the checkout, so a worker cannot ask for
another one, and a submodule has no index of its own. If T3's index is not ready
either, the answer is a timeout that can be retried.

The Bramblewick survey uses scoped T3 Git evidence for branch and change metadata.
Git still supplies its checkout listing. The plugin declares `query-v3` for T3's
file index and authorized checkout byte reads. These share the worker's request
channel with scoped Git evidence. The host
schedules byte reads in batches of up to 32 paths and 1 MiB, with a shared limit of
64 MiB per invocation. It returns exact bytes, a SHA-256 digest and a version that
the worker can validate without receiving the bytes again. The worker uses the
same reader for capture, verification, word discovery and working-file evidence.
A refused or changed file stays unavailable. Older T3 hosts refuse the release.
Standalone readers keep the local source reader.

The word index leaves 64 reads and 8 MiB of that limit for the files of the answer.
When it needs more, or runs out of time, the question ends in a retryable timeout and
the next one goes on from there. The reader notes the size, times and inode of each file
just before T3 reads it. While they are the same, T3 is not asked about the file again,
so a few questions complete an index of any size. T3 proves the checkout around every
batch, which made it as slow to confirm a file as to send it. Each file of an answer is
still read and checked through T3. If an editor buffer replaces a file's words,
the index forgets that file's hosted version so T3 sends the text again after
the buffer closes. `tla/heldWords.tla.ts` checks this rule. On a file
system without lasting times nothing is kept. After three questions without progress there,
the answer is a limit instead of a timeout, because a retry would not help.

T3 ends a worker that replies while T3 still answers one of its reads, and the index is
lost with it. A question that runs out of time therefore waits for that read to end.

#### When T3 can search

A T3 host that sends `checkoutSearch: 1` with a question can search the tracked files as Git
stored them. A question about whole names then sends T3 the names instead of asking for the
text of every file. `canHold` in `src/core/wordIndex.ts` finds the files for a bare name this
way, and `findWords` those that can use a declaration. A search takes up to 32 terms, and about as long for one
as for all of them. Each barrel on the way to a use is one more name to look for, so a chain of them took one search
each. The first search therefore also asks for `export *`. The reader then reads up to 64 files of the declaration's own
package that hold one of these, follows the barrels among them, and asks for all of their names at once.

T3 finishes a search that it has begun, and the reply waits for it. The reader starts none that would end after its 14
seconds if it took as long as the last one.

- T3 names files that can hold a name. The reader still reads each one through
  `checkoutBytes`, and the engine resolves every use in it.
- The word index covers the files that T3 did not search: those it reports as
  possibly changed, untracked files, links, submodules and unsaved text.
- If the reply does not end in `ready`, nothing in it is used. The index then reads
  every file as it does for other hosts. A refused search refuses the question.
- T3 searches line by line. A namespace import that is broken over several lines is
  not recognized as passing on a whole module. The notes also say that binary files, UTF-16
  text and folders that T3 excludes were not searched.

One search of 40,000 files takes seconds, so the reader keeps for 15 minutes what T3 said. It
notes the size, times and inode of every tracked file before the first search. A file where
they differ later is read instead of trusted. A deleted file that is still deleted did not change. After more than 256 such changes, T3 searches
again. `tla/heldSearch.tla.ts` checks this rule.

Free text can be any part of a name, which T3 cannot search for. The first such search reads
every source file once, over as many questions as T3's limits require. A checkout with more
source than T3 sends for one question can never finish in the first, so each search answers from
the files read so far and a note says how many are still to come. Files whose path holds the text
come first, then the project's other files, and vendored ones last. A question about uses still
fails until every file is read, because a missing user would look like no user.

When T3 cancels a query, it sends `{"id":<request id>,"cancel":true}`. The
worker interrupts the matching read and stops its Git subprocess before
replying with a null value. A late cancellation cannot stop the next query.

`test/checkout/checkoutListing.test.ts` compares both kinds of listing with Git after
random changes. `test/checkout/hostedListing.test.ts` covers T3's index, and `test/code/hostedSearch.test.ts` its search
and `test/code/largeCheckout.test.ts` what a question reads.

### What an answer does not show

No answer about uses is `complete`. `coverage.state` is always `partial`, because
static search cannot show that nothing else uses a declaration. Code can be loaded
by a path that is computed, listed by a framework, or run from a script.

A walk that left no file out also looks at the names themselves. The word index
holds the words of every text file that Git lists: code, pages, settings, scripts,
prose and vendored copies. When no use was found, the first note says so and warns
that the declaration can still be used. It gives the reasons that apply: unresolved
places, a decorator or attribute, files that load the whole module, and a public or
exported declaration. The note lists the places that name a followed
declaration and that nothing explains, with file, line and what stands there. An
agent can look at these places itself. A place is explained when it is:

- a relation that the engine resolved at exactly this place, or an import that it
  resolved to a declaration;
- the own name of a declaration;
- a local variable within its scope, in TypeScript and Rust;
- a bare use in a file that declares the name itself at its top level;
- a closing tag, or only the type of a function whose calls are asked for;
- the path in a static import of TypeScript, which names a file.

The notes also name what was not searched: files that Git ignores, submodules,
other repositories inside this one, images and archives, files that a sparse checkout leaves out and
files that cannot be read. `test/code/usesNamed.test.ts` asks one question about each
of 283 small checkouts, and expects each use to be shown or its place to be listed.

An answer can be at most 64 KiB. To keep every relation, the reader first drops
unresolved calls that belong to the returned declarations, then repeated call
sites of one relation, then signatures, and then shortens identifiers. It sets
`resultLimitReached` only when relations were cut.

## Selecting a linked checkout in T3

A branch label alone does not select a checkout. Without an explicit selector, a
thread uses its worktree path when set and otherwise uses the project folder.

| Entry point | List linked checkouts | Read one without indexing |
| --- | --- | --- |
| `t3_project_code_query` | `{"query":{"operation":"worktrees"}}` | `{"worktreeId":"<id>","query":{"operation":"freshness"}}` |
| Plugin `code-repositories` then `code-query` | `{"worktrees":true}` | `{"worktreeId":"<id>","operation":"freshness"}` |

Pass `nextOffset` back as `offset` in the listing request (inside `query` for
the native tool). A partial or truncated list cannot prove a checkout is gone.
Select by the returned opaque ID. Omit the repository selector. A missing or
withdrawn ID fails the read. Older hosts may lack worktree support.

Check `checkoutPath` and `index.headCommit` first. Compare `index.indexedCommit`
and `index.state` for that checkout. A matching commit can still have partial
coverage or changed files. A deadline gives no evidence about missing callers.

## Comparing results after a save

Record the checkout, HEAD, and edited bytes independently. Time the first
query after the save separately from any explicit freshness check.

- **T3 and MCP.** After a graph query and a save, send `{"operation":"freshness"}`
  to T3's `code-query` for the same repository or to `tracedecay_project_code`
  in the same MCP session. Freshness compares HEAD and the sampled files with
  the retained generation. When the last query looked up names,
  freshness repeats that lookup so a new caller can enter the sample.
  `index.changedPaths` includes files that enter or leave the sample, even
  when their bytes did not change. Record the paths and rerun the graph query
  to read the saved code. If the reader has lost its generation, freshness
  reports `index.state: "unindexed"`.
- **Standalone CLI and TypeScript SDK.** Rerun the graph query after saving.
  Each CLI invocation or SDK method call opens its own reader. A separate
  `freshness` call reports `index.state: "unindexed"`. See the
  [standalone commands](STANDALONE.md#code-queries-and-repository-maps) and
  [TypeScript SDK example](../../sdks/typescript/README.md#reading-after-a-save).

Record the new answer's generation and compare its verified source digests
with the saved bytes. A timeout or unavailable result leaves the edit
unverified. When comparing readers, match paths and source spans and record
each reader's coverage.

### Measure the readers side by side

[surfaceOverhead.bench.ts](test/benchmarks/surfaceOverhead.bench.ts) compares the
installed T3 reader, one standalone MCP session, and a fresh standalone CLI
process per request. Each CLI process rebuilds its generation. The test uses
a disposable clone and two linked worktrees. A second host process reads an
offline edit after restart.

Set `T3_ROOT`, `T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE`, and
`TD_QUALIFY_SHA256` for the installed host. Set `TD_STANDALONE_TARBALL` to
the packed npm archive. The test checks both native binaries against their
pins and each other. After preparing the host imports, run this command
from the repository root in the same guest.

```sh
TD_SURFACE_REPORT="$PWD/readers.jsonl" pnpm exec rstest run --root plugin/t3 --include test/benchmarks/surfaceOverhead.bench.ts
```

- `TD_SURFACE_REPOSITORY` selects a local Git repository. The default is the
  TypeScript extraction fixture. Set `TD_SURFACE_TARGET` to a JSON object with
  `path`, `symbol`, `testPath`, and `other`. Choose a function that the test
  file calls directly. Use another source file for `other`. Set
  `expectSampleChange` to true when switching files must change the generation.
- `TD_SURFACE_TRIALS` defaults to five. That gives ten saves, five checkout
  rotations, ten unchanged reads, and five repeats after the first restart read
  per reader.
- `TD_SURFACE_RECEIPTS` defaults to 1,000 unrelated messages. Set it to zero
  for the short history control. The journal records sends without a provider.

Pull requests skip this comparison. Start `td-remote-t3-bazel.yml` by hand with
`benchmarks` checked, and its Linux job runs it twice with three trials: on the
synthetic fixture, and on the pinned T3 checkout as a real repository.
The weekly [long runs](../../.github/workflows/long-run.yml) leave it out, since a
busy machine can fail it: T3 sends a message without context that comes too late.
The second run fails for now, because a first `affected` query of the 43,000 files
in T3 runs out of the plugin's time.
[surfaceOverheadReport.mjs](test/surfaceOverheadReport.mjs) turns
the samples into the job summary and labels each workload. It subtracts the MCP
time from the T3 and CLI times within each trial. It refuses a report with a
missing reader, planned trial or restart. The job keeps the raw samples for 14
days. The saves are synthetic in both workloads, and a shared runner is not an
idle machine.

Each phase appends one JSON line. Readers take turns in rotating order after
each save at unchanged HEAD. Every reader runs the same freshness and symbols
queries. Their order alternates by save. Even saves time one graph request. Odd
saves check freshness first and time two, so the report never pools them.
`sinceSave` includes the byte check and earlier turns. `sinceTurn` adds up the
reader's own requests, without the test's checks or process sampling. Only a
graph that cites the verified bytes and contains the new declaration counts as
correct. Separate source reads follow all turns. Repeated reads check the
retained generation and answer. A missing stale observation is null. Summaries
report the median, range, and nearest-rank p95 of observed values.

Each answer also gets a verdict from the bytes on disk. `right` cites the saved
digest and contains the new declaration. `stale` names the edited file as
changed. `unknown` makes no claim. `wrong` presents old content as current, and
fails the run. `firstAnswers` counts the first verdict after each save.

Each timing carries the machine's one-minute `load`. Compare it with `cpus`
before quoting a latency. Only an idle machine gives a release measurement.

The delivery test holds a simulated provider for 0, 250 and 2,000 ms.
`beforeProviderMs` and `afterReplyMs` are the host's and plugin's share.
`providerMs` is the wait. No provider is contacted.

Use `boundaries` to separate checkout setup, host imports, activation,
npm installation, and cold queries. The driver hosts T3. Its live process
tree excludes MCP. On macOS the counters cover memory, CPU time, processes and
threads. File reads, writes and descriptors are null there. Linux adds reaped
children's I/O to their parent. Use the deltas around individual hosted calls. Totals across phases include
Git, npm, other readers, and the driver. A changed process tree can lose CPU
samples. The shared checkout, queue, and different process lifetimes prevent
a causal comparison of transport costs.

Linux reports CPU in steps of `cpuTickMs`, usually 10 ms. It truncates user and
system time separately in every process. One short read can be wrong by several
steps, so use the mean over many reads and ignore small differences. Memory adds
resident sizes and counts shared pages more than once.

`cancellation` holds one sample per reader. Both reads stop while Git lists the
checkout. `hostedInterruptMs` ends when the caller sees the
interrupt. It does not show when the engine stopped. `standaloneSigintToExitMs`
ends when the process has exited. MCP cancellation is not measured.

### Measure a reader under load

[readerLoad.mjs](test/benchmarks/readerLoad.mjs) runs the portable worker against a large
repository. It reports startup, unchanged reads, bursts of saves, and queries
queued behind indexing. A second worker reads a linked worktree during the
backlog. Point it at a clean, disposable clone, because it edits source files.
It restores them when it finishes.

```sh
TD_LOAD_REPEAT_MS=1000 TD_LOAD_REPOSITORY=/tmp/rust \
TD_LOAD_TARGET='{"path":"compiler/rustc_span/src/source_map.rs","symbol":"span_to_snippet"}' \
node plugin/t3/test/benchmarks/readerLoad.mjs
```

`startup` and `unchanged` divide a first and a repeated question into stages:
Git's search of the whole checkout, source reads, the word index, native
indexing and the native answer. Source read time sums the worker’s file reads.
Concurrent reads overlap, so stage times do not add up to elapsed time.
The run rejects stale and unavailable answers. With `TD_LOAD_REPEAT_MS` set,
it also fails if the median repeated question exceeds that many milliseconds
or if Git walks the unchanged checkout more than once. The target is 1,000 ms
for a checkout of 40,000 files. `TD_LOAD_WORKER` runs
another bundled worker, to compare two versions on one machine.

Set `TRACEDECAY_ENGINE_ADDON` to the built addon. `TD_LOAD_ROUNDS` defaults to
ten. `TD_LOAD_SAMPLE` names a directory that receives the files the reader
indexed. Pass that directory to the
[index benchmark](../../benchmark_data/index-bench/README.md) as
`INDEX_BUILD_BENCH_CORPUS` to time a build and one-file update on the same bytes.

The run fails if an unchanged read indexes, if one save starts more than one
indexing job, or if queued replies cite different generations. Other timings have no limit. Queue latency includes the wait for earlier frames.

### Measure searches

[searchSpeed.mjs](test/benchmarks/searchSpeed.mjs) sends four searches at once to a cold
reader, runs 17 searches alone in a new process each, and repeats a search under a
3.2 second deadline until it answers. It reports time, peak memory and CPU, which
includes Git and the start of Node. It names each exact match that one reader shows
and another leaves out for a weaker one. The last reader is the one to compare with. The checkout is only read.

```sh
node plugin/t3/test/benchmarks/searchSpeed.mjs /path/to/large/checkout \
  new=plugin/t3=bazel-bin/engine/node/tracedecay_engine_node.node \
  master=/path/to/master/plugin/t3=/path/to/master/addon.node
```

### Rotate three installed checkouts

[installedReaderRotation.test.ts](test/host/installedReaderRotation.test.ts) reads
three worktrees through T3 and the installed worker, which retains two. It runs
in the installed Linux suite. Each checkout has 60 TypeScript files. Saves keep
the file size and modification time, and HEAD does not move.

| Read | Files parsed | Direct worker source opens |
| --- | --- | --- |
| First read, or a return after eviction | 60 | 0 |
| Unchanged bytes, same or different query | 0 | 0 |
| One saved file in a retained checkout | 1 | 0 |

T3 supplies the file bytes. The probe checks that the worker never opens or
stats the TypeScript sources directly. It does not count reads by T3.
The test also requires a rebuild after eviction to return the same nodes,
edges and digests as the last incremental answer. The job log has a
`reader timings` line for each kind of read and a worker memory summary.
The timings describe this small fixture on a shared runner.

## Review unused code

Set `CHECKOUT` to the Git worktree root. `dead-code` reviews the whole
checkout, or one file with a checkout-relative `filePath`.

```sh
tracedecay "$CHECKOUT" --project-code '{"operation":"dead-code"}'
tracedecay "$CHECKOUT" --project-code '{"operation":"dead-code","filePath":"src/check.ts"}'
```

Use the same requests with T3's `code-query`, the standalone MCP tool
`tracedecay_project_code`, or the SDK's `client.projectCode`. In T3, use
`code-repositories` to get the optional `repository` ID for a registered
folder. The optional `limit` is 1–200 and defaults to 50. Read the hints in
`nodes`, by path and line, and `isExported` to tell exports from private
functions. An answer holds 64 KiB. When there are more hints than it or the
`limit` allows, `coverage.resultLimitReached` is set and a note counts the others
and names the files with most of them. Ask for one of those with `filePath`.

A hint is a declaration whose name stands once as a whole word in all text of the
checkout: where it is declared. Comments, strings, documentation and untracked files
count. So do submodules that are checked out, other repositories inside of this one,
files that a sparse checkout leaves out and sources with a NUL byte. Another worktree
of the same repository does not. Names must start with an ASCII letter or underscore
and contain at most 128 ASCII letters, digits or underscores.

That is all that a **private function** needs, or an explicitly private Java method. An
**export** is a function, class, type or top-level constant of JavaScript, TypeScript,
Python, Go or Rust. Methods, fields, `pub(crate)` items and whatever a `.d.ts` file
declares are left out. As nothing spells its name, only code that takes its module as a
whole can use it. So an export also needs all of this:

- **Something that is no test or story imports the file.** Nothing imports a page, a
  command or a setting. The answer names such files.
- **Nothing takes the module as a whole.** That is `import * as m` when the file does
  more than write `m.a`, a `require` or `import()` whose members are not spelled, a
  default import of a module without a default export, `import m` in Python and
  `export *` out of a file that something takes whole.
- **No whole import can lead there that has no certain place.** A relative path, a
  package of the checkout and an alias in a JSON setting such as `tsconfig.json` have
  one. A package that a manifest declares, a module of Node and a file such as
  `/logo.svg` come from outside and keep nothing. Any other whole import keeps the
  modules with its last name and those in a folder of that name. If it can be an alias,
  it keeps its whole project, up to the nearest `package.json`. That is so when no
  package can have such a name, as in `@/store` or `#db`, when a setting names it,
  and when a script that has the word `alias` does. A script never says for certain
  where an alias leads, so its paths only count besides. A test, a fixture and Python
  keep only what they name. The answer lists such imports with how many files they keep
  at least.
- **No code can load it by a path that it computes.** What a template or a
  `path.join` spells is a pattern, like `` import(`./parts/${name}`) ``. When nothing is
  known about the path, as in `require(file)`, every text of the file counts. One that
  names a module beside it keeps that. One that names a folder keeps what the other
  texts name in there, or its files when they name none. In a file that lists folders,
  with `readdir`, `glob` or the like, it keeps everything below the folder. In Python, a
  computed name keeps everything below the package that it spells. If it spells none,
  that is the top folder of the file and every package that the file names.
- **No text names it.** Pages, notebooks, settings, commands and other files that no
  parser reads here keep a module whose path they spell from their own folder or one
  above, a Python module by its dotted name, and what a package offers that they import.
  In Markdown only a path in quotes counts, because prose tells about files.
- **No tool finds it.** Keys such as `schema`, `entities`, `migrations`, `plugins` and
  `routes` keep the files and folders behind them. `documents` keeps files with a query
  of GraphQL. A framework reads names such as `metadata` in Next, `loader` in Remix or
  `activate` in an extension of VS Code. The names of request methods count everywhere.
- **No package offers it.** What the entries, commands and `typesVersions` of a
  `package.json` without `"private": true` name counts, also as a built file, and so
  does what those files pass on. In Rust a `pub use` or a chain of `pub mod` gives a
  module away. In Python only what an `__init__.py` declares or takes with a star counts
  as public. Go has no such check. So an exported name of a public library can be
  reported in both.
- **No mark registers it.** Tests, `main`, `init`, `test_*` and names wrapped in double
  underscores are skipped. So are default exports, functions with a decorator or an
  attribute, a Rust type with a derived builder, what stands in a Rust macro call, a Go
  constant of a block with `iota`, C and C++ constructor attributes, and Java methods
  with annotations, native code or serialization hooks. A Python module that looks into
  itself, with `globals()` or `inspect.getmembers`, keeps all of its exports.

What this cannot see:

- A name that stands twice is never reported, however dead it is. That includes a
  namesake in another file, a word in a document, and CommonJS code such as
  `exports.hit = hit`, where the file itself spells the name twice.
- `import.meta.glob` is followed by its patterns alone. Its `base` option is not read.
- A Python name that code puts together from parts of other files can load any module.
- A path that one file computes and another one loads is not connected.
- A text such as `'@/store'` that code hands to a loader only counts when a JSON
  setting gives it a place, or in a file with an unknown path.
- When JSON gives an alias one place and a tool another one that nobody can read, the
  import goes to the place in the JSON.

Generated files, by their name or by a line like `AUTO-GENERATED. DO NOT EDIT.` at
their start, are read as possible users and are reviewed only when `filePath` names one.
Copies of other projects are only searched for names. A file with syntax errors keeps
the modules that it quotes.

The value of a reported constant or class can do something when its module loads,
like `export const hit = register(shop)`, a static block or a Go `var`. Removing the
declaration also removes that.

Two more notes explain an answer. One counts the exports whose name stands once and
that only stay because something takes, loads, names or offers their whole module, with
the files that do so. Each export counts for the first such file, so another one can
follow once that is gone. The other names the packages of reported exports that are
not private and have no `exports`: code outside the checkout can import any of their
files.

Until every file is read, the answer has no exports. In T3 one question can end
before that. Ask again to go on. The size of the checkout sets no limit. Results are kept for 15 minutes, for one
checkout at a time, and the next request only reads files that changed. Notes in
`coverage.limitations` count the files that were reviewed, skipped or not read.

A quoted path of a module in a submodule or in a file that a sparse checkout leaves out
keeps the module. A note names submodules that are not checked out, whose code can use
what is reported. When Git could not search a place that is there, nothing is reported.

Comments, strings, namesakes and functions that call themselves can hide unused
code. Reflection, code that a text holds, a path that another file hands to a loader,
an alias in a script for a declared dependency, classes that register themselves
through their base, and edits during the request can still cause mistakes. Escaped
JavaScript identifiers are checked only in files with a hint. An empty answer cannot establish that
everything is used. If a scan fails, the query is unavailable.

On the map, **Code warnings** reviews only private functions, up to 200 of them
across the sampled files. Read `coverage.limitations` for the review scope and
`unused.limited` for omissions.

After an edit, run `dead-code` again. Before removing a hint, check the source
for callbacks, overrides, macro dispatch and top-level calls that the review may
have missed, and whether code outside the checkout uses an export.

## How to read the comparison

**Preservation** means all compared fields agree. An **intentional new contract**
adds evidence or changes its scope. A **legacy defect** means the user interface
would label a dependency as a caller or a reaching test. That classification
takes precedence when a pair also contains new evidence. The last column
explains each difference using the numbered rules below.

## Evidence rules

1. **Callers.** CodeGraph treats imports as usages. The fork's file view
   labels every static incoming edge in a caller answer as a caller. Its
   review panel uses the same label for the `affected` caller group. TraceDecay
   follows only `calls` edges for these answers. Imports remain visible in
   `references`, `impact`, and the edges of `affected`.
2. **Reaching tests.** The `tests` and `affected` groups require a chain of static
   call candidates within the requested depth, three hops by default. CodeGraph
   can reach a test file through imports alone. A static chain indicates a
   possible route and says nothing about runtime coverage.
3. **Affected declarations.** Each group lists the direct callers of the
   declaration and the tests that can reach it. TraceDecay includes every edge
   on the supporting test chain. CodeGraph includes only the direct caller edge
   in this example. Both answers retain the direct import edge.
4. **Unresolved calls.** For `callers`, `callees`, `references`, `impact`, and
   `tests`, TraceDecay reports unresolved calls in the declarations it returns.
   CodeGraph limits this evidence to the selected file. In this example,
   `unknown()` appears at line 2, column 56 whenever the answer includes
   `invoke`. Lines start at one and UTF-16 columns start at zero. The unresolved
   call adds no edge or candidate target.
5. **Missing routes.** When both endpoints match but the search finds no route
   within the depth limit (six hops by default), `pathSearch.found` is false.
   The route has no nodes or edges. TraceDecay still cites both selected files
   and their verified digests. CodeGraph omits those citations.
6. **Imports of a whole file.** `impact` follows an import of a file only when
   the file's own top level depends on the declaration. When a function in that
   file uses it, only what reaches that function depends on it. CodeGraph follows
   every file import.
7. **Joined files.** `dependencies` returns the queried file as a node and an edge
   for each way that it and a related file are joined. CodeGraph lists the
   related files and leaves how they relate to the reader.

## Preserved evidence

- Resolved calls report the spelling of a single identifier at the verified
  call site. Each call site is its own edge, so a function that calls another
  twice has two edges with different columns. A span containing a larger expression
  supplies no inferred name. File imports report the module specifier, and
  binding imports report the imported name.

- `references` includes a `contains` edge from the file to the declaration.
  File membership has no token position. The import edge points to the binding.
- `impact` follows incoming dependencies, including named bindings and resolved
  file imports (6), to a default depth of three. Both survive call removal.
  Containment and annotations do not propagate impact.
- `dependencies` includes the queried and related file nodes, the related
  file's declarations, and one node per top-level import statement. The
  statement span covers all its bindings. Edges join the file nodes, from the
  importing or using file: one per import statement, and one for the calls and
  one for the other uses between two files, at their first site. Each shown file
  gets its first edge before any file gets a further one. A `limit` also caps the
  edges and never drops a shown file's first edge.
- Module-level code in a test file counts as a test of what it calls.
- In JavaScript and TypeScript, a call through a name taken from
  `await import("./module")` binds in the scope of that `const`, as it would
  through a static import. A `let`, a name taken twice, a default value and a call
  that stands before the statement stay unresolved.
- Ambiguous selections cite the candidates and abstain from choosing one.
  File nodes cannot become symbol candidates.
- A freshness query identifies the edited path as stale before the next
  generation answers.

## TypeScript comparison

Both implementations index one synthetic Git checkout. It has `src/defs.ts`
(`greet` on lines 1 to 3, `separate` on line 4), `src/alt.ts` (a second
`greet`), `src/use.ts`, `src/reach.test.ts` and an unsupported `src/unsupported.clj`.
`src/use.ts` imports `greet`. On line 2 it declares `invoke`, which calls `greet()`
and the unresolved `unknown()` after a non-BMP character. That character checks
UTF-16 columns. `src/reach.test.ts` imports `invoke` and calls it from `reaches`.
Fourteen queries run on the committed checkout (`before`). Then `greet();` in
`src/use.ts` is replaced with the same number of bytes of non-call text, without
committing. A freshness check runs (`after:stale`), and the fourteen queries run
again on the next generation (`after`). That makes 29 compared pairs. The
`affected` query covers line 2 of `src/defs.ts`. The `path` query runs from
`reaches` to `greet`.

| Pair | Differing fields | Pair class | Field classes and rule |
| --- | --- | --- | --- |
| before:search | none | preservation | |
| before:symbols | none | preservation | |
| before:references | unresolved | intentional new contract | unresolved: new contract (4) |
| before:callers | declarations, edges, unresolved | legacy defect | declarations, edges: defect, file `use.ts` returned as a caller through its import (1). unresolved: new contract (4) |
| before:ambiguous | none | preservation | |
| before:callees | none | preservation | |
| before:imports | declarations, edges | intentional new contract | declarations, edges: new contract, the queried file and the edges between the files (7) |
| before:imported-by | declarations, edges | intentional new contract | declarations, edges: new contract, the queried file and the edges between the files (7) |
| before:impact | edges, unresolved | intentional new contract | edges: new contract, no import of the whole `use.ts` (6). unresolved: new contract (4) |
| before:tests | unresolved | intentional new contract | unresolved: new contract (4) |
| before:affected | edges, groups | legacy defect | groups: defect, file `use.ts` grouped as a caller (1). edges: new contract, chain edge `reaches` to `invoke` supporting the reported test (3) |
| before:path | none | preservation | |
| before:status | none | preservation | |
| before:freshness | none | preservation | |
| after:stale | none | preservation | |
| after:search | none | preservation | |
| after:symbols | none | preservation | |
| after:references | none | preservation | |
| after:callers | declarations, files, edges, digests | legacy defect | all: defect, file `use.ts` still returned as a caller after the call is gone. Its file and digest follow from that claim (1) |
| after:ambiguous | none | preservation | |
| after:callees | none | preservation | |
| after:imports | declarations, edges | intentional new contract | declarations, edges: new contract, the queried file and the edges between the files (7) |
| after:imported-by | declarations, edges | intentional new contract | declarations, edges: new contract, the queried file and the edges between the files (7) |
| after:impact | none | preservation | |
| after:tests | declarations, files, edges, digests, groups | legacy defect | all: defect, `reach.test.ts` reported as a reaching test through the file import chain `reach.test.ts` to `use.ts` to `greet` (2) |
| after:affected | declarations, files, digests, groups | legacy defect | groups: defect, file `use.ts` as caller (1) and `reach.test.ts` as reaching test (2). declarations, files, digests: the `reach.test.ts` node and citation that support the defective test claim (2). Both sides return the import edge (3) |
| after:path | files, digests | intentional new contract | files, digests: both endpoint files cited on a failed path (5) |
| after:status | none | preservation | |
| after:freshness | none | preservation | |

The table contains 20 preservation pairs, 4 intentional-new-contract pairs and 5
legacy-defect pairs. Two of the latter also include new evidence.

## Scope and verification

The comparison checks the checkout, index state, HEAD, generation, changed paths,
coverage state, result limit, and file count. It also checks selections,
declaration spans, file paths, search matches, edges and their grades, positions
and candidate targets, unresolved call positions, verified digests, groups,
and `pathSearch.found`. Edges identify endpoints by path and name.

A match leaves other fields untested, including IDs, signatures, node kinds,
scores, unresolved candidates, timestamps, search counters, and limitation text.
The table covers the TypeScript fixture at default limits. It makes no
performance claim.

The [reader regression](test/code/codegraph.test.ts) exercises both generations in
a disposable checkout with an unborn HEAD. It uses the native addon and runs
independently of the fork. The original comparison also ran the fork's
`apps/server/src/project/knowledge/codeIntelligenceWorker.ts` on a committed fixture.

The [packaged comparison](test/release/portableParity.test.ts) runs the
[same assertions](test/callRemoval.ts) through T3 and a standalone MCP
session on one committed checkout. Both readers stay open while the fixture
replaces a call with an expression of equal byte length. Freshness must report
the previous generation as stale. The next search must advance it once.
The import survives, while the caller and the route to the test disappear.
MCP marks an ambiguous selection as a tool error and returns both candidates.

The fixture owns the edit. The readers leave HEAD and every source byte as
the fixture wrote them. The [retired source editor](OWNERSHIP.md#retired-entry-points)
and its journal are outside the read API.

## Other languages and bounded answers

The same call-removal exercise also ran against the fork with JavaScript,
Python, Go and Rust files. Each fixture has two declarations with the same
name, an unsupported file, a non-BMP character before the call and an
unresolved call on the same line. TraceDecay returned a static call and a
two-hop test route before the edit in all five languages. The call and route
disappeared after the edit. A one-row selector limit preserved ambiguity even
when only one candidate fit. A two-node test limit withheld the three-node
route. An empty group under that limit cannot rule out reaching tests.

| Fixture | How to interpret the evidence |
| --- | --- |
| JavaScript | The native catalog groups JavaScript under TypeScript. Calls retained their UTF-16 columns and the digest covered the checkout bytes. |
| CommonJS members | `res.status = function status (code)` and `View.prototype.render = function` at the top of a module declare the methods `res::status` and `View::render`. A `this.status()` in a member of the same object, an instance method of a top-level class or a top-level constructor function binds that member in the same file. A nested `function` has its own `this` and binds nothing. A bare `status()` never binds a method. |
| Python | A file with a broken trailing declaration retained its complete function and reported partial extraction. After the call is removed, the native reader keeps the named import and its reverse dependency while the target declaration exists. Removing that declaration invalidates the binding. Coverage identifies unresolved imports. |
| Go | Same-package calls can bind even when a second package declares the same name. Cross-package calls also need the module prefix. The reader prioritizes the nearest Git-visible `go.mod` for a selected Go file and checks its bytes for freshness. A qualified call has a position but no inferred single-identifier spelling. A method call through a local of one stated type binds the one method with that receiver in the package. The type comes from a receiver, a parameter, `var c T`, an assertion `x.(*T)` or a literal `&T{}`. A name declared twice in the function or assigned again stays open, as do promoted, interface and other-package methods. A `go.mod` is read line by line and is not partial for the Go grammar's errors. |
| Rust | The explicit `crate::defs::greet` binding selected the specified module. The fork chose the other declaration on the fixture. With 220 direct callers and a limit of 200, both the caller and search answers reached the frame budget and reported truncation. |

All these answers describe a bounded sample. Check the coverage limitations
and the digests of returned files. A call can supply a file dependency even
when the import itself has no resolved target. A missing result cannot rule
out an unsampled declaration or an unresolved dependency.

From the TraceDecay root with the addon built, run
`pnpm exec rstest run --root plugin/t3 test/code/{codegraph,projectCode,codeQuery}.test.ts`.
