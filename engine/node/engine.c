// The CodeEngine class, catalog and CHECKOUT_SOURCE_INPUTS. A method copies its
// arguments on the JavaScript thread, admits one job and queues it. Blood owns
// the engine, the job and its settlement. Arguments are read in a fixed order,
// because getters can observe it and the first bad argument decides the error.
#include "requests.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

extern uint32_t td_available_processors(void);
extern void td_memory_trim(void);

enum { MAX_PATH_BYTES = 4096, MAX_NAME_BYTES = 1536, DIGEST_BYTES = 71 };
// Numbered by requests.blood, engine.blood and lifecycle.blood.
enum Rule { PROJECT_ID = 1, WORKTREE_ID, COMMIT_ID, LOGICAL_PATH };
enum { READ = 1, INDEX, DISCOVER };
enum { CANCEL, CLOSE, FINALIZE };
enum { FINISHED = 1, REFUSED = 4 };

typedef struct Job Job;
typedef struct {
  const char *name;
  bool (*read)(Job *);
  EngineEntry *entry;
  uint32_t operation;
} Method;

typedef struct Block {
  struct Block *next;
} Block;

struct Job {
  const Method *method;
  napi_env env;
  napi_value *arguments;
  // The lifecycle handle, then what its admission granted.
  uint64_t owner, engine, control;
  engine_EngineRequest request;
  Block *blocks;
  uint32_t status;
  uint64_t answer;
  TdFailure failure;
};

// The process handle that spans log to, or 0 with timings off.
static uint64_t telemetry;

void td_open_telemetry(void) {
  const char *setting = getenv("TRACEDECAY_SPAN_TIMINGS");
  uint32_t status = td_telemetry_open((const uint8_t *)setting, setting ? strlen(setting) : 0, &telemetry, 1);
  int32_t trap = blood_last_trap_code();
  if (!status || trap) fprintf(stderr, "ERROR telemetry: span timings stay off (telemetry refused, trap %d)\n", trap);
}

static uint32_t signal_engine(uint64_t owner, uint32_t action) {
  return td_signal_job(owner, action, (uint64_t)td_node_load_byte, (uint64_t)td_node_exchange_byte,
                       (uint64_t)td_memory_trim);
}

// Turns one tape into the value or the error it holds. 0 records a failure.
static uint32_t settle(napi_env env, uint32_t status, uint64_t answer, napi_value *out, TdFailure *failure) {
  bool rejected = false;
  uint64_t value = 0;
  int32_t code = td_settle_job(td_answer_values(), (uint64_t)env, status, answer, &rejected, &value);
  if (!td_blood_ok(failure)) return 0;
  if (code > 0) return td_node_ok((napi_status)code, failure, "cannot construct code engine answer");
  if (code || !value) return td_fail(failure, TD_GENERIC, "invalid code engine answer");
  *out = (napi_value)value;
  return rejected ? 2 : 1;
}

// Throws the failure in a tape, which it releases.
static bool refuse(napi_env env, uint64_t refusal, TdFailure *failure) {
  napi_value error;
  if (settle(env, REFUSED, refusal, &error, failure)) td_node_api.napi_throw(env, error);
  td_release_answer(refusal);
  return false;
}

static bool follows(napi_env env, enum Rule rule, engine_ReportText text, TdFailure *failure) {
  uint64_t refusal = 0;
  bool accepted = td_admit_text(rule, (const uint8_t *)text.address, text.length, &refusal);
  if (!td_blood_ok(failure)) return false;
  return accepted || refuse(env, refusal, failure);
}

// Zeroed memory that lives as long as the job.
static void *keep(Job *job, size_t count, size_t size) {
  Block *block = calloc(1, sizeof *block + count * size);
  if (!block) {
    td_fail(&job->failure, TD_GENERIC, "cannot allocate code engine arguments");
    return NULL;
  }
  block->next = job->blocks;
  job->blocks = block;
  return block + 1;
}

static bool copy_text(Job *job, napi_value value, size_t length, engine_ReportText *out) {
  char *text = keep(job, length + 1, 1);
  if (!text || !td_node_ok(td_node_api.napi_get_value_string_utf8(job->env, value, text, length + 1, &length),
                           &job->failure, "")) return false;
  *out = (engine_ReportText){(uint64_t)text, length};
  return true;
}

