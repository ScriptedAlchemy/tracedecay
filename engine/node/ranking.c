// Node-API host for rankBatch. Blood owns the inputs, admission, cancellation
// and scoring. This file converts JavaScript values, runs the batch on Node's
// worker pool and settles the promise.

#ifndef _WIN32
#define _GNU_SOURCE
#endif

#include "node_api_internal.h"
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <intrin.h>
#else
#include <time.h>
#endif

// Blood's Windows IR mode emits no header. Compile the same declarations
// alongside the generated header on Unix so signature drift fails the build.
#ifndef _WIN32
#include "engine/blood/engine.h"
#endif
extern uint64_t td_rank_open(void);
extern void td_rank_close(uint64_t admission);
extern uint32_t td_rank_acquire(uint64_t admission, uint32_t candidates, uint64_t load, uint64_t cas);
extern uint32_t td_rank_release(uint64_t admission, uint64_t load, uint64_t cas);
extern uint32_t td_rank_inputs_open(uint32_t candidates, double now, uint64_t *inputs);
extern uint32_t td_rank_inputs_entities(uint64_t inputs, uint64_t count);
extern uint32_t td_rank_inputs_fits(uint64_t inputs, uint64_t length);
extern uint32_t td_rank_inputs_text(uint64_t inputs, const uint8_t *text, size_t length);
extern uint32_t td_rank_inputs_number(uint64_t inputs, uint32_t field, double value);
extern uint32_t td_rank_inputs_commit(uint64_t inputs);
extern uint32_t td_rank_inputs_run(uint64_t inputs, uint64_t context, uint64_t check, double *scores,
                                   size_t scores_length, uint32_t *millionths, size_t millionths_length);
extern bool td_rank_inputs_close(uint64_t inputs);
extern uint64_t td_control_open(void);
extern void td_control_close(uint64_t control);
extern uint32_t td_control_cancel(uint64_t control, uint64_t load, uint64_t cas);
extern uint32_t td_control_checkpoint(uint64_t control, uint64_t elapsed, uint64_t load);
extern uint32_t td_finish_ranking(uint64_t control, uint64_t load, uint64_t cas, uint64_t clock, uint64_t context);

static uint32_t load_byte(uint64_t address) {
#ifdef _WIN32
  return (uint8_t)_InterlockedCompareExchange8((volatile char *)address, 0, 0);
#else
  return __atomic_load_n((uint8_t *)address, __ATOMIC_ACQUIRE);
#endif
}

static uint32_t exchange_byte(uint64_t address, uint32_t expected, uint32_t desired) {
#ifdef _WIN32
  return (uint8_t)_InterlockedCompareExchange8((volatile char *)address, (char)desired, (char)expected) == expected;
#else
  uint8_t before = (uint8_t)expected;
  return __atomic_compare_exchange_n((uint8_t *)address, &before, (uint8_t)desired, false,
                                     __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE);
#endif
}

static uint64_t load_word(uint64_t address) {
#ifdef _WIN32
  return (uint64_t)_InterlockedCompareExchange64((volatile long long *)address, 0, 0);
#else
  return __atomic_load_n((uint64_t *)address, __ATOMIC_ACQUIRE);
#endif
}

static uint32_t exchange_word(uint64_t address, uint64_t expected, uint64_t desired) {
#ifdef _WIN32
  return (uint64_t)_InterlockedCompareExchange64((volatile long long *)address, (long long)desired,
                                                 (long long)expected) == expected;
#else
  return __atomic_compare_exchange_n((uint64_t *)address, &expected, desired, false,
                                     __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE);
#endif
}

static uint64_t monotonic_ns(void) {
#if defined(_WIN32)
  LARGE_INTEGER ticks, frequency;
  QueryPerformanceCounter(&ticks);
  QueryPerformanceFrequency(&frequency);
  uint64_t count = (uint64_t)ticks.QuadPart, hertz = (uint64_t)frequency.QuadPart;
  return count / hertz * 1000000000 + count % hertz * 1000000000 / hertz;
#elif defined(__APPLE__)
  return clock_gettime_nsec_np(CLOCK_UPTIME_RAW);
#else
  struct timespec time;
  clock_gettime(CLOCK_MONOTONIC, &time);
  return (uint64_t)time.tv_sec * 1000000000 + (uint64_t)time.tv_nsec;
#endif
}

