// Node-API host for rankBatch. Blood owns the inputs, admission, cancellation
// and scoring. This file converts JavaScript values, runs the batch on Node's
// worker pool and settles the promise.

#include "node_api_internal.h"
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>

extern bool td_rank_acquire(uint64_t outstanding, uint64_t load, uint64_t cas);
extern bool td_rank_release(uint64_t outstanding, uint64_t load, uint64_t cas);
extern uint32_t td_rank_inputs_open(uint32_t candidates, double now, uint64_t *inputs);
extern uint32_t td_rank_inputs_entities(uint64_t inputs, uint64_t count);
extern uint32_t td_rank_inputs_fits(uint64_t inputs, uint64_t length);
extern uint32_t td_rank_inputs_text(uint64_t inputs, const uint8_t *text, size_t length);
extern uint32_t td_rank_inputs_number(uint64_t inputs, uint32_t field, double value);
extern uint32_t td_rank_inputs_commit(uint64_t inputs);
extern uint32_t td_rank_inputs_run(uint64_t inputs, uint64_t context, uint64_t check, double *scores,
                                   size_t scores_length, uint32_t *millionths, size_t millionths_length);
extern bool td_rank_inputs_close(uint64_t inputs);
extern uint32_t td_control_cancel(uint64_t control, uint64_t load, uint64_t cas);
extern uint32_t td_job_checkpoint(uint64_t control, uint64_t load);
extern uint32_t td_finish_ranking(uint64_t control, uint64_t load, uint64_t cas);

static const char CANCELLED[] = "Cancelled";

typedef struct {
  // The worker writes the failure before Node calls convert.
  TdCall call;
  uint64_t inputs;
  uint64_t control;
  bool admitted;
  bool ran;
  uint32_t count;
  double *scores;
  uint32_t *millionths;
  // An abort listener cannot throw into the batch. It publishes its failure
  // by setting faulted last.
  TdFailure fault;
  atomic_bool faulted;
  napi_async_work work;
  napi_ref signal;
  napi_ref listener;
  // The call and its abort listener. Both release on the JavaScript thread.
  uint32_t owners;
} Job;

static bool accepted(Job *job, uint32_t status) {
  TdFailure *failure = &job->call.failure;
  if (!td_blood_ok(failure)) return false;
  switch (status) {
    case 1: return true;
    case 2: return td_fail(failure, TD_GENERIC, "cannot allocate Blood ranking inputs");
    case 3: return td_fail(failure, TD_INVALID, "invalid memory ranking batch");
    case 4: return td_fail(failure, TD_INVALID, "too many memory ranking entities");
    case 5: return td_fail(failure, TD_INVALID, "string exceeds its UTF-8 byte limit");
    default: return td_fail(failure, TD_GENERIC, "invalid Blood ranking input state");
  }
}

static bool check_fault(Job *job) {
  if (!atomic_load(&job->faulted)) return true;
  job->call.failure = job->fault;
  return false;
}

static bool unstopped(Job *job, uint32_t status, const char *invalid) {
  TdFailure *failure = &job->call.failure;
  switch (status) {
    case 1: return true;
    case 2: return td_fail(failure, CANCELLED, "code engine job was cancelled");
    case 3: return td_fail(failure, TD_GENERIC, "code engine job exceeded its 30 second work budget");
    default: return td_fail(failure, TD_GENERIC, "%s", invalid);
  }
}

// Whether the batch goes on. Blood asks between its steps.
static uint32_t checkpoint(uint64_t context) {
  Job *job = (Job *)context;
  if (!check_fault(job)) return false;
  uint32_t status = td_job_checkpoint(job->control, (uint64_t)td_load_byte);
  return td_blood_ok(&job->call.failure) && unstopped(job, status, "invalid Blood job state");
}

static bool claim(Job *job) {
  uint32_t status = td_finish_ranking(job->control, (uint64_t)td_load_byte, (uint64_t)td_exchange_byte);
  return td_blood_ok(&job->call.failure) && check_fault(job) &&
         unstopped(job, status, "invalid Blood ranking settlement");
}

static bool cancel(Job *job, TdFailure *failure) {
  uint32_t status = td_control_cancel(job->control, (uint64_t)td_load_byte, (uint64_t)td_exchange_byte);
  if (!td_blood_ok(failure)) return false;
  return status == 1 || status == 2 || td_fail(failure, TD_GENERIC, "invalid Blood job transition");
}

// Blood counts the outstanding batches of all environments in this byte.
static _Atomic uint8_t outstanding;