static bool bounded_text(Job *job, napi_value value, size_t limit, engine_ReportText *out) {
  size_t length;
  if (!td_node_ok(td_node_api.napi_get_value_string_utf8(job->env, value, NULL, 0, &length), &job->failure, "")) return false;
  if (length > limit) return td_fail(&job->failure, TD_INVALID, "string exceeds its UTF-8 byte limit");
  return copy_text(job, value, length, out);
}

static bool path_text(Job *job, napi_value value, engine_ReportText *out) {
  return bounded_text(job, value, MAX_PATH_BYTES, out) && follows(job->env, LOGICAL_PATH, *out, &job->failure);
}

static bool text(Job *job, napi_value value, const char *field, engine_ReportText *out) {
  size_t length;
  if (td_node_api.napi_get_value_string_utf8(job->env, value, NULL, 0, &length) != napi_ok) {
    td_throw_string_expected(job->env, value, field);
    return false;
  }
  return copy_text(job, value, length, out);
}

static bool number(Job *job, napi_value value, const char *field, uint32_t *out) {
  napi_status status = td_node_api.napi_get_value_uint32(job->env, value, out);
  if (status == napi_ok) return true;
  char reason[128];
  snprintf(reason, sizeof reason, "Failed to convert napi value %s into rust type `u32`%s%s",
           td_type_name(job->env, value), field ? " on " : "", field ? field : "");
  return td_node_ok(status, &job->failure, reason);
}

static bool flag(Job *job, napi_value value, const char *reason, bool *out) {
  return td_node_ok(td_node_api.napi_get_value_bool(job->env, value, out), &job->failure, reason);
}

// An argument that is undefined or null is absent.
static napi_value given(Job *job, napi_value value) {
  napi_valuetype type;
  return td_node_api.napi_typeof(job->env, value, &type) == napi_ok && type > napi_null ? value : NULL;
}

// A field of a record. Only undefined is absent, so null meets the conversion.
static bool field(Job *job, napi_value record, const char *name, bool optional, napi_value *out) {
  napi_valuetype type;
  if (!td_node_ok(td_node_api.napi_get_named_property(job->env, record, name, out), &job->failure, "get_named_property error") ||
      !td_node_ok(td_node_api.napi_typeof(job->env, *out, &type), &job->failure, "Failed to detect napi value type")) return false;
  if (type != napi_undefined) return true;
  *out = NULL;
  return optional || td_fail(&job->failure, TD_INVALID, "Missing field `%s`", name);
}

// Memory for one row of `size` bytes per element of an array.
static void *rows(Job *job, napi_value array, size_t size, uint32_t *count) {
  return td_array_length(job->env, array, count, &job->failure) ? keep(job, *count, size) : NULL;
}

static bool line_ranges(Job *job, napi_value array) {
  engine_EngineRequest *request = &job->request;
  uint32_t count;
  Lines *ranges = rows(job, array, sizeof *ranges, &count);
  if (!ranges) return false;
  for (uint32_t i = 0; i < count; i++) {
    napi_value row, start, end;
    if (!td_element(job->env, array, i, &row, &job->failure) || !field(job, row, "start", false, &start) ||
        !number(job, start, "LineRange.start", &ranges[i].start) || !field(job, row, "end", false, &end) ||
        !number(job, end, "LineRange.end", &ranges[i].end)) return false;
  }
  request->ranges = (uint64_t)ranges;
  request->range_count = count;
  return request->has_ranges = true;
}

static bool other_paths(Job *job, napi_value array) {
  uint32_t count;
  engine_ReportText *paths = rows(job, array, sizeof *paths, &count);
  if (!paths) return false;
  for (uint32_t i = 0; i < count; i++) {
    napi_value path;
    if (!td_element(job->env, array, i, &path, &job->failure) || !text(job, path, NULL, &paths[i])) return false;
  }
  job->request.others = (uint64_t)paths;
  job->request.other_count = count;
  return true;
}

