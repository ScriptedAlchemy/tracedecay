// The CodeEngine class, catalog and CHECKOUT_SOURCE_INPUTS. A method copies its
// arguments on the JavaScript thread, admits one job and queues it. Blood owns
// the engine, the job and its settlement. Arguments are read in a fixed order,
// because getters can observe it and the first bad argument decides the error.
#include "requests.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

enum { MAX_PATH_BYTES = 4096, MAX_NAME_BYTES = 1536 };
// Numbered by requests.blood, engine.blood and lifecycle.blood.
enum Rule { PROJECT_ID = 1, WORKTREE_ID, COMMIT_ID, LOGICAL_PATH };
enum { READ = 1, INDEX, DISCOVER, OUTLINE };
enum { CANCEL, CLOSE, FINALIZE };
enum { FINISHED = 1, REFUSED = 4 };

typedef struct Job Job;
typedef struct {
  const char *name;
  bool (*read)(Job *);
  EngineEntry *entry;
  uint32_t operation;
} Method;

struct Job {
  TdCall call;
  const Method *method;
  napi_value *arguments;
  // The lifecycle handle, then what its admission granted.
  uint64_t owner, engine, control;
  engine_EngineRequest request;
  uint32_t status;
  uint64_t answer;
};

// The process handle that spans log to, or 0 with timings off.
static uint64_t telemetry;