static bool acquire(Job *job) {
  TdFailure *failure = &job->call.failure;
  job->admitted = td_rank_acquire((uint64_t)&outstanding, (uint64_t)td_load_byte, (uint64_t)td_exchange_byte);
  return td_blood_ok(failure) &&
         (job->admitted || td_fail(failure, "QueueFull", "memory ranking capacity reached"));
}

static void drop(napi_env env, void *data, void *hint) {
  (void)env;
  (void)hint;
  Job *job = data;
  if (--job->owners == 0) free(job);
}

// The error that the call reports. addEventListener may register the listener
// before throwing, so the original exception is taken before the cleanup calls
// JavaScript again.
static napi_value unlisten(Job *job, napi_value original) {
  napi_env env = job->call.env;
  if (job->signal && job->listener) {
    napi_value signal, remove, ignored, arguments[2];
    napi_status status = td_node_api.napi_get_reference_value(env, job->signal, &signal);
    if (status == napi_ok) status = td_node_api.napi_get_reference_value(env, job->listener, &arguments[1]);
    if (status == napi_ok) status = td_node_api.napi_get_named_property(env, signal, "removeEventListener", &remove);
    if (status == napi_ok) status = td_node_api.napi_create_string_utf8(env, "abort", NAPI_AUTO_LENGTH, &arguments[0]);
    if (status == napi_ok) status = td_node_api.napi_call_function(env, signal, remove, 2, arguments, &ignored);
    TdFailure failure = {0};
    if (!td_node_ok(status, &failure, "cannot remove memory ranking abort listener")) {
      napi_value cleanup = td_node_error(env, failure.code, failure.reason);
      if (!original) original = cleanup;
    }
  }
  if (job->signal) td_node_api.napi_delete_reference(env, job->signal);
  if (job->listener) td_node_api.napi_delete_reference(env, job->listener);
  return original;
}

static void close_inputs(Job *job) {
  if (job->inputs) td_rank_inputs_close(job->inputs);
  job->inputs = 0;
}

static void release(void *data) {
  Job *job = data;
  close_inputs(job);
  td_control_close(job->control);
  if (job->admitted) td_rank_release((uint64_t)&outstanding, (uint64_t)td_load_byte, (uint64_t)td_exchange_byte);
  td_forget(&job->call);
  // A listener that could not be removed may still run against this job.
  job->work = NULL;
  job->control = 0;
  drop(NULL, job, NULL);
}

static napi_value on_abort(napi_env env, napi_callback_info info) {
  void *data;
  if (td_node_api.napi_get_cb_info(env, info, NULL, NULL, NULL, &data) != napi_ok) return NULL;
  Job *job = data;
  if (!job->control) return NULL;
  if (!atomic_load(&job->faulted) && !cancel(job, &job->fault)) atomic_store(&job->faulted, true);
  // Refused once the worker has started. The next checkpoint stops it.
  if (job->work) td_node_api.napi_cancel_async_work(env, job->work);
  return NULL;
}

static bool add_text(Job *job, napi_value value) {
  napi_env env = job->call.env;
  TdFailure *failure = &job->call.failure;
  size_t length;
  if (!td_node_ok(td_node_api.napi_get_value_string_utf8(env, value, NULL, 0, &length), failure, "") ||
      !accepted(job, td_rank_inputs_fits(job->inputs, length))) return false;
  char *text = malloc(length + 1);
  if (!text) return td_fail(failure, TD_GENERIC, "cannot allocate memory ranking text");
  bool added = td_node_ok(td_node_api.napi_get_value_string_utf8(env, value, text, length + 1, &length), failure, "") &&
               accepted(job, td_rank_inputs_text(job->inputs, (const uint8_t *)text, length));
  free(text);
  return added;
}

static bool add_record(Job *job, napi_value content, napi_value entities, uint32_t count) {
  if (!accepted(job, td_rank_inputs_entities(job->inputs, count)) || !add_text(job, content)) return false;
  for (uint32_t i = 0; i < count; i++) {
    napi_value entity;
    if (!td_element(&job->call, entities, i, &entity) || !add_text(job, entity)) return false;
  }
  return true;
}

// Declared in the order Blood numbers its fields.
enum Number { RETRIEVAL_COUNT, FTS, JACCARD, TRUST, UPDATED_AT };

static bool add_number(Job *job, napi_value row, enum Number field) {
  static const char *const names[] = {"retrievalCount", "fts", "jaccard", "trust", "updatedAt"};
  TdFailure *failure = &job->call.failure;
  napi_value value;
  double number;
  if (!td_property(&job->call, row, names[field], napi_number, false, &value) ||
      !td_node_ok(td_node_api.napi_get_value_double(job->call.env, value, &number), failure, "")) return false;
  uint32_t status = td_rank_inputs_number(job->inputs, field, number);
  if (!td_blood_ok(failure)) return false;
  switch (status) {
    case 6: return td_fail(failure, TD_INVALID, "%s must be finite", names[field]);
    case 7: return td_fail(failure, TD_INVALID, "retrievalCount must be a nonnegative safe integer");
    default: return accepted(job, status);
  }
}