// The caller may change or detach the array later, so its bytes are copied.
static bool source_bytes(Job *job, napi_value value, engine_ReportText *out) {
  static const char *const names[] = {"Int8",   "Uint8",   "Uint8Clamped", "Int16",    "Uint16",   "Int32",
                                      "Uint32", "Float32", "Float64",      "BigInt64", "BigUint64"};
  napi_valuetype type;
  napi_typedarray_type kind;
  size_t length;
  void *data;
  if (td_node_api.napi_typeof(job->env, value, &type) != napi_ok ||
      (type != napi_object && type != napi_function && type != napi_symbol && type != napi_external))
    return td_fail(&job->failure, TD_INVALID, "Failed to create reference from TypedArray on CheckoutSource.bytes");
  if (!td_node_ok(td_node_api.napi_get_typedarray_info(job->env, value, &kind, &length, &data, NULL, NULL), &job->failure,
                  "Get TypedArray info failed on CheckoutSource.bytes")) return false;
  if (kind != napi_uint8_array)
    return td_fail(&job->failure, TD_INVALID, "Expected Uint8Array, got %sArray on CheckoutSource.bytes",
                   (size_t)kind < sizeof names / sizeof *names ? names[kind] : "Unknown");
  void *bytes = keep(job, length, 1);
  if (!bytes) return false;
  if (length) memcpy(bytes, data, length);
  *out = (engine_ReportText){(uint64_t)bytes, length};
  return true;
}

static bool hosted_sources(Job *job, napi_value array) {
  uint32_t count;
  HostedSource *sources = rows(job, array, sizeof *sources, &count);
  if (!sources) return false;
  for (uint32_t i = 0; i < count; i++) {
    napi_value row, value;
    // The answer needs neither, but a malformed one is still refused.
    engine_ReportText version;
    uint32_t size;
    bool missing;
    if (!td_element(job->env, array, i, &row, &job->failure) || !field(job, row, "path", false, &value) ||
        !text(job, value, "CheckoutSource.path", &sources[i].path) || !field(job, row, "bytes", true, &value) ||
        (value && !source_bytes(job, value, &sources[i].bytes)) || !field(job, row, "version", true, &value) ||
        (value && !text(job, value, "CheckoutSource.version", &version)) || !field(job, row, "size", false, &value) ||
        !number(job, value, "CheckoutSource.size", &size) || !field(job, row, "missing", false, &value) ||
        !flag(job, value, "Failed to convert napi value into rust type `bool` on CheckoutSource.missing", &missing))
      return false;
  }
  job->request.hosted = (uint64_t)sources;
  job->request.hosted_count = count;
  return job->request.has_hosted = true;
}

// A null handle is an absent part.
static bool selector(Job *job, napi_value path, napi_value name, engine_RequestSelector *out) {
  return (!path || path_text(job, path, &out->path)) && (!name || bounded_text(job, name, MAX_NAME_BYTES, &out->name));
}

static bool property(Job *job, napi_value object, const char *name, napi_valuetype type, bool optional, napi_value *out) {
  return td_property(job->env, object, name, type, optional, out, &job->failure);
}

static bool line_property(Job *job, napi_value object, engine_RequestSelector *out) {
  napi_value line;
  if (!property(job, object, "line", napi_number, true, &line)) return false;
  return !line || (out->has_line = number(job, line, NULL, &out->line));
}

static bool ranges_property(Job *job, napi_value filter) {
  napi_value ranges;
  napi_valuetype type;
  bool is_array;
  if (!td_node_ok(td_node_api.napi_get_named_property(job->env, filter, "ranges", &ranges), &job->failure,
                  "get_named_property error") ||
      !td_node_ok(td_node_api.napi_typeof(job->env, ranges, &type), &job->failure, "Failed to detect napi value type"))
    return false;
  if (type <= napi_null) return true;
  if (td_node_api.napi_is_array(job->env, ranges, &is_array) != napi_ok || !is_array)
    return td_mismatch(job->env, "ranges", napi_object, true, ranges, &job->failure);
  return line_ranges(job, ranges);
}

