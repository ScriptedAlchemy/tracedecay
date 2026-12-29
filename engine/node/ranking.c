// Node-API host for rankBatch. Blood owns the inputs, admission, cancellation
// and scoring. This file converts JavaScript values, runs the batch on Node's
// worker pool and settles the promise.

#ifndef _WIN32
#define _GNU_SOURCE
#endif

#include <node_api.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <intrin.h>
#else
#include <dlfcn.h>
#include <time.h>
#endif

// Blood's Windows IR mode emits no header. Compile the same declarations
// alongside the generated header on Unix so signature drift fails the build.
#ifndef _WIN32
#include "engine/blood/engine.h"
#endif
extern int32_t blood_last_trap_code(void);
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

// The host executable exports Node-API under a name the addon cannot link to
// on Windows (node.exe, an Electron application), so every platform resolves
// the functions at load time.
#define NODE_API(X)               \
  X(napi_add_finalizer)           \
  X(napi_call_function)           \
  X(napi_cancel_async_work)       \
  X(napi_create_array_with_length) \
  X(napi_create_async_work)       \
  X(napi_create_double)           \
  X(napi_create_error)            \
  X(napi_create_function)         \
  X(napi_create_object)           \
  X(napi_create_promise)          \
  X(napi_create_reference)        \
  X(napi_create_string_utf8)      \
  X(napi_create_uint32)           \
  X(napi_delete_async_work)       \
  X(napi_delete_reference)        \
  X(napi_get_and_clear_last_exception) \
  X(napi_get_array_length)        \
  X(napi_get_cb_info)             \
  X(napi_get_element)             \
  X(napi_get_named_property)      \
  X(napi_get_reference_value)     \
  X(napi_get_undefined)           \
  X(napi_get_value_bool)          \
  X(napi_get_value_double)        \
  X(napi_get_value_string_utf8)   \
  X(napi_is_array)                \
  X(napi_is_exception_pending)    \
  X(napi_queue_async_work)        \
  X(napi_reject_deferred)         \
  X(napi_resolve_deferred)        \
  X(napi_set_element)             \
  X(napi_set_named_property)      \
  X(napi_throw)                   \
  X(napi_typeof)

#define DECLARE(name) __typeof__(name) *name;
static struct { NODE_API(DECLARE) } node;

static void *resolve(const char *name) {
#ifdef _WIN32
  // An embedder may export Node-API from its Node library instead.
  const char *hosts[] = {NULL, "libnode", "node"};
  for (size_t i = 0; i < sizeof hosts / sizeof *hosts; i++) {
    HMODULE host = GetModuleHandleA(hosts[i]);
    FARPROC found = host ? GetProcAddress(host, name) : NULL;
    if (found) return (void *)found;
  }
  return NULL;
#else
  return dlsym(RTLD_DEFAULT, name);
#endif
}