static bool add_candidate(Job *job, napi_value row) {
  napi_env env = job->call.env;
  TdFailure *failure = &job->call.failure;
  napi_value content, entities;
  bool is_array;
  uint32_t count;
  // A bad count must be refused before the content is read.
  if (!add_number(job, row, RETRIEVAL_COUNT) ||
      !td_property(&job->call, row, "content", napi_string, false, &content) ||
      !td_node_ok(td_node_api.napi_get_named_property(env, row, "entities", &entities), failure,
                  "get_named_property error") ||
      !td_node_ok(td_node_api.napi_is_array(env, entities, &is_array), failure, "")) return false;
  if (!is_array) return td_fail(failure, TD_INVALID, "Object property 'entities' type mismatch. Expected an array");
  if (!td_array_length(&job->call, entities, NULL, &count) || !add_record(job, content, entities, count)) return false;
  for (enum Number field = FTS; field <= UPDATED_AT; field++) {
    if (!add_number(job, row, field)) return false;
  }
  return accepted(job, td_rank_inputs_commit(job->inputs));
}

static bool listen(Job *job, napi_value signal) {
  static const char reason[] = "cannot listen for memory ranking cancellation";
  napi_env env = job->call.env;
  TdFailure *failure = &job->call.failure;
  napi_value aborted, add, ignored, arguments[2];
  napi_valuetype type;
  bool already;
  if (!td_property(&job->call, signal, "aborted", napi_boolean, false, &aborted) ||
      !td_node_ok(td_node_api.napi_get_value_bool(env, aborted, &already), failure, "")) return false;
  // Node does not deliver an abort event to listeners attached after cancellation.
  if (already) return cancel(job, failure);
  if (!td_node_ok(td_node_api.napi_get_named_property(env, signal, "addEventListener", &add), failure, reason) ||
      !td_node_ok(td_node_api.napi_typeof(env, add, &type), failure, reason)) return false;
  if (type != napi_function) return td_fail(failure, TD_INVALID, "Value is not an AbortSignal");
  if (!td_node_ok(td_node_api.napi_create_string_utf8(env, "abort", NAPI_AUTO_LENGTH, &arguments[0]), failure, reason) ||
      !td_node_ok(td_node_api.napi_create_function(env, "onabort", NAPI_AUTO_LENGTH, on_abort, job, &arguments[1]), failure,
                  reason) ||
      !td_node_ok(td_node_api.napi_add_finalizer(env, arguments[1], job, drop, NULL, NULL), failure, reason)) return false;
  job->owners++;
  return td_node_ok(td_node_api.napi_create_reference(env, signal, 1, &job->signal), failure, reason) &&
         td_node_ok(td_node_api.napi_create_reference(env, arguments[1], 1, &job->listener), failure, reason) &&
         td_node_ok(td_node_api.napi_call_function(env, signal, add, 2, arguments, &ignored), failure, reason);
}

static bool score(Job *job) {
  TdFailure *failure = &job->call.failure;
  size_t count = job->count;
  if (!checkpoint((uint64_t)job)) return false;
  job->scores = td_keep(&job->call, count * 5, sizeof *job->scores);
  job->millionths = td_keep(&job->call, count, sizeof *job->millionths);
  if (!job->scores || !job->millionths) return td_fail(failure, TD_GENERIC, "cannot allocate memory ranking results");
  uint32_t status = td_rank_inputs_run(job->inputs, (uint64_t)job, (uint64_t)checkpoint, job->scores, count * 5,
                                       job->millionths, count);
  if (!td_blood_ok(failure)) return false;
  switch (status) {
    case 1: return true;
    case 2:
      // The checkpoint records its own trap or interruption before the outer
      // Blood call can clear the thread's last-trap slot.
      return failure->code ? false : td_fail(failure, TD_GENERIC, "Blood ranking batch was interrupted");
    case 3: return td_fail(failure, TD_INVALID, "invalid memory ranking batch");
    default: return td_fail(failure, TD_GENERIC, "Blood ranking batch failed");
  }
}

static void run(void *data) {
  Job *job = data;
  job->ran = true;
  score(job);
  close_inputs(job);
}

