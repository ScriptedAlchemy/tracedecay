#ifndef _WIN32
#define _GNU_SOURCE
#endif

#include "node_api_internal.h"
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <intrin.h>
#else
#include <dlfcn.h>
#include <pthread.h>
#endif

TdNodeApi td_node_api;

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

// Blood calls Node on the owning JS thread. Keep the platform ABI for
// property descriptors here, including default JS property attributes.
static napi_status define_value(napi_env env, napi_value target, const char *key,
                                size_t length, napi_value value) {
  napi_value name;
  napi_status status = td_node_api.napi_create_string_utf8(env, key, length, &name);
  if (status != napi_ok) return status;
  napi_property_descriptor property = {0};
  property.name = name;
  property.value = value;
  property.attributes = napi_default_jsproperty;
  return td_node_api.napi_define_properties(env, target, 1, &property);
}

// Node owns the backing store, even for an empty result or a host that
// refuses external ArrayBuffers. Copy before any subsequent Node call.
napi_status td_node_typed_array(napi_env env, const void *data, size_t count,
                               bool wide, napi_value *out) {
  size_t width = wide ? sizeof(uint32_t) : 1;
  if (count > SIZE_MAX / width || (count && !data)) return napi_invalid_arg;
  void *bytes;
  napi_value buffer;
  napi_status status = td_node_api.napi_create_arraybuffer(env, count * width, &bytes, &buffer);
  if (status != napi_ok) return status;
  if (count) memcpy(bytes, data, count * width);
  return td_node_api.napi_create_typedarray(env, wide ? napi_uint32_array : napi_uint8_array,
                                          count, buffer, 0, out);
}

// Matches NodeValues in the engine. Initialized once by td_node_load.
static struct {
  __typeof__(napi_create_object) *object;
  __typeof__(napi_create_array_with_length) *array;
  __typeof__(define_value) *define;
  __typeof__(td_node_typed_array) *typed;
} values;

const void *td_node_values(void) { return &values; }