static bool target_property(Job *job, napi_value filter) {
  engine_RequestSelector *target = &job->request.target;
  napi_value to, path, name;
  if (!property(job, filter, "to", napi_object, true, &to)) return false;
  return !to || (property(job, to, "path", napi_string, true, &path) && property(job, to, "name", napi_string, true, &name) &&
                 line_property(job, to, target) && selector(job, path, name, target) &&
                 (job->request.has_target = true));
}

static bool member_property(Job *job, napi_value filter) {
  napi_value member, exact, suffix;
  if (!property(job, filter, "member", napi_object, true, &member)) return false;
  return !member || (property(job, member, "exact", napi_string, false, &exact) &&
                     bounded_text(job, exact, MAX_NAME_BYTES, &job->request.exact) &&
                     property(job, member, "suffix", napi_string, false, &suffix) &&
                     bounded_text(job, suffix, MAX_NAME_BYTES, &job->request.suffix) &&
                     (job->request.has_member = true));
}

static bool operation(Job *job, napi_value value) {
  // In the order query.blood numbers them.
  static const char *const names[] = {"status",     "symbols", "callers", "callees",  "references",
                                      "impact",     "tests",   "affected", "path"};
  engine_ReportText name;
  if (!bounded_text(job, value, 16, &name)) return false;
  for (uint32_t i = 0; i < sizeof names / sizeof *names; i++) {
    if (strlen(names[i]) == name.length && !memcmp(names[i], (const char *)name.address, name.length)) {
      job->request.operation = i + 1;
      return true;
    }
  }
  return td_fail(&job->failure, TD_INVALID, "unsupported project-code selection");
}

static bool query(Job *job, napi_value name_of_operation, napi_value path, napi_value name, napi_value filter) {
  path = given(job, path);
  name = given(job, name);
  filter = given(job, filter);
  if (!operation(job, name_of_operation) || !selector(job, path, name, &job->request.source) ||
      (filter && !(line_property(job, filter, &job->request.source) && ranges_property(job, filter) &&
                   target_property(job, filter) && member_property(job, filter)))) return false;
  bool valid = td_admit_query(&job->request);
  return td_blood_ok(&job->failure) &&
         (valid || td_fail(&job->failure, TD_INVALID, "invalid bounded project-code selector"));
}

static bool admit(uint64_t owner, bool sample, uint64_t grant[2], TdFailure *failure) {
  uint32_t status = td_admit_job(owner, sample, grant, 2);
  if (!td_blood_ok(failure)) return false;
  switch (status) {
    case 1: return true;
    case 2: return td_fail(failure, TD_GENERIC, "code engine already has an in-flight job");
    case 3: return td_fail(failure, "Closing", "code engine is closed");
    case 4: return td_fail(failure, TD_GENERIC, "cannot allocate Blood job control");
    default: return td_fail(failure, TD_GENERIC, "invalid Blood job admission");
  }
}

static bool begin(Job *job) {
  uint64_t grant[2] = {0};
  if (!admit(job->owner, false, grant, &job->failure)) return false;
  job->engine = grant[0];
  job->control = grant[1];
  return true;
}

static bool commit(Job *job, napi_value value) {
  if (!(value = given(job, value))) return true;
  return bounded_text(job, value, MAX_PATH_BYTES, &job->request.commit) &&
         follows(job->env, COMMIT_ID, job->request.commit, &job->failure);
}

// A refused roster has already thrown.
static bool sources(Job *job, napi_value files, uint32_t fresh, napi_value retained, uint32_t reused) {
  return (job->request.files = td_node_sources(job->env, files, fresh, retained, reused)) != 0;
}

static bool length(Job *job, uint32_t argument, uint32_t *out) {
  return td_array_length(job->env, job->arguments[argument], out, &job->failure);
}

static bool read_index(Job *job) {
  uint32_t fresh;
  return length(job, 0, &fresh) && begin(job) && commit(job, job->arguments[1]) &&
         sources(job, job->arguments[0], fresh, NULL, 0);
}

static bool read_index_retained(Job *job) {
  uint32_t fresh, reused;
  return length(job, 0, &fresh) && length(job, 1, &reused) && begin(job) && commit(job, job->arguments[2]) &&
         sources(job, job->arguments[0], fresh, job->arguments[1], reused);
}