static const char CANCELLED[] = "Cancelled";

typedef struct {
  uint64_t inputs;
  uint64_t control;
  uint64_t started;
  uint64_t admission;
  uint32_t count;
  double *scores;
  uint32_t *millionths;
  // The worker writes this before Node calls complete.
  TdFailure failure;
  // An abort listener cannot throw into the batch. It publishes its failure
  // by setting faulted last.
  TdFailure fault;
  uint8_t faulted;
  napi_deferred deferred;
  napi_async_work work;
  napi_ref signal;
  napi_ref listener;
  // The call and its abort listener. Both release on the JavaScript thread.
  uint32_t owners;
} Job;

static bool accepted(uint32_t status, TdFailure *failure) {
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

static uint64_t elapsed_ms(const Job *job) {
  return (monotonic_ns() - job->started) / 1000000;
}

static bool check_fault(Job *job, TdFailure *failure) {
  if (!load_byte((uint64_t)&job->faulted)) return true;
  *failure = job->fault;
  return false;
}

static bool stopped(uint32_t status, TdFailure *failure, const char *invalid) {
  switch (status) {
    case 1: return true;
    case 2: return td_fail(failure, CANCELLED, "code engine job was cancelled");
    case 3: return td_fail(failure, TD_GENERIC, "code engine job exceeded its 30 second work budget");
    default: return td_fail(failure, TD_GENERIC, "%s", invalid);
  }
}

static bool checkpoint(Job *job, TdFailure *failure) {
  if (!check_fault(job, failure)) return false;
  uint32_t status = td_control_checkpoint(job->control, elapsed_ms(job), (uint64_t)load_byte);
  return td_blood_ok(failure) && stopped(status, failure, "invalid Blood job state");
}

static uint32_t keep_ranking(uint64_t context) {
  Job *job = (Job *)context;
  return checkpoint(job, &job->failure);
}

// MAX tells Blood that the abort listener failed, which forbids publication.
static uint64_t settlement_clock(uint64_t context) {
  Job *job = (Job *)context;
  return load_byte((uint64_t)&job->faulted) ? UINT64_MAX : elapsed_ms(job);
}

static bool claim(Job *job, TdFailure *failure) {
  uint32_t status = td_finish_ranking(job->control, (uint64_t)load_byte, (uint64_t)exchange_byte,
                                      (uint64_t)settlement_clock, (uint64_t)job);
  return td_blood_ok(failure) && check_fault(job, failure) &&
         stopped(status, failure, "invalid Blood ranking settlement");
}

static bool cancel(Job *job, TdFailure *failure) {
  uint32_t status = td_control_cancel(job->control, (uint64_t)load_byte, (uint64_t)exchange_byte);
  if (!td_blood_ok(failure)) return false;
  return status == 1 || status == 2 || td_fail(failure, TD_GENERIC, "invalid Blood job transition");
}

// All environments share one counter until the process exits. The first call
// to publish its allocation wins.
static bool acquire(Job *job, TdFailure *failure) {
  static uint64_t shared;
  uint64_t admission = load_word((uint64_t)&shared);
  if (!admission) {
    uint64_t opened = td_rank_open();
    if (!td_blood_ok(failure)) return false;
    if (!opened) return td_fail(failure, TD_GENERIC, "cannot allocate Blood ranking admission");
    if (!exchange_word((uint64_t)&shared, 0, opened)) td_rank_close(opened);
    admission = load_word((uint64_t)&shared);
  }
  uint32_t status = td_rank_acquire(admission, job->count, (uint64_t)load_word, (uint64_t)exchange_word);
  if (!td_blood_ok(failure)) return false;
  switch (status) {
    case 1: job->admission = admission; return true;
    case 2: return td_fail(failure, "QueueFull", "memory ranking capacity reached");
    case 3: return td_fail(failure, TD_INVALID, "invalid memory ranking batch");
    default: return td_fail(failure, TD_GENERIC, "invalid Blood ranking admission");
  }
}

static napi_value take_error(napi_env env, const TdFailure *failure) {
  return td_node_error(env, failure->code, failure->reason);
}

static void drop(napi_env env, void *data, void *hint) {
  (void)env;
  (void)hint;
  Job *job = data;
  if (--job->owners == 0) free(job);
}

// addEventListener may register the listener before throwing. The caller
// takes the original exception first so cleanup can still call JavaScript.
static napi_value unlisten(napi_env env, Job *job, napi_value original) {
  TdFailure failure = {0};
  if (job->signal && job->listener) {
    napi_value signal, remove, ignored, arguments[2];
    napi_status status = td_node_api.napi_get_reference_value(env, job->signal, &signal);
    if (status == napi_ok) status = td_node_api.napi_get_reference_value(env, job->listener, &arguments[1]);
    if (status == napi_ok) status = td_node_api.napi_get_named_property(env, signal, "removeEventListener", &remove);
    if (status == napi_ok) status = td_node_api.napi_create_string_utf8(env, "abort", NAPI_AUTO_LENGTH, &arguments[0]);
    if (status == napi_ok) status = td_node_api.napi_call_function(env, signal, remove, 2, arguments, &ignored);
    if (!td_node_ok(status, &failure, "cannot remove memory ranking abort listener")) {
      napi_value cleanup = take_error(env, &failure);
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

static void release(napi_env env, Job *job) {
  td_node_discard_promise(env, job->deferred);
  if (job->work) td_node_api.napi_delete_async_work(env, job->work);
  close_inputs(job);
  td_control_close(job->control);
  if (job->admission) td_rank_release(job->admission, (uint64_t)load_word, (uint64_t)exchange_word);
  free(job->scores);
  free(job->millionths);
  // A listener that could not be removed may still run against this job.
  job->work = NULL;
  job->control = 0;
  drop(env, job, NULL);
}

static napi_value on_abort(napi_env env, napi_callback_info info) {
  void *data;
  if (td_node_api.napi_get_cb_info(env, info, NULL, NULL, NULL, &data) != napi_ok) return NULL;
  Job *job = data;
  if (!job->control) return NULL;
  if (!load_byte((uint64_t)&job->faulted) && !cancel(job, &job->fault)) {
    exchange_byte((uint64_t)&job->faulted, 0, 1);
  }
  // Refused once the worker has started. The next checkpoint stops it.
  if (job->work) td_node_api.napi_cancel_async_work(env, job->work);
  return NULL;
}

static bool add_text(napi_env env, Job *job, napi_value value, TdFailure *failure) {
  size_t length;
  if (!td_node_ok(td_node_api.napi_get_value_string_utf8(env, value, NULL, 0, &length), failure, "") ||
      !accepted(td_rank_inputs_fits(job->inputs, length), failure)) return false;
  char *text = malloc(length + 1);
  if (!text) return td_fail(failure, TD_GENERIC, "cannot allocate memory ranking text");
  bool added = td_node_ok(td_node_api.napi_get_value_string_utf8(env, value, text, length + 1, &length), failure, "") &&
               accepted(td_rank_inputs_text(job->inputs, (const uint8_t *)text, length), failure);
  free(text);
  return added;
}

static bool add_record(napi_env env, Job *job, napi_value content, napi_value entities, uint32_t count,
                       TdFailure *failure) {
  if (!accepted(td_rank_inputs_entities(job->inputs, count), failure) ||
      !add_text(env, job, content, failure)) return false;
  for (uint32_t i = 0; i < count; i++) {
    napi_value entity;
    if (!td_element(env, entities, i, &entity, failure) || !add_text(env, job, entity, failure)) return false;
  }
  return true;
}

// Declared in the order Blood numbers its fields.
enum Number { RETRIEVAL_COUNT, FTS, JACCARD, TRUST, UPDATED_AT };

static bool add_number(napi_env env, Job *job, napi_value row, enum Number field, TdFailure *failure) {
  static const char *const names[] = {"retrievalCount", "fts", "jaccard", "trust", "updatedAt"};
  napi_value value;
  double number;
  if (!td_property(env, row, names[field], napi_number, false, &value, failure) ||
      !td_node_ok(td_node_api.napi_get_value_double(env, value, &number), failure, "")) return false;
  uint32_t status = td_rank_inputs_number(job->inputs, field, number);
  if (!td_blood_ok(failure)) return false;
  switch (status) {
    case 6: return td_fail(failure, TD_INVALID, "%s must be finite", names[field]);
    case 7: return td_fail(failure, TD_INVALID, "retrievalCount must be a nonnegative safe integer");
    default: return accepted(status, failure);
  }
}

static bool add_candidate(napi_env env, Job *job, napi_value row, TdFailure *failure) {
  napi_value content, entities;
  bool is_array;
  uint32_t count;
  // A bad count must be refused before the content is read.
  if (!add_number(env, job, row, RETRIEVAL_COUNT, failure) ||
      !td_property(env, row, "content", napi_string, false, &content, failure) ||
      !td_node_ok(td_node_api.napi_get_named_property(env, row, "entities", &entities), failure,
               "get_named_property error") ||
      !td_node_ok(td_node_api.napi_is_array(env, entities, &is_array), failure, "")) return false;
  if (!is_array) return td_fail(failure, TD_INVALID, "Object property 'entities' type mismatch. Expected an array");
  if (!td_array_length(env, entities, &count, failure) ||
      !add_record(env, job, content, entities, count, failure)) return false;
  for (enum Number field = FTS; field <= UPDATED_AT; field++) {
    if (!add_number(env, job, row, field, failure)) return false;
  }
  return accepted(td_rank_inputs_commit(job->inputs), failure);
}

static bool listen(napi_env env, Job *job, napi_value signal, TdFailure *failure) {
  static const char reason[] = "cannot listen for memory ranking cancellation";
  napi_value aborted, add, ignored, arguments[2];
  napi_valuetype type;
  bool already;
  if (!td_property(env, signal, "aborted", napi_boolean, false, &aborted, failure) ||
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

static bool score(Job *job, TdFailure *failure) {
  if (!checkpoint(job, failure)) return false;
  size_t count = job->count, rows = count ? count : 1;
  job->scores = calloc(rows * 5, sizeof *job->scores);
  job->millionths = calloc(rows, sizeof *job->millionths);
  if (!job->scores || !job->millionths) return td_fail(failure, TD_GENERIC, "cannot allocate memory ranking results");
  uint32_t status = td_rank_inputs_run(job->inputs, (uint64_t)job, (uint64_t)keep_ranking, job->scores, count * 5,
                                       job->millionths, count);
  if (!td_blood_ok(failure)) return false;
  switch (status) {
    case 1: return true;
    case 2:
      // The callback records its own trap or interruption before the outer
      // Blood call can clear the thread's last-trap slot.
      return failure->code ? false : td_fail(failure, TD_GENERIC, "Blood ranking batch was interrupted");
    case 3: return td_fail(failure, TD_INVALID, "invalid memory ranking batch");
    default: return td_fail(failure, TD_GENERIC, "Blood ranking batch failed");
  }
}

static void execute(napi_env env, void *data) {
  (void)env;
  Job *job = data;
  score(job, &job->failure);
  close_inputs(job);
}

static bool evidence(napi_env env, const Job *job, napi_value *rows, TdFailure *failure) {
  static const char *const names[] = {"rawCosine", "holographic", "decay", "reinforcement", "score"};
  static const char reason[] = "cannot create memory ranking evidence";
  if (!td_node_ok(td_node_api.napi_create_array_with_length(env, job->count, rows), failure, reason)) return false;
  for (uint32_t i = 0; i < job->count; i++) {
    napi_value row, value;
    if (!td_node_ok(td_node_api.napi_create_object(env, &row), failure, reason)) return false;
    for (size_t k = 0; k < 5; k++) {
      if (!td_node_ok(td_node_api.napi_create_double(env, job->scores[i * 5 + k], &value), failure, reason) ||
          !td_node_ok(td_node_api.napi_set_named_property(env, row, names[k], value), failure, reason)) return false;
    }
    if (!td_node_ok(td_node_api.napi_create_uint32(env, job->millionths[i], &value), failure, reason) ||
        !td_node_ok(td_node_api.napi_set_named_property(env, row, "scoreMillionths", value), failure, reason) ||
        !td_node_ok(td_node_api.napi_set_element(env, *rows, i, row), failure, reason)) return false;
  }
  return true;
}

static void complete(napi_env env, napi_status status, void *data) {
  Job *job = data;
  TdFailure *failure = &job->failure;
  napi_value value = NULL, error = NULL;
  if (status == napi_cancelled) {
    // The batch never left the queue.
    td_fail(failure, CANCELLED, "AbortError");
    error = take_error(env, failure);
    napi_value name;
    if (error && td_node_api.napi_create_string_utf8(env, "AbortError", NAPI_AUTO_LENGTH, &name) == napi_ok) {
      td_node_api.napi_set_named_property(env, error, "name", name);
    }
  } else {
    if (!failure->code && td_node_ok(status, failure, "") && claim(job, failure)) {
      evidence(env, job, &value, failure);
    }
    if (failure->code) error = take_error(env, failure);
  }
  error = unlisten(env, job, error);
  if (error) {
    td_node_api.napi_reject_deferred(env, job->deferred, error);
  } else if (!failure->code) {
    td_node_api.napi_resolve_deferred(env, job->deferred, value);
  }
  job->deferred = NULL;
  release(env, job);
}

static bool start(napi_env env, napi_callback_info info, Job *job, napi_value *promise, TdFailure *failure) {
  napi_value arguments[5], name;
  size_t length = 5;
  uint32_t tokens;
  double now;
  napi_valuetype signal;
  if (!td_node_ok(td_node_api.napi_get_cb_info(env, info, &length, arguments, NULL, NULL), failure,
               "Failed to initialize napi function call.") ||
      !td_array_length(env, arguments[1], &tokens, failure) ||
      !td_array_length(env, arguments[2], &job->count, failure)) return false;
  napi_status status = td_node_api.napi_get_value_double(env, arguments[3], &now);
  if (status != napi_ok) {
    char reason[96];
    snprintf(reason, sizeof reason, "Expected a numeric ranking timestamp, received %s",
             td_type_name(env, arguments[3]));
    return td_node_ok(status, failure, reason);
  }
  if (!td_node_ok(td_node_api.napi_typeof(env, arguments[4], &signal), failure, "") ||
      !accepted(td_rank_inputs_open(job->count, now, &job->inputs), failure) || !acquire(job, failure) ||
      !add_record(env, job, arguments[0], arguments[1], tokens, failure) ||
      !accepted(td_rank_inputs_commit(job->inputs), failure)) return false;
  for (uint32_t i = 0; i < job->count; i++) {
    napi_value row;
    if (!td_element(env, arguments[2], i, &row, failure) || !add_candidate(env, job, row, failure)) return false;
  }
  job->control = td_control_open();
  if (!td_blood_ok(failure)) return false;
  if (!job->control) return td_fail(failure, TD_GENERIC, "cannot allocate Blood job control");
  job->started = monotonic_ns();
  if (signal != napi_undefined && signal != napi_null && !listen(env, job, arguments[4], failure)) return false;
  return td_node_ok(td_node_api.napi_create_string_utf8(env, "rankBatch", NAPI_AUTO_LENGTH, &name), failure, "") &&
         td_node_ok(td_node_api.napi_create_promise(env, &job->deferred, promise), failure, "") &&
         td_node_ok(td_node_api.napi_create_async_work(env, NULL, name, execute, complete, job, &job->work), failure,
                 "Create async work failed") &&
         td_node_ok(td_node_api.napi_queue_async_work(env, job->work), failure, "Queue async work failed");
}

static napi_value rank_batch(napi_env env, napi_callback_info info) {
  TdFailure failure = {0};
  Job *job = calloc(1, sizeof *job);
  napi_value error;
  if (job) {
    napi_value promise;
    job->owners = 1;
    if (start(env, info, job, &promise, &failure)) return promise;
    error = unlisten(env, job, take_error(env, &failure));
    release(env, job);
  } else {
    td_fail(&failure, TD_GENERIC, "cannot allocate memory ranking batch");
    error = take_error(env, &failure);
  }
  if (error) td_node_api.napi_throw(env, error);
  return NULL;
}

bool rank_host_register(napi_env env, napi_value exports) {
  napi_value function;
  return td_node_api.napi_create_function(env, "rankBatch", NAPI_AUTO_LENGTH, rank_batch, NULL, &function) == napi_ok &&
         td_node_api.napi_set_named_property(env, exports, "rankBatch", function) == napi_ok;
}
