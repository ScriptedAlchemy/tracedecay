#ifndef _WIN32
#define _GNU_SOURCE
#endif

#include "node_api_internal.h"
#include <stdlib.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#else
#include <dlfcn.h>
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

// Must finish once in the process before rank_host_register or td_node_queue.
bool td_node_load(void) {
  TdNodeApi loaded = {0};
#define RESOLVE(name) \
  if (!(loaded.name = (__typeof__(name) *)resolve(#name))) return false;
  TD_NODE_API_FUNCTIONS(RESOLVE)
#undef RESOLVE
  td_node_api = loaded;
  return true;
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