static bool read_outline(Job *job) {
  uint32_t fresh;
  return length(job, 0, &fresh) && begin(job) && sources(job, job->arguments[0], fresh, NULL, 0) &&
         commit(job, job->arguments[1]);
}

static bool read_names(Job *job) {
  uint32_t fresh;
  return length(job, 0, &fresh) && begin(job) && sources(job, job->arguments[0], fresh, NULL, 0);
}

static bool read_impact(Job *job) {
  napi_value name = given(job, job->arguments[1]);
  return begin(job) && path_text(job, job->arguments[0], &job->request.source.path) &&
         (!name || bounded_text(job, name, MAX_PATH_BYTES, &job->request.source.name));
}

static bool read_facts(Job *job) {
  napi_value resolve = given(job, job->arguments[0]);
  return (!resolve || flag(job, resolve, "Failed to convert napi value into rust type `bool`", &job->request.resolve)) &&
         begin(job);
}

static bool read_syntax(Job *job) {
  return path_text(job, job->arguments[0], &job->request.source.path) && begin(job);
}

static bool read_query(Job *job) {
  napi_value *arguments = job->arguments;
  return number(job, arguments[1], NULL, &job->request.limit) && number(job, arguments[2], NULL, &job->request.depth) &&
         query(job, arguments[0], arguments[3], arguments[4], arguments[5]) && begin(job);
}

static bool read_account(Job *job) {
  napi_value *arguments = job->arguments, hosted;
  uint32_t count;
  job->request.limit = 1;
  return number(job, arguments[1], NULL, &job->request.depth) && length(job, 2, &count) &&
         text(job, arguments[3], NULL, &job->request.root) && other_paths(job, arguments[4]) &&
         (!(hosted = given(job, arguments[8])) || hosted_sources(job, hosted)) &&
         query(job, arguments[0], arguments[5], arguments[6], arguments[7]) && begin(job) &&
         sources(job, arguments[2], count, NULL, 0);
}

static bool work(uint64_t context, const engine_JobGrant *grant) {
  Job *job = (Job *)context;
  if (job->method->entry(grant, &job->request, &job->answer)) return true;
  // An entry that trapped could not store why it failed.
  if (!job->answer) td_blood_ok(&job->failure);
  return false;
}

static void run(void *data) {
  Job *job = data;
  job->status = td_execute(job->engine, job->method->operation, td_available_processors(), (uint64_t)job, (uint64_t)work,
                           job->control, (uint64_t)td_node_load_byte, (uint64_t)td_node_exchange_byte, telemetry);
  if (!job->status) td_blood_ok(&job->failure);
  // glibc keeps the pages this job freed for later allocations. A failed build
  // frees as much as a published one.
  if (job->method->operation == INDEX) td_memory_trim();
}

static uint32_t convert(napi_env env, void *data, napi_value *out) {
  Job *job = data;
  // Cancellation and expiry outrank whatever stopped the entry.
  bool trapped = job->failure.code && (!job->status || job->status == REFUSED);
  uint32_t settled = trapped ? 0 : settle(env, job->status, job->answer, out, &job->failure);
  if (settled) return settled;
  *out = td_node_error(env, job->failure.code, job->failure.reason);
  return *out ? 2 : 0;
}

static void retire(void *data) {
  Job *job = data;
  td_release_answer(job->answer);
  td_release_inputs(job->request.files);
  if (job->control) td_retire_job(job->owner, (uint64_t)td_memory_trim);
  while (job->blocks) {
    Block *next = job->blocks->next;
    free(job->blocks);
    job->blocks = next;
  }
  free(job);
}

// No JavaScript value can supply a native pointer as a receiver.
static const napi_type_tag engine_tag = {0x5f0c8d1b7be94c0dULL, 0x9ad2f6a35e47bb12ULL};