static bool load_functions(void) {
  TdNodeApi loaded = {0};
#define RESOLVE(name) \
  if (!(loaded.name = (__typeof__(name) *)resolve(#name))) return false;
  TD_NODE_API_FUNCTIONS(RESOLVE)
#undef RESOLVE
  td_node_api = loaded;
  values.object = loaded.napi_create_object;
  values.array = loaded.napi_create_array_with_length;
  values.define = define_value;
  values.typed = td_node_typed_array;
  return true;
}

// Every environment that loads the addon shares the tables above, and worker
// threads can load it at the same time.
static bool loaded_functions;
#ifdef _WIN32
static BOOL CALLBACK load_once(PINIT_ONCE once, PVOID parameter, PVOID *context) {
  (void)once, (void)parameter, (void)context;
  loaded_functions = load_functions();
  return TRUE;
}
#else
static void load_once(void) { loaded_functions = load_functions(); }
#endif

napi_value td_node_register(napi_env env, napi_value exports) {
#ifdef _WIN32
  static INIT_ONCE once = INIT_ONCE_STATIC_INIT;
  InitOnceExecuteOnce(&once, load_once, NULL, NULL);
#else
  static pthread_once_t once = PTHREAD_ONCE_INIT;
  pthread_once(&once, load_once);
#endif
  // Without the functions there is no way to report why.
  if (!loaded_functions) return NULL;
  TdFailure failure = {0};
  if (!engine_host_register(env, exports)) td_fail(&failure, TD_GENERIC, "cannot register CodeEngine");
  else if (!words_host_register(env, exports)) td_fail(&failure, TD_GENERIC, "cannot register word classes");
  else if (!rank_host_register(env, exports)) td_fail(&failure, TD_GENERIC, "cannot register rankBatch");
  else return exports;
  return td_throw(env, &failure);
}

// Blood borrows the initialized byte at an address for one atomic operation.
uint32_t td_load_byte(uint64_t address) {
#ifdef _WIN32
  return (uint8_t)_InterlockedCompareExchange8((volatile char *)address, 0, 0);
#else
  return __atomic_load_n((uint8_t *)address, __ATOMIC_ACQUIRE);
#endif
}

uint32_t td_exchange_byte(uint64_t address, uint32_t expected, uint32_t desired) {
#ifdef _WIN32
  return (uint8_t)_InterlockedCompareExchange8((volatile char *)address, (char)desired, (char)expected) == expected;
#else
  uint8_t before = (uint8_t)expected;
  return __atomic_compare_exchange_n((uint8_t *)address, &before, (uint8_t)desired, false,
                                     __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE);
#endif
}

typedef struct {
  void *request;
  void (*run)(void *);
  uint32_t (*convert)(napi_env, void *, napi_value *);
  void (*release)(void *);
  napi_deferred deferred;
  napi_async_work work;
} QueuedTask;

static napi_value pending_exception(napi_env env) {
  bool pending = false;
  napi_value error = NULL;
  if (td_node_api.napi_is_exception_pending(env, &pending) != napi_ok || !pending) return NULL;
  if (td_node_api.napi_get_and_clear_last_exception(env, &error) != napi_ok) return NULL;
  return error;
}

// A JavaScript exception takes precedence over a native diagnostic. During
// environment shutdown even creating an error can fail.
napi_value td_node_error(napi_env env, const char *code, const char *message) {
  napi_value pending = pending_exception(env);
  if (pending) return pending;
  napi_value code_value = NULL, message_value = NULL, error = NULL;
  if (td_node_api.napi_create_string_utf8(env, code, NAPI_AUTO_LENGTH, &code_value) != napi_ok ||
      td_node_api.napi_create_string_utf8(env, message, NAPI_AUTO_LENGTH, &message_value) != napi_ok ||
      td_node_api.napi_create_error(env, code_value, message_value, &error) != napi_ok) {
    return NULL;
  }
  return error;
}

// Node frees a deferred only on settlement. The failed setup never exposed it.
void td_node_discard_promise(napi_env env, napi_deferred deferred) {
  napi_value undefined = NULL;
  if (deferred && td_node_api.napi_get_undefined(env, &undefined) == napi_ok) {
    (void)td_node_api.napi_resolve_deferred(env, deferred, undefined);
  }
}

static void execute(napi_env env, void *data) {
  (void)env;
  QueuedTask *task = data;
  task->run(task->request);
}

static void complete(napi_env env, napi_status status, void *data) {
  QueuedTask *task = data;
  napi_value value = NULL, error = NULL;
  if (status == napi_ok) {
    uint32_t converted = task->convert(env, task->request, &value);
    if (converted == 2 && value) {
      error = pending_exception(env);
      if (!error) error = value;
    } else if (converted == 1 && value) {
      error = pending_exception(env);
    } else {
      value = NULL;
      error = td_node_error(env, "GenericFailure", "async task conversion failed");
    }
  } else if (status == napi_cancelled) {
    error = td_node_error(env, "Cancelled", "async task was cancelled");
  } else {
    error = td_node_error(env, "GenericFailure", "async task failed");
  }

  if (error) {
    td_node_api.napi_reject_deferred(env, task->deferred, error);
  } else if (value) {
    td_node_api.napi_resolve_deferred(env, task->deferred, value);
  }
  td_node_api.napi_delete_async_work(env, task->work);
  task->release(task->request);
  free(task);
}

uint32_t td_node_queue(napi_env env, void *request, void (*run)(void *),
                       uint32_t (*convert)(napi_env, void *, napi_value *),
                       void (*release)(void *), napi_value *promise) {
  if (promise) *promise = NULL;
  if (!env || !run || !convert || !release || !promise || !td_node_api.napi_create_promise) {
    if (release) release(request);
    return 0;
  }

  QueuedTask *task = calloc(1, sizeof *task);
  if (!task) {
    release(request);
    return 0;
  }
  task->request = request;
  task->run = run;
  task->convert = convert;
  task->release = release;

  napi_value resource_name = NULL;
  if (td_node_api.napi_create_string_utf8(env, "TraceDecay task", NAPI_AUTO_LENGTH, &resource_name) != napi_ok ||
      td_node_api.napi_create_promise(env, &task->deferred, promise) != napi_ok ||
      td_node_api.napi_create_async_work(env, NULL, resource_name, execute, complete, task, &task->work) != napi_ok ||
      td_node_api.napi_queue_async_work(env, task->work) != napi_ok) {
    *promise = NULL;
    td_node_discard_promise(env, task->deferred);
    if (task->work) td_node_api.napi_delete_async_work(env, task->work);
    release(request);
    free(task);
    return 0;
  }
  return 1;
}

// Values of one engine answer, built on the owning JS thread. Blood calls these
// through a table that matches AnswerValues in the engine. The table is
// constant, so any number of environments can share it.
static napi_status answer_text(napi_env env, const char *text, size_t length, napi_value *out) {
  return td_node_api.napi_create_string_utf8(env, length ? text : "", length, out);
}

static napi_status answer_number(napi_env env, uint32_t value, napi_value *out) {
  return td_node_api.napi_create_uint32(env, value, out);
}

static napi_status answer_flag(napi_env env, bool value, napi_value *out) {
  return td_node_api.napi_get_boolean(env, value, out);
}

// A property without a value is left out of the object.
static napi_status answer_record(napi_env env, const napi_value *keys, size_t key_count,
                                 const napi_value *values, size_t count, napi_value *out) {
  napi_property_descriptor rows[16] = {0};
  size_t used = 0;
  if (key_count != count || count > sizeof rows / sizeof *rows) return napi_invalid_arg;
  napi_status status = td_node_api.napi_create_object(env, out);
  if (status != napi_ok) return status;
  for (size_t i = 0; i < count; i++) {
    if (!values[i]) continue;
    rows[used].name = keys[i];
    rows[used].value = values[i];
    rows[used++].attributes = napi_default_jsproperty;
  }
  return td_node_api.napi_define_properties(env, *out, used, rows);
}

static napi_status answer_list(napi_env env, size_t count, napi_value *out) {
  return td_node_api.napi_create_array_with_length(env, count, out);
}

static napi_status answer_element(napi_env env, napi_value list, uint64_t index, napi_value value) {
  return td_node_api.napi_set_element(env, list, (uint32_t)index, value);
}

static napi_status answer_failure(napi_env env, const char *code, size_t code_length, const char *message,
                                  size_t message_length, napi_value *out) {
  napi_value name, reason;
  napi_status status = answer_text(env, code, code_length, &name);
  if (status == napi_ok) status = answer_text(env, message, message_length, &reason);
  return status == napi_ok ? td_node_api.napi_create_error(env, name, reason, out) : status;
}

static napi_status answer_open(napi_env env, napi_handle_scope *scope) {
  return td_node_api.napi_open_handle_scope(env, scope);
}

static napi_status answer_close(napi_env env, napi_handle_scope scope) {
  return td_node_api.napi_close_handle_scope(env, scope);
}

const void *td_answer_values(void) {
  static const struct {
    __typeof__(answer_text) *text;
    __typeof__(answer_number) *number;
    __typeof__(answer_flag) *flag;
    __typeof__(answer_record) *record;
    __typeof__(answer_list) *list;
    __typeof__(answer_element) *element;
    __typeof__(answer_open) *open;
    __typeof__(answer_close) *close;
    __typeof__(td_node_typed_array) *words;
    __typeof__(answer_failure) *failure;
  } answer_values = {
      answer_text, answer_number,  answer_flag, answer_record,
      answer_list, answer_element, answer_open, answer_close,
      td_node_typed_array, answer_failure,
  };
  return &answer_values;
}