// Must finish once in the process before any rank_host_register call.
bool rank_host_load(void) {
#define RESOLVE(name) \
  if (!(node.name = (__typeof__(name) *)resolve(#name))) return false;
  NODE_API(RESOLVE)
  return true;
}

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

static const char GENERIC[] = "GenericFailure";
static const char INVALID[] = "InvalidArg";
static const char CANCELLED[] = "Cancelled";

// A null code means success. A pending JavaScript exception takes precedence
// over the recorded failure when it reaches the caller.
typedef struct {
  const char *code;
  char reason[160];
} Failure;

typedef struct {
  uint64_t inputs;
  uint64_t control;
  uint64_t started;
  uint64_t admission;
  uint32_t count;
  double *scores;
  uint32_t *millionths;
  // The worker writes this before Node calls complete.
  Failure failure;
  // An abort listener cannot throw into the batch. It publishes its failure
  // by setting faulted last.
  Failure fault;
  uint8_t faulted;
  napi_deferred deferred;
  napi_async_work work;
  napi_ref signal;
  napi_ref listener;
  // The call and its abort listener. Both release on the JavaScript thread.
  uint32_t owners;
} Job;

static bool fail(Failure *failure, const char *code, const char *format, ...) {
  va_list values;
  va_start(values, format);
  failure->code = code;
  vsnprintf(failure->reason, sizeof failure->reason, format, values);
  va_end(values);
  return false;
}

static bool node_ok(napi_status status, Failure *failure, const char *reason) {
  static const char *const codes[] = {
      "Ok", "InvalidArg", "ObjectExpected", "StringExpected", "NameExpected", "FunctionExpected",
      "NumberExpected", "BooleanExpected", "ArrayExpected", "GenericFailure", "PendingException", "Cancelled",
  };
  if (status == napi_ok) return true;
  size_t index = (size_t)status;
  return fail(failure, index < sizeof codes / sizeof *codes ? codes[index] : "Unknown", "%s", reason);
}

// Read on the thread that made the call, before any other Blood call.
static bool blood_ok(Failure *failure) {
  int32_t code = blood_last_trap_code();
  return code == 0 || fail(failure, GENERIC, "Blood engine trapped (%d)", code);
}

static bool accepted(uint32_t status, Failure *failure) {
  if (!blood_ok(failure)) return false;
  switch (status) {
    case 1: return true;
    case 2: return fail(failure, GENERIC, "cannot allocate Blood ranking inputs");
    case 3: return fail(failure, INVALID, "invalid memory ranking batch");
    case 4: return fail(failure, INVALID, "too many memory ranking entities");
    case 5: return fail(failure, INVALID, "string exceeds its UTF-8 byte limit");
    default: return fail(failure, GENERIC, "invalid Blood ranking input state");
  }
}

static uint64_t elapsed_ms(const Job *job) {
  return (monotonic_ns() - job->started) / 1000000;
}

static bool check_fault(Job *job, Failure *failure) {
  if (!load_byte((uint64_t)&job->faulted)) return true;
  *failure = job->fault;
  return false;
}

static bool stopped(uint32_t status, Failure *failure, const char *invalid) {
  switch (status) {
    case 1: return true;
    case 2: return fail(failure, CANCELLED, "code engine job was cancelled");
    case 3: return fail(failure, GENERIC, "code engine job exceeded its 30 second work budget");
    default: return fail(failure, GENERIC, "%s", invalid);
  }
}

static bool checkpoint(Job *job, Failure *failure) {
  if (!check_fault(job, failure)) return false;
  uint32_t status = td_control_checkpoint(job->control, elapsed_ms(job), (uint64_t)load_byte);
  return blood_ok(failure) && stopped(status, failure, "invalid Blood job state");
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

static bool claim(Job *job, Failure *failure) {
  uint32_t status = td_finish_ranking(job->control, (uint64_t)load_byte, (uint64_t)exchange_byte,
                                      (uint64_t)settlement_clock, (uint64_t)job);
  return blood_ok(failure) && check_fault(job, failure) &&
         stopped(status, failure, "invalid Blood ranking settlement");
}

static bool cancel(Job *job, Failure *failure) {
  uint32_t status = td_control_cancel(job->control, (uint64_t)load_byte, (uint64_t)exchange_byte);
  if (!blood_ok(failure)) return false;
  return status == 1 || status == 2 || fail(failure, GENERIC, "invalid Blood job transition");
}

// All environments share one counter until the process exits. The first call
// to publish its allocation wins.
static bool acquire(Job *job, Failure *failure) {
  static uint64_t shared;
  uint64_t admission = load_word((uint64_t)&shared);
  if (!admission) {
    uint64_t opened = td_rank_open();
    if (!blood_ok(failure)) return false;
    if (!opened) return fail(failure, GENERIC, "cannot allocate Blood ranking admission");
    if (!exchange_word((uint64_t)&shared, 0, opened)) td_rank_close(opened);
    admission = load_word((uint64_t)&shared);
  }
  uint32_t status = td_rank_acquire(admission, job->count, (uint64_t)load_word, (uint64_t)exchange_word);
  if (!blood_ok(failure)) return false;
  switch (status) {
    case 1: job->admission = admission; return true;
    case 2: return fail(failure, "QueueFull", "memory ranking capacity reached");
    case 3: return fail(failure, INVALID, "invalid memory ranking batch");
    default: return fail(failure, GENERIC, "invalid Blood ranking admission");
  }
}

static bool exception_pending(napi_env env) {
  bool pending = false;
  return node.napi_is_exception_pending(env, &pending) == napi_ok && pending;
}

// Null when the environment is shutting down and cannot build an error.
static napi_value take_error(napi_env env, const Failure *failure) {
  napi_value code, reason, error = NULL;
  if (exception_pending(env)) {
    node.napi_get_and_clear_last_exception(env, &error);
  } else if (node.napi_create_string_utf8(env, failure->code, NAPI_AUTO_LENGTH, &code) == napi_ok &&
             node.napi_create_string_utf8(env, failure->reason, NAPI_AUTO_LENGTH, &reason) == napi_ok) {
    node.napi_create_error(env, code, reason, &error);
  }
  return error;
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
  Failure failure = {0};
  if (job->signal && job->listener) {
    napi_value signal, remove, ignored, arguments[2];
    napi_status status = node.napi_get_reference_value(env, job->signal, &signal);
    if (status == napi_ok) status = node.napi_get_reference_value(env, job->listener, &arguments[1]);
    if (status == napi_ok) status = node.napi_get_named_property(env, signal, "removeEventListener", &remove);
    if (status == napi_ok) status = node.napi_create_string_utf8(env, "abort", NAPI_AUTO_LENGTH, &arguments[0]);
    if (status == napi_ok) status = node.napi_call_function(env, signal, remove, 2, arguments, &ignored);
    if (!node_ok(status, &failure, "cannot remove memory ranking abort listener")) {
      napi_value cleanup = take_error(env, &failure);
      if (!original) original = cleanup;
    }
  }
  if (job->signal) node.napi_delete_reference(env, job->signal);
  if (job->listener) node.napi_delete_reference(env, job->listener);
  return original;
}

static void close_inputs(Job *job) {
  if (job->inputs) td_rank_inputs_close(job->inputs);
  job->inputs = 0;
}

static void release(napi_env env, Job *job) {
  // Node frees a deferred only when it settles. Nobody holds this promise.
  napi_value undefined;
  if (job->deferred && node.napi_get_undefined(env, &undefined) == napi_ok) {
    node.napi_resolve_deferred(env, job->deferred, undefined);
  }
  if (job->work) node.napi_delete_async_work(env, job->work);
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
  if (node.napi_get_cb_info(env, info, NULL, NULL, NULL, &data) != napi_ok) return NULL;
  Job *job = data;
  if (!job->control) return NULL;
  if (!load_byte((uint64_t)&job->faulted) && !cancel(job, &job->fault)) {
    exchange_byte((uint64_t)&job->faulted, 0, 1);
  }
  // Refused once the worker has started. The next checkpoint stops it.
  if (job->work) node.napi_cancel_async_work(env, job->work);
  return NULL;
}

static const char *type_name(napi_env env, napi_value value) {
  static const char *const names[] = {
      "Undefined", "Null", "Boolean", "Number", "String", "Symbol", "Object", "Function", "External", "BigInt",
  };
  napi_valuetype type;
  if (node.napi_typeof(env, value, &type) != napi_ok || (size_t)type >= sizeof names / sizeof *names) return "Unknown";
  return names[type];
}

static bool property(napi_env env, napi_value object, const char *name, napi_valuetype expected,
                     const char *expected_name, napi_value *value, Failure *failure) {
  napi_valuetype type;
  if (!node_ok(node.napi_get_named_property(env, object, name, value), failure, "get_named_property error") ||
      !node_ok(node.napi_typeof(env, *value, &type), failure, "Failed to detect napi value type")) return false;
  return type == expected ||
         fail(failure, INVALID, "Object property '%s' type mismatch. Expect value to be %s, but received %s", name,
              expected_name, type_name(env, *value));
}

static bool array_length(napi_env env, napi_value array, uint32_t *length, Failure *failure) {
  return node_ok(node.napi_get_array_length(env, array, length), failure, "Failed to get Array length");
}

static bool element(napi_env env, napi_value array, uint32_t index, napi_value *value, Failure *failure) {
  napi_status status = node.napi_get_element(env, array, index, value);
  if (status == napi_ok) return true;
  char reason[64];
  snprintf(reason, sizeof reason, "Failed to get element with index `%u`", index);
  return node_ok(status, failure, reason);
}

static bool add_text(napi_env env, Job *job, napi_value value, Failure *failure) {
  size_t length;
  if (!node_ok(node.napi_get_value_string_utf8(env, value, NULL, 0, &length), failure, "") ||
      !accepted(td_rank_inputs_fits(job->inputs, length), failure)) return false;
  char *text = malloc(length + 1);
  if (!text) return fail(failure, GENERIC, "cannot allocate memory ranking text");
  bool added = node_ok(node.napi_get_value_string_utf8(env, value, text, length + 1, &length), failure, "") &&
               accepted(td_rank_inputs_text(job->inputs, (const uint8_t *)text, length), failure);
  free(text);
  return added;
}

static bool add_record(napi_env env, Job *job, napi_value content, napi_value entities, uint32_t count,
                       Failure *failure) {
  if (!accepted(td_rank_inputs_entities(job->inputs, count), failure) ||
      !add_text(env, job, content, failure)) return false;
  for (uint32_t i = 0; i < count; i++) {
    napi_value entity;
    if (!element(env, entities, i, &entity, failure) || !add_text(env, job, entity, failure)) return false;
  }
  return true;
}

// Declared in the order Blood numbers its fields.
enum Number { RETRIEVAL_COUNT, FTS, JACCARD, TRUST, UPDATED_AT };

static bool add_number(napi_env env, Job *job, napi_value row, enum Number field, Failure *failure) {
  static const char *const names[] = {"retrievalCount", "fts", "jaccard", "trust", "updatedAt"};
  napi_value value;
  double number;
  if (!property(env, row, names[field], napi_number, "Number", &value, failure) ||
      !node_ok(node.napi_get_value_double(env, value, &number), failure, "")) return false;
  uint32_t status = td_rank_inputs_number(job->inputs, field, number);
  if (!blood_ok(failure)) return false;
  switch (status) {
    case 6: return fail(failure, INVALID, "%s must be finite", names[field]);
    case 7: return fail(failure, INVALID, "retrievalCount must be a nonnegative safe integer");
    default: return accepted(status, failure);
  }
}

static bool add_candidate(napi_env env, Job *job, napi_value row, Failure *failure) {
  napi_value content, entities;
  bool is_array;
  uint32_t count;
  // A bad count must be refused before the content is read.
  if (!add_number(env, job, row, RETRIEVAL_COUNT, failure) ||
      !property(env, row, "content", napi_string, "String", &content, failure) ||
      !node_ok(node.napi_get_named_property(env, row, "entities", &entities), failure, "get_named_property error") ||
      !node_ok(node.napi_is_array(env, entities, &is_array), failure, "")) return false;
  if (!is_array) return fail(failure, INVALID, "Object property 'entities' type mismatch. Expected an array");
  if (!array_length(env, entities, &count, failure) ||
      !add_record(env, job, content, entities, count, failure)) return false;
  for (enum Number field = FTS; field <= UPDATED_AT; field++) {
    if (!add_number(env, job, row, field, failure)) return false;
  }
  return accepted(td_rank_inputs_commit(job->inputs), failure);
}

static bool listen(napi_env env, Job *job, napi_value signal, Failure *failure) {
  static const char reason[] = "cannot listen for memory ranking cancellation";
  napi_value aborted, add, ignored, arguments[2];
  napi_valuetype type;
  bool already;
  if (!property(env, signal, "aborted", napi_boolean, "Boolean", &aborted, failure) ||
      !node_ok(node.napi_get_value_bool(env, aborted, &already), failure, "")) return false;
  // Node does not deliver an abort event to listeners attached after cancellation.
  if (already) return cancel(job, failure);
  if (!node_ok(node.napi_get_named_property(env, signal, "addEventListener", &add), failure, reason) ||
      !node_ok(node.napi_typeof(env, add, &type), failure, reason)) return false;
  if (type != napi_function) return fail(failure, INVALID, "Value is not an AbortSignal");
  if (!node_ok(node.napi_create_string_utf8(env, "abort", NAPI_AUTO_LENGTH, &arguments[0]), failure, reason) ||
      !node_ok(node.napi_create_function(env, "onabort", NAPI_AUTO_LENGTH, on_abort, job, &arguments[1]), failure,
               reason) ||
      !node_ok(node.napi_add_finalizer(env, arguments[1], job, drop, NULL, NULL), failure, reason)) return false;
  job->owners++;
  return node_ok(node.napi_create_reference(env, signal, 1, &job->signal), failure, reason) &&
         node_ok(node.napi_create_reference(env, arguments[1], 1, &job->listener), failure, reason) &&
         node_ok(node.napi_call_function(env, signal, add, 2, arguments, &ignored), failure, reason);
}

static bool score(Job *job, Failure *failure) {
  if (!checkpoint(job, failure)) return false;
  size_t count = job->count, rows = count ? count : 1;
  job->scores = calloc(rows * 5, sizeof *job->scores);
  job->millionths = calloc(rows, sizeof *job->millionths);
  if (!job->scores || !job->millionths) return fail(failure, GENERIC, "cannot allocate memory ranking results");
  uint32_t status = td_rank_inputs_run(job->inputs, (uint64_t)job, (uint64_t)keep_ranking, job->scores, count * 5,
                                       job->millionths, count);
  if (!blood_ok(failure)) return false;
  switch (status) {
    case 1: return true;
    case 2:
      // The callback records its own trap or interruption before the outer
      // Blood call can clear the thread's last-trap slot.
      return failure->code ? false : fail(failure, GENERIC, "Blood ranking batch was interrupted");
    case 3: return fail(failure, INVALID, "invalid memory ranking batch");
    default: return fail(failure, GENERIC, "Blood ranking batch failed");
  }
}

static void execute(napi_env env, void *data) {
  (void)env;
  Job *job = data;
  score(job, &job->failure);
  close_inputs(job);
}

static bool evidence(napi_env env, const Job *job, napi_value *rows, Failure *failure) {
  static const char *const names[] = {"rawCosine", "holographic", "decay", "reinforcement", "score"};
  static const char reason[] = "cannot create memory ranking evidence";
  if (!node_ok(node.napi_create_array_with_length(env, job->count, rows), failure, reason)) return false;
  for (uint32_t i = 0; i < job->count; i++) {
    napi_value row, value;
    if (!node_ok(node.napi_create_object(env, &row), failure, reason)) return false;
    for (size_t k = 0; k < 5; k++) {
      if (!node_ok(node.napi_create_double(env, job->scores[i * 5 + k], &value), failure, reason) ||
          !node_ok(node.napi_set_named_property(env, row, names[k], value), failure, reason)) return false;
    }
    if (!node_ok(node.napi_create_uint32(env, job->millionths[i], &value), failure, reason) ||
        !node_ok(node.napi_set_named_property(env, row, "scoreMillionths", value), failure, reason) ||
        !node_ok(node.napi_set_element(env, *rows, i, row), failure, reason)) return false;
  }
  return true;
}

static void complete(napi_env env, napi_status status, void *data) {
  Job *job = data;
  Failure *failure = &job->failure;
  napi_value value = NULL, error = NULL;
  if (status == napi_cancelled) {
    // The batch never left the queue.
    fail(failure, CANCELLED, "AbortError");
    error = take_error(env, failure);
    napi_value name;
    if (error && node.napi_create_string_utf8(env, "AbortError", NAPI_AUTO_LENGTH, &name) == napi_ok) {
      node.napi_set_named_property(env, error, "name", name);
    }
  } else {
    if (!failure->code && node_ok(status, failure, "") && claim(job, failure)) {
      evidence(env, job, &value, failure);
    }
    if (failure->code) error = take_error(env, failure);
  }
  error = unlisten(env, job, error);
  if (error) {
    node.napi_reject_deferred(env, job->deferred, error);
  } else if (!failure->code) {
    node.napi_resolve_deferred(env, job->deferred, value);
  }
  job->deferred = NULL;
  release(env, job);
}

static bool start(napi_env env, napi_callback_info info, Job *job, napi_value *promise, Failure *failure) {
  napi_value arguments[5], name;
  size_t length = 5;
  uint32_t tokens;
  double now;
  napi_valuetype signal;
  if (!node_ok(node.napi_get_cb_info(env, info, &length, arguments, NULL, NULL), failure,
               "Failed to initialize napi function call.") ||
      !array_length(env, arguments[1], &tokens, failure) ||
      !array_length(env, arguments[2], &job->count, failure)) return false;
  napi_status status = node.napi_get_value_double(env, arguments[3], &now);
  if (status != napi_ok) {
    char reason[96];
    snprintf(reason, sizeof reason, "Expected a numeric ranking timestamp, received %s",
             type_name(env, arguments[3]));
    return node_ok(status, failure, reason);
  }
  if (!node_ok(node.napi_typeof(env, arguments[4], &signal), failure, "") ||
      !accepted(td_rank_inputs_open(job->count, now, &job->inputs), failure) || !acquire(job, failure) ||
      !add_record(env, job, arguments[0], arguments[1], tokens, failure) ||
      !accepted(td_rank_inputs_commit(job->inputs), failure)) return false;
  for (uint32_t i = 0; i < job->count; i++) {
    napi_value row;
    if (!element(env, arguments[2], i, &row, failure) || !add_candidate(env, job, row, failure)) return false;
  }
  job->control = td_control_open();
  if (!blood_ok(failure)) return false;
  if (!job->control) return fail(failure, GENERIC, "cannot allocate Blood job control");
  job->started = monotonic_ns();
  if (signal != napi_undefined && signal != napi_null && !listen(env, job, arguments[4], failure)) return false;
  return node_ok(node.napi_create_string_utf8(env, "rankBatch", NAPI_AUTO_LENGTH, &name), failure, "") &&
         node_ok(node.napi_create_promise(env, &job->deferred, promise), failure, "") &&
         node_ok(node.napi_create_async_work(env, NULL, name, execute, complete, job, &job->work), failure,
                 "Create async work failed") &&
         node_ok(node.napi_queue_async_work(env, job->work), failure, "Queue async work failed");
}

static napi_value rank_batch(napi_env env, napi_callback_info info) {
  Failure failure = {0};
  Job *job = calloc(1, sizeof *job);
  napi_value error;
  if (job) {
    napi_value promise;
    job->owners = 1;
    if (start(env, info, job, &promise, &failure)) return promise;
    error = unlisten(env, job, take_error(env, &failure));
    release(env, job);
  } else {
    fail(&failure, GENERIC, "cannot allocate memory ranking batch");
    error = take_error(env, &failure);
  }
  if (error) node.napi_throw(env, error);
  return NULL;
}

bool rank_host_register(napi_env env, napi_value exports) {
  napi_value function;
  return node.napi_create_function(env, "rankBatch", NAPI_AUTO_LENGTH, rank_batch, NULL, &function) == napi_ok &&
         node.napi_set_named_property(env, exports, "rankBatch", function) == napi_ok;
}