static uint64_t receiver(napi_env env, napi_callback_info info, size_t count, napi_value *arguments, void **data) {
  napi_value self;
  void *owner = NULL;
  bool matches = false;
  if (td_node_api.napi_get_cb_info(env, info, &count, arguments, &self, data) == napi_ok &&
      td_node_api.napi_check_object_type_tag(env, self, &engine_tag, &matches) == napi_ok && matches &&
      td_node_api.napi_unwrap(env, self, &owner) == napi_ok) return (uint64_t)owner;
  TdFailure failure = {0};
  td_fail(&failure, TD_INVALID, "Failed to unwrap exclusive reference of `CodeEngine` type from napi value");
  td_throw(env, &failure);
  return 0;
}

static napi_value start(napi_env env, napi_callback_info info) {
  napi_value arguments[9], promise;
  void *method;
  uint64_t owner = receiver(env, info, sizeof arguments / sizeof *arguments, arguments, &method);
  if (!owner) return NULL;
  TdFailure failure = {0};
  Job *job = calloc(1, sizeof *job);
  if (!job) {
    td_fail(&failure, TD_GENERIC, "cannot allocate code engine job");
    return td_throw(env, &failure);
  }
  *job = (Job){.method = method, .env = env, .arguments = arguments, .owner = owner};
  if (!job->method->read(job)) {
    td_throw(env, &job->failure);
    retire(job);
    return NULL;
  }
  if (td_node_queue(env, job, run, convert, retire, &promise)) return promise;
  td_fail(&failure, TD_GENERIC, "Blood node queue could not schedule code engine work");
  return td_throw(env, &failure);
}

static napi_value sample(napi_env env, napi_callback_info info) {
  void *data;
  uint64_t owner = receiver(env, info, 0, NULL, &data), grant[2] = {0};
  if (!owner) return NULL;
  bool beginning = data != NULL;
  TdFailure failure = {0};
  if (!admit(owner, true, grant, &failure)) return td_throw(env, &failure);
  uint32_t status = td_sample(grant[0], beginning);
  if (td_blood_ok(&failure) && status != 1)
    td_fail(&failure, TD_GENERIC, beginning ? "expected a retained generation" : "no active sample");
  return failure.code ? td_throw(env, &failure) : NULL;
}

static napi_value interrupt(napi_env env, napi_callback_info info) {
  void *data;
  uint64_t owner = receiver(env, info, 0, NULL, &data);
  if (!owner) return NULL;
  uint32_t action = (uint32_t)(uintptr_t)data;
  TdFailure failure = {0};
  napi_value accepted = NULL;
  uint32_t status = signal_engine(owner, action);
  if (td_blood_ok(&failure) && status != 1 && status != 2) td_fail(&failure, TD_GENERIC, "invalid Blood job signal");
  if (!failure.code && action == CANCEL)
    td_node_ok(td_node_api.napi_get_boolean(env, status == 1, &accepted), &failure,
               "Failed to convert rust type `bool` into napi value");
  return failure.code ? td_throw(env, &failure) : accepted;
}

static void finalize(napi_env env, void *data, void *hint) {
  (void)env;
  (void)hint;
  signal_engine((uint64_t)data, FINALIZE);
}

static bool open_engine(napi_env env, napi_callback_info info, Job *job, napi_value *self) {
  napi_value arguments[2];
  size_t count = 2;
  uint8_t repository[DIGEST_BYTES];
  engine_EngineScope scope = {.repository = {(uint64_t)repository, sizeof repository}};
  uint64_t owner = 0;
  if (!td_node_ok(td_node_api.napi_get_cb_info(env, info, &count, arguments, self, NULL), &job->failure,
                  "Failed to initialize napi function call.") ||
      !bounded_text(job, arguments[0], MAX_PATH_BYTES, &scope.project) ||
      !follows(env, PROJECT_ID, scope.project, &job->failure) ||
      !bounded_text(job, arguments[1], MAX_PATH_BYTES, &scope.worktree) ||
      !follows(env, WORKTREE_ID, scope.worktree, &job->failure)) return false;
  bool scoped = td_scope_repository((const uint8_t *)scope.project.address, scope.project.length, repository, sizeof repository);
  if (!td_blood_ok(&job->failure)) return false;
  if (!scoped) return td_fail(&job->failure, TD_GENERIC, "cannot identify the repository of this engine");
  bool opened = td_open_engine(&scope, &owner);
  if (!td_blood_ok(&job->failure)) return false;
  if (!opened) return td_fail(&job->failure, TD_GENERIC, "cannot allocate Blood engine");
  napi_status status = td_node_api.napi_wrap(env, *self, (void *)owner, finalize, NULL, NULL);
  if (status != napi_ok) {
    signal_engine(owner, FINALIZE);
    return td_node_ok(status, &job->failure, "Failed to initialize class `CodeEngine`");
  }
  return td_node_ok(td_node_api.napi_type_tag_object(env, *self, &engine_tag), &job->failure, "Failed to tag class `CodeEngine`");
}