static bool evidence(Job *job, napi_value *rows) {
  static const char *const names[] = {"rawCosine", "holographic", "decay", "reinforcement", "score"};
  napi_env env = job->call.env;
  napi_status status = td_node_api.napi_create_array_with_length(env, job->count, rows);
  for (uint32_t i = 0; status == napi_ok && i < job->count; i++) {
    napi_value row, value;
    status = td_node_api.napi_create_object(env, &row);
    for (size_t k = 0; status == napi_ok && k < 5; k++) {
      status = td_node_api.napi_create_double(env, job->scores[i * 5 + k], &value);
      if (status == napi_ok) status = td_node_api.napi_set_named_property(env, row, names[k], value);
    }
    if (status == napi_ok) status = td_node_api.napi_create_uint32(env, job->millionths[i], &value);
    if (status == napi_ok) status = td_node_api.napi_set_named_property(env, row, "scoreMillionths", value);
    if (status == napi_ok) status = td_node_api.napi_set_element(env, *rows, i, row);
  }
  return td_node_ok(status, &job->call.failure, "cannot create memory ranking evidence");
}

static uint32_t convert(napi_env env, void *data, napi_value *out) {
  Job *job = data;
  TdFailure *failure = &job->call.failure;
  napi_value value = NULL, error = NULL, name;
  // An abort can take the batch out of the queue.
  if (!job->ran) td_fail(failure, CANCELLED, "AbortError");
  if (failure->code || !claim(job) || !evidence(job, &value)) error = td_node_error(env, failure->code, failure->reason);
  if (error && !job->ran && td_node_api.napi_create_string_utf8(env, "AbortError", NAPI_AUTO_LENGTH, &name) == napi_ok) {
    td_node_api.napi_set_named_property(env, error, "name", name);
  }
  error = unlisten(job, error);
  *out = error ? error : value;
  return error ? 2 : !failure->code;
}

static bool start(Job *job, napi_callback_info info, napi_value *promise) {
  static const TdTask task = {"rankBatch", run, convert, release};
  napi_env env = job->call.env;
  TdFailure *failure = &job->call.failure;
  napi_value arguments[5];
  size_t length = 5;
  uint32_t tokens;
  double now;
  napi_valuetype signal;
  if (!td_node_ok(td_node_api.napi_get_cb_info(env, info, &length, arguments, NULL, NULL), failure,
                  "Failed to initialize napi function call.") ||
      !td_array_length(&job->call, arguments[1], NULL, &tokens) ||
      !td_array_length(&job->call, arguments[2], NULL, &job->count)) return false;
  napi_status status = td_node_api.napi_get_value_double(env, arguments[3], &now);
  if (status != napi_ok) {
    char reason[96];
    snprintf(reason, sizeof reason, "Expected a numeric ranking timestamp, received %s",
             td_type_name(env, arguments[3]));
    return td_node_ok(status, failure, reason);
  }
  if (!td_node_ok(td_node_api.napi_typeof(env, arguments[4], &signal), failure, "") ||
      !accepted(job, td_rank_inputs_open(job->count, now, &job->inputs)) || !acquire(job) ||
      !add_record(job, arguments[0], arguments[1], tokens) ||
      !accepted(job, td_rank_inputs_commit(job->inputs))) return false;
  for (uint32_t i = 0; i < job->count; i++) {
    napi_value row;
    if (!td_element(&job->call, arguments[2], i, &row) || !add_candidate(job, row)) return false;
  }
  job->control = td_control_open();
  if (!td_blood_ok(failure)) return false;
  if (!job->control) return td_fail(failure, TD_GENERIC, "cannot allocate Blood job control");
  if (signal != napi_undefined && signal != napi_null && !listen(job, arguments[4])) return false;
  return (job->work = td_node_queue(&job->call, &task, job, promise)) != NULL;
}

static napi_value rank_batch(napi_env env, napi_callback_info info) {
  napi_value promise;
  Job *job = calloc(1, sizeof *job);
  if (!job) return td_throw(env, TD_GENERIC, "cannot allocate memory ranking batch");
  job->call.env = env;
  job->owners = 1;
  if (start(job, info, &promise)) return promise;
  napi_value error = unlisten(job, td_node_error(env, job->call.failure.code, job->call.failure.reason));
  release(job);
  if (error) td_node_api.napi_throw(env, error);
  return NULL;
}

bool rank_host_register(napi_env env, napi_value exports) {
  napi_value function;
  return td_node_api.napi_create_function(env, "rankBatch", NAPI_AUTO_LENGTH, rank_batch, NULL, &function) == napi_ok &&
         td_node_api.napi_set_named_property(env, exports, "rankBatch", function) == napi_ok;
}
