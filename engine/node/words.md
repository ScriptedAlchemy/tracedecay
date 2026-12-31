# Word index contract

All file numbers refer to positions in the array passed to `refresh`. Methods
read arguments synchronously. JavaScript exceptions from getters take precedence
over native diagnostics. The public conversion messages retain their original
spelling for callers that match them.

| Call | Input and result | Lifetime |
| --- | --- | --- |
| `new WordIndex()` | No arguments. Creates an empty index. | Queued and running jobs retain the index until settlement. |
| `refresh(root, paths, ticket, buffers?, budgetMs?, git?, hosted?)` | String root, string array, unsigned 32-bit ticket. Resolves to a WordView. | Copies inputs before queueing. A later registration of the same ticket replaces the cancellation target. Retirement checks cell identity. |
| `cancel(ticket)` | Unsigned 32-bit ticket. Returns undefined, including for an absent ticket. | Stops the registered job. Already read files remain available to the next refresh. |
| `clear()` | No arguments. Returns undefined. | Detaches the stored checkouts, pool and vocabulary. Existing views still hold their rows. |
| `sizes()` | One Uint32Array of byte lengths. | Every call copies the result. |
| `leftOut()`, `data()`, `links()` | Each returns a Uint32Array of positions for withheld files, binary files or non-file entries respectively. | Result buffers belong to JavaScript. |
| `rank(parts)` | Lowercase string array. Returns Uint32Array files and Uint8Array scores, declared and every. | Reads the view's original vocabulary prefix. |
| `holdingParts(parts)` | Validates every string, then matches the first eight. Returns Uint32Array positions. | Reads the same prefix. |
| `mentions(names)` | Exact string names of ASCII letters, digits and `_`. Returns the same rows as `holders`, also for files with the name between characters beyond ASCII, like `hit` in `überhit`. | Reads the same prefix. |
| `holders(names)` | Exact string names. Returns files and evidence for each name in request order. | Duplicate names have independent arrays. |

The read-only numbers `changed`, `fromGit`, `pending` and `bytes` describe the
completed refresh. A deadline yields a partial view. Cancellation rejects with
`Cancelled` and `code engine job was cancelled`. The last reference to each
immutable row and vocabulary releases its Blood allocation. Direct construction
of WordView throws “Class contains no `constructor`, can not new it!”.

## Refresh options

Null and undefined omit an optional argument. Buffers have string path and
text. The last buffer for a path wins. The budget is an unsigned 32-bit count
of milliseconds. Git takes string program and entries, string arrays args and
converted, a string-valued environment map env and numeric before. A failed
Git read falls back to disk. Supplying hosted, including an empty array,
excludes disk and Git. Each hosted source has string path, unsigned 32-bit
size, boolean missing, optional string version and optional Uint8Array bytes.
Only undefined omits one of these two fields. A source without bytes that is not
missing is left out of the view, whatever its version, until its bytes come.

## Diagnostics

| Code | Message or pattern |
| --- | --- |
| ArrayExpected | Failed to get Array length |
| StringExpected | Failed to convert JavaScript value `TYPE VALUE` into rust type `String` |
| NumberExpected | Failed to convert napi value TYPE into rust type `u32` or `f64` |
| BooleanExpected | Failed to convert napi value into rust type `bool` on CheckoutSource.missing |
| InvalidArg | Missing field `FIELD` |
| InvalidArg | Expected Uint8Array, got TYPE on CheckoutSource.bytes |
| InvalidArg | Failed to create reference from TypedArray or Get TypedArray info failed, on CheckoutSource.bytes |
| GenericFailure | Blood node queue could not schedule code engine work |
| GenericFailure | cannot allocate Blood job control, cannot allocate Blood refresh ticket, invalid Blood refresh signal or invalid Blood cancellation state |
| GenericFailure | cannot allocate word checkout, cannot allocate word pool, cannot allocate word vocabulary, cannot allocate word row or cannot allocate checkout file |
| GenericFailure | cannot grow word vocabulary, cannot keep the words of a file or incomplete Blood checkout read |
| GenericFailure | invalid word query result or cannot construct word query result |

Field conversion failures append `on TYPE.FIELD` for the buffer, hosted source
or Git input. Invalid arguments throw before registering a ticket. Worker errors
reject the refresh promise.
