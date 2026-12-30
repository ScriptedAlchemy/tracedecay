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
  X(napi_get_global)                         \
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
  X(napi_define_class)                       \
  X(napi_get_value_uint32)                   \
  X(napi_get_typedarray_info)                \
  X(napi_get_property_names)                 \
  X(napi_get_property)                       \
  X(napi_wrap)                               \
  X(napi_unwrap)                             \
  X(napi_new_instance)                       \
  X(napi_get_new_target)                     \
  X(napi_type_tag_object)                    \
  X(napi_check_object_type_tag)              \
  X(napi_coerce_to_string)                   \
  X(napi_throw_error)                        \
  X(napi_open_handle_scope)                  \
  X(napi_close_handle_scope)                 \
  X(napi_get_boolean)                        \
  X(napi_typeof)

typedef struct {
#define TD_NODE_API_DECLARE(name) __typeof__(name) *name;
  TD_NODE_API_FUNCTIONS(TD_NODE_API_DECLARE)
#undef TD_NODE_API_DECLARE
} TdNodeApi;

extern TdNodeApi td_node_api;
// Fills the exports of one environment. The addon's only entry point.
napi_value td_node_register(napi_env env, napi_value exports);
// Reads TRACEDECAY_SPAN_TIMINGS for the whole process. Runs once, before any job.
void td_open_telemetry(void);
bool engine_host_register(napi_env env, napi_value exports);
bool words_host_register(napi_env env, napi_value exports);
bool rank_host_register(napi_env env, napi_value exports);
const void *td_node_values(void);
const void *td_answer_values(void);
napi_status td_node_typed_array(napi_env, const void *, size_t, bool, napi_value *);
napi_value td_node_error(napi_env env, const char *code, const char *message);
void td_node_discard_promise(napi_env env, napi_deferred deferred);

#define TD_GENERIC "GenericFailure"
#define TD_INVALID "InvalidArg"

// A null code means success. A pending JavaScript exception takes precedence
// over the recorded failure when it reaches the caller.
typedef struct {
  const char *code;
  char reason[160];
} TdFailure;

// Each check returns false after it has recorded a failure.
bool td_fail(TdFailure *failure, const char *code, const char *format, ...);
bool td_node_ok(napi_status status, TdFailure *failure, const char *reason);
// Read on the thread that made the call, before any other Blood call.
bool td_blood_ok(TdFailure *failure);
napi_value td_throw(napi_env env, const TdFailure *failure);

// Throws what a value that is not a string says about itself. `field` can be null.
void td_throw_string_expected(napi_env env, napi_value value, const char *field);

const char *td_type_name(napi_env env, napi_value value);
bool td_mismatch(napi_env env, const char *name, napi_valuetype expected, bool optional, napi_value value,
                 TdFailure *failure);
// An optional property that is undefined or null leaves a null handle.
bool td_property(napi_env env, napi_value object, const char *name, napi_valuetype expected, bool optional,
                 napi_value *value, TdFailure *failure);
bool td_array_length(napi_env env, napi_value array, uint32_t *length, TdFailure *failure);
bool td_element(napi_env env, napi_value array, uint32_t index, napi_value *value, TdFailure *failure);

// The handle of the supplied files, or zero with an exception pending. The
// caller read both lengths. Without retained files that list is null.
uint64_t td_node_sources(napi_env env, napi_value files, uint32_t fresh, napi_value retained, uint32_t reused);
// Does nothing for zero and for files that a job has taken.
void td_release_inputs(uint64_t inputs);

// Blood moves the one-byte state cells that threads share through these.
uint32_t td_node_load_byte(uint64_t address);
uint32_t td_node_exchange_byte(uint64_t address, uint32_t expected, uint32_t desired);

// Consumes request on every path. Only run executes on a worker. On the
// owner thread convert returns 1 to resolve, 2 to reject, or 0 on failure.
// Release follows conversion or runs alone if setup or execution failed.
uint32_t td_node_queue(napi_env env, void *request, void (*run)(void *),
                       uint32_t (*convert)(napi_env, void *, napi_value *),
                       void (*release)(void *), napi_value *promise);

#endif
