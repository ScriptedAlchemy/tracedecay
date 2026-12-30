#ifndef TRACEDECAY_ENGINE_NODE_NODE_API_INTERNAL_H
#define TRACEDECAY_ENGINE_NODE_NODE_API_INTERNAL_H

#include <node_api.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

// The host executable exports Node-API under a name the addon cannot link to
// on Windows, so the addon resolves one shared function table at load time.
#define TD_NODE_API_FUNCTIONS(X)             \
  X(napi_add_finalizer)                      \
  X(napi_call_function)                      \
  X(napi_cancel_async_work)                  \
  X(napi_create_arraybuffer)                 \
  X(napi_create_array_with_length)           \
  X(napi_create_async_work)                  \
  X(napi_create_double)                      \
  X(napi_create_error)                       \
  X(napi_create_function)                    \
  X(napi_create_object)                      \
  X(napi_create_promise)                     \
  X(napi_create_reference)                   \
  X(napi_create_string_utf8)                 \
  X(napi_create_typedarray)                  \
  X(napi_create_uint32)                      \
  X(napi_define_properties)                  \
  X(napi_delete_async_work)                  \
  X(napi_delete_reference)                   \
  X(napi_get_and_clear_last_exception)       \
  X(napi_get_array_length)                   \
  X(napi_get_cb_info)                        \
  X(napi_get_element)                        \
  X(napi_get_named_property)                 \
  X(napi_get_reference_value)                \
  X(napi_get_undefined)                      \
  X(napi_get_value_bool)                     \
  X(napi_get_value_double)                   \
  X(napi_get_value_string_utf8)              \
  X(napi_is_array)                           \
  X(napi_is_exception_pending)               \
  X(napi_queue_async_work)                   \
  X(napi_reject_deferred)                    \
  X(napi_resolve_deferred)                   \
  X(napi_set_element)                        \
  X(napi_set_named_property)                 \
  X(napi_throw)                              \
  X(napi_typeof)

typedef struct {
#define TD_NODE_API_DECLARE(name) __typeof__(name) *name;
  TD_NODE_API_FUNCTIONS(TD_NODE_API_DECLARE)
#undef TD_NODE_API_DECLARE
} TdNodeApi;

extern TdNodeApi td_node_api;
bool td_node_load(void);
napi_value td_node_error(napi_env env, const char *code, const char *message);
void td_node_discard_promise(napi_env env, napi_deferred deferred);

// Consumes request on every path. Only run executes on a worker. On the
// owner thread convert returns 1 to resolve, 2 to reject, or 0 on failure.
// Release follows conversion or runs alone if setup or execution failed.
uint32_t td_node_queue(napi_env env, void *request, void (*run)(void *),
                       uint32_t (*convert)(napi_env, void *, napi_value *),
                       void (*release)(void *), napi_value *promise);

#endif