static napi_value construct(napi_env env, napi_callback_info info) {
  // Only its memory and its failure are used. No job starts here.
  Job *job = calloc(1, sizeof *job);
  if (!job) {
    TdFailure failure = {0};
    td_fail(&failure, TD_GENERIC, "cannot allocate Blood engine");
    return td_throw(env, &failure);
  }
  job->env = env;
  napi_value self = NULL;
  if (!open_engine(env, info, job, &self)) self = td_throw(env, &job->failure);
  retire(job);
  return self;
}

static napi_value catalog(napi_env env, napi_callback_info info) {
  (void)info;
  TdFailure failure = {0};
  uint64_t answer = 0;
  napi_value value = NULL;
  bool listed = td_catalog(&answer);
  uint32_t settled = td_blood_ok(&failure) ? settle(env, listed ? FINISHED : REFUSED, answer, &value, &failure) : 0;
  td_release_answer(answer);
  if (settled == 1) return value;
  if (settled == 2) td_node_api.napi_throw(env, value);
  return settled ? NULL : td_throw(env, &failure);
}

bool engine_host_register(napi_env env, napi_value exports) {
  static const Method account = {"account", read_account, td_job_account, READ},
                      names = {"declarationNames", read_names, td_job_names, DISCOVER},
                      facts = {"facts", read_facts, td_job_facts, READ},
                      impact = {"impact", read_impact, td_job_impact, READ},
                      index = {"index", read_index, td_job_index, INDEX},
                      index_retained = {"indexRetained", read_index_retained, td_job_index, INDEX},
                      outline = {"outline", read_outline, td_job_outline, DISCOVER},
                      reached = {"reached", read_query, td_job_reached, READ},
                      select = {"selectProjectCodeV1", read_query, td_job_select, READ},
                      syntax = {"syntax", read_syntax, td_job_syntax, READ};
#define PROPERTY(key, call, value) \
  {.utf8name = key, .method = call, .attributes = napi_default_jsproperty, .data = (void *)(value)}
#define JOB(row) PROPERTY(row.name, start, &row)
  napi_property_descriptor methods[] = {
      JOB(account), PROPERTY("beginSample", sample, 1), PROPERTY("cancel", interrupt, CANCEL),
      PROPERTY("close", interrupt, CLOSE), JOB(names), PROPERTY("endSample", sample, 0),
      JOB(facts), JOB(impact), JOB(index), JOB(index_retained), JOB(outline), JOB(reached), JOB(select), JOB(syntax),
  };
#undef JOB
#undef PROPERTY
  napi_value class, inputs, function;
  // A hosted worker must reject an addon that still opens its own checkout files.
  return td_node_api.napi_create_uint32(env, 2, &inputs) == napi_ok &&
         td_node_api.napi_set_named_property(env, exports, "CHECKOUT_SOURCE_INPUTS", inputs) == napi_ok &&
         td_node_api.napi_create_function(env, "catalog", NAPI_AUTO_LENGTH, catalog, NULL, &function) == napi_ok &&
         td_node_api.napi_set_named_property(env, exports, "catalog", function) == napi_ok &&
         td_node_api.napi_define_class(env, "CodeEngine", NAPI_AUTO_LENGTH, construct, NULL,
                                       sizeof methods / sizeof *methods, methods, &class) == napi_ok &&
         td_node_api.napi_set_named_property(env, exports, "CodeEngine", class) == napi_ok;
}