void td_open_telemetry(void) {
  const char *setting = getenv("TRACEDECAY_SPAN_TIMINGS");
  bool ready = td_telemetry_open((const uint8_t *)setting, setting ? strlen(setting) : 0, &telemetry);
  int32_t trap = blood_last_trap_code();
  if (!ready || trap) fprintf(stderr, "ERROR telemetry: span timings stay off (telemetry refused, trap %d)\n", trap);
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

// A text that Blood holds to a rule. A refusal comes as a tape and is thrown.
static bool ruled_text(TdCall *call, napi_value value, enum Rule rule, engine_ReportText *out) {
  if (!td_bounded_text(call, value, MAX_PATH_BYTES, out)) return false;
  napi_value error;
  uint64_t refusal = 0;
  bool accepted = td_admit_text(rule, (const uint8_t *)out->address, out->length, &refusal);
  if (!td_blood_ok(&call->failure)) return false;
  if (!accepted && settle(call->env, REFUSED, refusal, &error, &call->failure)) td_node_api.napi_throw(call->env, error);
  td_release_answer(refusal);
  return accepted;
}

static bool line_ranges(Job *job, napi_value array) {
  TdCall *call = &job->call;
  engine_EngineRequest *request = &job->request;
  uint32_t count;
  Lines *ranges = td_rows(call, array, NULL, sizeof *ranges, &count);
  if (!ranges) return false;
  for (uint32_t i = 0; i < count; i++) {
    napi_value row, start, end;
    if (!td_element(call, array, i, &row) || !td_field(call, row, "start", false, &start) ||
        !td_number(call, start, "LineRange.start", &ranges[i].start) || !td_field(call, row, "end", false, &end) ||
        !td_number(call, end, "LineRange.end", &ranges[i].end)) return false;
  }
  request->ranges = (uint64_t)ranges;
  request->range_count = count;
  return true;
}

static bool text_list(Job *job, napi_value array, uint64_t *rows, uint64_t *length) {
  uint32_t count;
  engine_ReportText *texts = td_texts(&job->call, array, NULL, &count);
  if (!texts) return false;
  *rows = (uint64_t)texts;
  *length = count;
  return true;
}

// Paths, or the words and names of a page.
static bool other_texts(Job *job, napi_value array) {
  return text_list(job, array, &job->request.others, &job->request.other_count);
}

// Lists of texts. A list has the layout of a text.
static bool text_lists(Job *job, napi_value array) {
  TdCall *call = &job->call;
  uint32_t count;
  engine_ReportText *lists = td_rows(call, array, NULL, sizeof *lists, &count);
  if (!lists) return false;
  for (uint32_t i = 0; i < count; i++) {
    napi_value list;
    if (!td_element(call, array, i, &list) || !text_list(job, list, &lists[i].address, &lists[i].length)) return false;
  }
  job->request.others = (uint64_t)lists;
  job->request.other_count = count;
  return true;
}

static bool hosted_sources(Job *job, napi_value array) {
  TdCall *call = &job->call;
  uint32_t count;
  HostedSource *sources = td_rows(call, array, NULL, sizeof *sources, &count);
  if (!sources) return false;
  for (uint32_t i = 0; i < count; i++) {
    napi_value row;
    TdSource source = {0};
    if (!td_element(call, array, i, &row) || !td_checkout_source(call, row, &source)) return false;
    sources[i] = (HostedSource){source.path, source.bytes};
  }
  job->request.hosted = (uint64_t)sources;
  job->request.hosted_count = count;
  return true;
}

// A null handle is an absent part.
static bool selector(Job *job, napi_value path, napi_value name, engine_RequestSelector *out) {
  return (!path || ruled_text(&job->call, path, LOGICAL_PATH, &out->path)) &&
         (!name || td_bounded_text(&job->call, name, MAX_NAME_BYTES, &out->name));
}

static bool line_property(Job *job, napi_value object, engine_RequestSelector *out) {
  napi_value line;
  if (!td_property(&job->call, object, "line", napi_number, true, &line)) return false;
  return !line || (out->has_line = td_number(&job->call, line, NULL, &out->line));
}

static bool ranges_property(Job *job, napi_value filter) {
  TdCall *call = &job->call;
  napi_value ranges;
  bool is_array;
  if (!td_field(call, filter, "ranges", true, &ranges)) return false;
  if (!(ranges = td_given(call, ranges))) return true;
  if (td_node_api.napi_is_array(call->env, ranges, &is_array) != napi_ok || !is_array)
    return td_mismatch(call, "ranges", napi_object, true, ranges);
  return line_ranges(job, ranges);
}

static bool target_property(Job *job, napi_value filter) {
  TdCall *call = &job->call;
  engine_RequestSelector *target = &job->request.target;
  napi_value to, path, name;
  if (!td_property(call, filter, "to", napi_object, true, &to)) return false;
  return !to || (td_property(call, to, "path", napi_string, true, &path) &&
                 td_property(call, to, "name", napi_string, true, &name) && line_property(job, to, target) &&
                 selector(job, path, name, target) && (job->request.has_target = true));
}

static bool flag_property(Job *job, napi_value object, const char *name, bool *out) {
  napi_value flag;
  return td_property(&job->call, object, name, napi_boolean, true, &flag) &&
         (!flag || td_flag(&job->call, flag, NULL, out));
}

static bool operation(Job *job, napi_value value) {
  // In the order query.blood numbers them.
  static const char *const names[] = {"status",     "symbols", "callers", "callees",  "references",
                                      "impact",     "tests",   "affected", "path"};
  engine_ReportText name;
  if (!td_bounded_text(&job->call, value, 16, &name)) return false;
  for (uint32_t i = 0; i < sizeof names / sizeof *names; i++) {
    if (strlen(names[i]) == name.length && !memcmp(names[i], (const char *)name.address, name.length)) {
      job->request.operation = i + 1;
      return true;
    }
  }
  return td_fail(&job->call.failure, TD_INVALID, "unsupported project-code selection");
}

static bool query(Job *job, napi_value name_of_operation, napi_value path, napi_value name, napi_value filter) {
  TdCall *call = &job->call;
  path = td_given(call, path);
  name = td_given(call, name);
  filter = td_given(call, filter);
  if (!operation(job, name_of_operation) || !selector(job, path, name, &job->request.source) ||
      (filter && !(line_property(job, filter, &job->request.source) && ranges_property(job, filter) &&
                   target_property(job, filter) && flag_property(job, filter, "member", &job->request.member)))) return false;
  bool valid = td_admit_query(&job->request);
  return td_blood_ok(&call->failure) &&
         (valid || td_fail(&call->failure, TD_INVALID, "invalid bounded project-code selector"));
}

static bool admit(uint64_t owner, bool sample, uint64_t *engine, uint64_t *control, TdFailure *failure) {
  uint32_t status = td_admit_job(owner, sample, engine, control);
  if (!td_blood_ok(failure)) return false;
  switch (status) {
    case 1: return true;
    case 2: return td_fail(failure, TD_GENERIC, "code engine already has an in-flight job");
    case 3: return td_fail(failure, "Closing", "code engine is closed");
    case 4: return td_fail(failure, TD_GENERIC, "cannot allocate Blood job control");
    default: return td_fail(failure, TD_GENERIC, "invalid Blood job admission");
  }
}

static bool begin(Job *job) { return admit(job->owner, false, &job->engine, &job->control, &job->call.failure); }

static bool commit(Job *job, napi_value value) {
  return !(value = td_given(&job->call, value)) || ruled_text(&job->call, value, COMMIT_ID, &job->request.commit);
}

static bool sources(Job *job, napi_value files, uint32_t fresh, napi_value retained, uint32_t reused) {
  return (job->request.files = td_node_sources(&job->call, files, fresh, retained, reused, false)) != 0;
}

static bool length(Job *job, uint32_t argument, uint32_t *out) {
  return td_array_length(&job->call, job->arguments[argument], NULL, out);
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

static bool read_names(Job *job) {
  napi_value review = td_given(&job->call, job->arguments[1]);
  uint32_t fresh;
  return length(job, 0, &fresh) && (!review || td_flag(&job->call, review, NULL, &job->request.resolve)) && begin(job) && sources(job, job->arguments[0], fresh, NULL, 0);
}

static bool read_outline(Job *job) {
  napi_value retained = td_given(&job->call, job->arguments[1]);
  uint32_t fresh, reused = 0;
  return length(job, 0, &fresh) && (!retained || length(job, 1, &reused)) && begin(job) &&
         commit(job, job->arguments[2]) && sources(job, job->arguments[0], fresh, retained, reused);
}

static bool read_impact(Job *job) {
  napi_value name = td_given(&job->call, job->arguments[1]);
  return begin(job) && ruled_text(&job->call, job->arguments[0], LOGICAL_PATH, &job->request.source.path) &&
         (!name || td_bounded_text(&job->call, name, MAX_PATH_BYTES, &job->request.source.name));
}

static bool read_facts(Job *job) {
  napi_value resolve = td_given(&job->call, job->arguments[0]);
  return (!resolve || td_flag(&job->call, resolve, NULL, &job->request.resolve)) && begin(job);
}

static bool number_property(Job *job, napi_value object, const char *name, bool optional, uint32_t *out) {
  napi_value number;
  return td_property(&job->call, object, name, napi_number, optional, &number) &&
         (!number || td_number(&job->call, number, NULL, out));
}

// How the host shows an answer: with identities or without, and the frame that
// its own part and the answer have to share.
static bool shown(Job *job, napi_value options) {
  engine_EngineRequest *request = &job->request;
  napi_value frame;
  if (!(options = td_given(&job->call, options))) return true;
  return flag_property(job, options, "identity", &request->identity) &&
         flag_property(job, options, "omitted", &request->omitted) &&
         td_property(&job->call, options, "frame", napi_object, true, &frame) &&
         (!frame || (number_property(job, frame, "bytes", false, &request->frame) &&
                     number_property(job, frame, "host", false, &request->host) &&
                     number_property(job, frame, "notes", true, &request->notes) &&
                     number_property(job, frame, "spare", true, &request->spare)));
}

static bool path_marks(Job *job, napi_value array, const char *name) {
  TdCall *call = &job->call;
  uint32_t count;
  PathMark *rows = td_rows(call, array, NULL, sizeof *rows, &count);
  if (!rows) return false;
  for (uint32_t i = 0; i < count; i++) {
    napi_value row, path;
    if (!td_element(call, array, i, &row) || !td_property(call, row, "path", napi_string, false, &path) ||
        !ruled_text(call, path, LOGICAL_PATH, &rows[i].path) || !number_property(job, row, name, false, &rows[i].mark))
      return false;
  }
  job->request.marks = (uint64_t)rows;
  job->request.mark_count = count;
  return true;
}

static bool page(Job *job, napi_value limit, napi_value options, bool words) {
  TdCall *call = &job->call;
  if (!td_number(call, limit, NULL, &job->request.limit) || !shown(job, options)) return false;
  bool valid = td_admit_page(&job->request, words);
  return td_blood_ok(&call->failure) && (valid || td_fail(&call->failure, TD_INVALID, "invalid bounded page"));
}

static bool subject(Job *job, napi_value path) {
  return ruled_text(&job->call, path, LOGICAL_PATH, &job->request.source.path);
}

static bool read_search(Job *job) {
  napi_value *arguments = job->arguments;
  return other_texts(job, arguments[0]) && path_marks(job, arguments[2], "tier") &&
         page(job, arguments[1], arguments[3], true) && begin(job);
}

static bool read_dependencies(Job *job) {
  napi_value *arguments = job->arguments;
  engine_ReportText direction;
  if (!subject(job, arguments[0]) || !td_bounded_text(&job->call, arguments[1], 16, &direction)) return false;
  job->request.incoming = direction.length == 11 && !memcmp((const char *)direction.address, "imported-by", 11);
  if (!job->request.incoming && (direction.length != 7 || memcmp((const char *)direction.address, "imports", 7)))
    return td_fail(&job->call.failure, TD_INVALID, "unsupported dependency direction");
  return page(job, arguments[2], arguments[3], false) && begin(job);
}

static bool read_unused(Job *job) {
  napi_value *arguments = job->arguments;
  return text_lists(job, arguments[0]) && page(job, arguments[1], arguments[2], false) && begin(job);
}

static bool read_map(Job *job) {
  TdCall *call = &job->call;
  engine_EngineRequest *request = &job->request;
  napi_value *arguments = job->arguments, names = td_given(call, arguments[3]);
  return td_bounded_text(call, arguments[0], MAX_NAME_BYTES, &request->fingerprint) &&
         text_list(job, arguments[1], &request->paths, &request->path_count) &&
         text_list(job, arguments[2], &request->streets, &request->street_count) &&
         (!names || other_texts(job, names)) && shown(job, arguments[4]) && begin(job);
}

static bool read_places(Job *job) {
  napi_value path = td_given(&job->call, job->arguments[0]), text = td_given(&job->call, job->arguments[1]);
  if (path && !subject(job, path)) return false;
  if (text) {
    engine_ReportText *row = td_keep(&job->call, 1, sizeof *row);
    if (!row || !td_bounded_text(&job->call, text, MAX_NAME_BYTES, row)) return false;
    job->request.others = (uint64_t)row;
    job->request.other_count = 1;
  }
  return begin(job);
}

static bool read_leads(Job *job) {
  napi_value name = td_given(&job->call, job->arguments[1]);
  return text_lists(job, job->arguments[0]) &&
         (!name || td_bounded_text(&job->call, name, MAX_NAME_BYTES, &job->request.source.name)) && begin(job);
}

static bool read_users(Job *job) { return text_lists(job, job->arguments[0]) && begin(job); }

static bool read_loaders(Job *job) {
  return text_lists(job, job->arguments[0]) && td_flag(&job->call, job->arguments[1], NULL, &job->request.omitted) &&
         begin(job);
}

static bool read_marks(Job *job) {
  napi_value *arguments = job->arguments;
  return subject(job, arguments[0]) && td_bounded_text(&job->call, arguments[1], MAX_NAME_BYTES, &job->request.source.name) &&
         td_number(&job->call, arguments[2], NULL, &job->request.source.line) && begin(job);
}

static bool read_syntax(Job *job) {
  return ruled_text(&job->call, job->arguments[0], LOGICAL_PATH, &job->request.source.path) && begin(job);
}

static bool read_room_program(Job *job) {
  napi_value path = td_given(&job->call, job->arguments[0]);
  return (!path || subject(job, path)) && begin(job);
}

static bool read_program(Job *job) {
  TdCall *call = &job->call;
  napi_value entry = td_given(call, job->arguments[1]), names = td_given(call, job->arguments[2]);
  uint32_t count;
  return length(job, 0, &count) && (!entry || ruled_text(call, entry, LOGICAL_PATH, &job->request.source.path)) &&
         (!names || td_flag(call, names, NULL, &job->request.resolve)) && begin(job) &&
         (job->request.files = td_node_sources(call, job->arguments[0], count, NULL, 0, true)) != 0;
}

static bool read_shapes(Job *job) {
  uint32_t count;
  return length(job, 0, &count) && begin(job) &&
         (job->request.files = td_node_sources(&job->call, job->arguments[0], count, NULL, 0, true)) != 0;
}

static bool read_query(Job *job) {
  napi_value *arguments = job->arguments;
  return td_number(&job->call, arguments[1], NULL, &job->request.limit) &&
         td_number(&job->call, arguments[2], NULL, &job->request.depth) &&
         query(job, arguments[0], arguments[3], arguments[4], arguments[5]) && shown(job, arguments[6]) && begin(job);
}

static bool read_account(Job *job) {
  TdCall *call = &job->call;
  napi_value *arguments = job->arguments, hosted;
  uint32_t count;
  job->request.limit = 1;
  return td_number(call, arguments[1], NULL, &job->request.depth) && length(job, 2, &count) &&
         td_text(call, arguments[3], NULL, &job->request.root) && other_texts(job, arguments[4]) &&
         (!(hosted = td_given(call, arguments[8])) || hosted_sources(job, hosted)) &&
         query(job, arguments[0], arguments[5], arguments[6], arguments[7]) && begin(job) &&
         sources(job, arguments[2], count, NULL, 0);
}

static void run(void *data) {
  Job *job = data;
  job->status = td_execute(job->engine, job->method->operation, td_available_processors(), (uint64_t)job->method->entry,
                           &job->request, job->control, telemetry, &job->answer);
  if (!job->status) td_blood_ok(&job->call.failure);
}

static uint32_t convert(napi_env env, void *data, napi_value *out) {
  Job *job = data;
  TdFailure *failure = &job->call.failure;
  uint32_t settled = failure->code ? 0 : settle(env, job->status, job->answer, out, failure);
  if (settled) return settled;
  *out = td_node_error(env, failure->code, failure->reason);
  return 2;
}

static void retire(void *data) {
  Job *job = data;
  td_release_answer(job->answer);
  td_release_inputs(job->request.files);
  if (job->control) td_retire_job(job->owner);
  td_forget(&job->call);
  free(job);
}

static const napi_type_tag engine_tag = {0x5f0c8d1b7be94c0dULL, 0x9ad2f6a35e47bb12ULL};

static uint64_t receiver(napi_env env, napi_callback_info info, size_t count, napi_value *arguments, void **data) {
  void *owner = td_receiver(env, info, &engine_tag, count, arguments, data);
  if (!owner) td_throw(env, TD_INVALID, "Failed to unwrap exclusive reference of `CodeEngine` type from napi value");
  return (uint64_t)owner;
}

static napi_value start(napi_env env, napi_callback_info info) {
  static const TdTask task = {"TraceDecay task", run, convert, retire};
  napi_value arguments[9], promise;
  void *method;
  uint64_t owner = receiver(env, info, sizeof arguments / sizeof *arguments, arguments, &method);
  if (!owner) return NULL;
  Job *job = calloc(1, sizeof *job);
  if (!job) return td_throw(env, TD_GENERIC, "cannot allocate code engine job");
  *job = (Job){.call = {.env = env}, .method = method, .arguments = arguments, .owner = owner};
  if (job->method->read(job) && td_node_queue(&job->call, &task, job, &promise)) return promise;
  td_throw(env, job->call.failure.code, job->call.failure.reason);
  retire(job);
  return NULL;
}

static napi_value sample(napi_env env, napi_callback_info info) {
  void *data;
  uint64_t owner = receiver(env, info, 0, NULL, &data), engine = 0, control = 0;
  if (!owner) return NULL;
  bool beginning = data != NULL;
  TdFailure failure = {0};
  if (admit(owner, true, &engine, &control, &failure)) {
    bool moved = td_sample(engine, beginning);
    if (td_blood_ok(&failure) && !moved)
      td_fail(&failure, TD_GENERIC, beginning ? "expected a retained generation" : "no active sample");
  }
  return failure.code ? td_throw(env, failure.code, failure.reason) : NULL;
}

static napi_value interrupt(napi_env env, napi_callback_info info) {
  void *data;
  uint64_t owner = receiver(env, info, 0, NULL, &data);
  if (!owner) return NULL;
  uint32_t action = (uint32_t)(uintptr_t)data;
  TdFailure failure = {0};
  napi_value accepted = NULL;
  uint32_t status = td_signal_job(owner, action);
  if (td_blood_ok(&failure) && status != 1 && status != 2) td_fail(&failure, TD_GENERIC, "invalid Blood job signal");
  if (!failure.code && action == CANCEL)
    td_node_ok(td_node_api.napi_get_boolean(env, status == 1, &accepted), &failure,
               "Failed to convert rust type `bool` into napi value");
  return failure.code ? td_throw(env, failure.code, failure.reason) : accepted;
}

static void finalize(napi_env env, void *data, void *hint) {
  (void)env;
  (void)hint;
  td_signal_job((uint64_t)data, FINALIZE);
}

static bool open_engine(TdCall *call, napi_callback_info info, napi_value *self) {
  napi_env env = call->env;
  TdFailure *failure = &call->failure;
  napi_value arguments[2];
  size_t count = 2;
  engine_ReportText project, worktree;
  uint64_t owner = 0;
  if (!td_node_ok(td_node_api.napi_get_cb_info(env, info, &count, arguments, self, NULL), failure,
                  "Failed to initialize napi function call.") ||
      !ruled_text(call, arguments[0], PROJECT_ID, &project) ||
      !ruled_text(call, arguments[1], WORKTREE_ID, &worktree)) return false;
  bool opened = td_open_engine((const uint8_t *)project.address, project.length, (const uint8_t *)worktree.address,
                               worktree.length, &owner);
  if (!td_blood_ok(failure)) return false;
  if (!opened) return td_fail(failure, TD_GENERIC, "cannot allocate Blood engine");
  napi_status status = td_node_api.napi_wrap(env, *self, (void *)owner, finalize, NULL, NULL);
  if (status != napi_ok) {
    td_signal_job(owner, FINALIZE);
    return td_node_ok(status, failure, "Failed to initialize class `CodeEngine`");
  }
  return td_node_ok(td_node_api.napi_type_tag_object(env, *self, &engine_tag), failure, "Failed to tag class `CodeEngine`");
}

static napi_value construct(napi_env env, napi_callback_info info) {
  TdCall call = {.env = env};
  napi_value self = NULL;
  if (!open_engine(&call, info, &self)) self = td_throw(env, call.failure.code, call.failure.reason);
  td_forget(&call);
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
  return settled ? NULL : td_throw(env, failure.code, failure.reason);
}

bool engine_host_register(napi_env env, napi_value exports) {
  static const Method account = {"account", read_account, td_job_account, READ},
                      candidates = {"unusedCandidates", begin, td_job_candidates, READ},
                      dependencies = {"dependencies", read_dependencies, td_job_dependencies, READ},
                      names = {"declarationNames", read_names, td_job_names, DISCOVER},
                      unused_exports = {"unusedExports", read_users, td_job_exports, DISCOVER},
                      facts = {"facts", read_facts, td_job_facts, READ},
                      impact = {"impact", read_impact, td_job_impact, READ},
                      imports = {"importTargets", read_users, td_job_import_targets, DISCOVER},
                      index = {"index", read_index, td_job_index, INDEX},
                      index_retained = {"indexRetained", read_index_retained, td_job_index, INDEX},
                      leads = {"leads", read_leads, td_job_leads, DISCOVER},
                      loaders = {"loaders", read_loaders, td_job_loaders, DISCOVER},
                      map = {"map", read_map, td_job_map, READ},
                      marks = {"marks", read_marks, td_job_marks, READ},
                      outline = {"outline", read_outline, td_job_outline, OUTLINE},
                      places = {"places", read_places, td_job_places, READ},
                      program = {"program", read_program, td_job_program, DISCOVER},
                      reached = {"reached", read_query, td_job_reached, READ},
                      room_program = {"roomProgram", read_room_program, td_job_room_program, READ},
                      search = {"search", read_search, td_job_search, READ},
                      shapes = {"shapes", read_shapes, td_job_shapes, DISCOVER},
                      select = {"selectProjectCodeV1", read_query, td_job_select, READ},
                      syntax = {"syntax", read_syntax, td_job_syntax, READ},
                      users = {"users", read_users, td_job_users, DISCOVER},
                      unused = {"unused", read_unused, td_job_unused, READ};
#define PROPERTY(key, call, value) \
  {.utf8name = key, .method = call, .attributes = napi_default_jsproperty, .data = (void *)(value)}
#define JOB(row) PROPERTY(row.name, start, &row)
  napi_property_descriptor methods[] = {
      JOB(account), PROPERTY("beginSample", sample, 1), PROPERTY("cancel", interrupt, CANCEL),
      PROPERTY("close", interrupt, CLOSE), JOB(names), JOB(dependencies), PROPERTY("endSample", sample, 0),
      JOB(facts), JOB(impact), JOB(imports), JOB(index), JOB(index_retained), JOB(leads), JOB(loaders), JOB(map),
      JOB(marks), JOB(outline), JOB(places), JOB(program), JOB(reached), JOB(room_program), JOB(search), JOB(select), JOB(shapes),
      JOB(syntax), JOB(unused), JOB(candidates), JOB(unused_exports), JOB(users),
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
