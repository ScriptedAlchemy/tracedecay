#ifndef TRACEDECAY_ENGINE_NODE_NODE_API_INTERNAL_H
#define TRACEDECAY_ENGINE_NODE_NODE_API_INTERNAL_H

#include <node_api.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

// Blood's Windows IR mode emits no header. The prototypes and structs that this
// directory repeats for Windows compile next to the generated header on Unix,
// so drift fails the build.
#ifndef _WIN32
#include "engine/blood/engine.h"
#else
typedef struct {
  uint64_t address, length;
} engine_ReportText;
typedef struct engine_AnswerValues engine_AnswerValues;
#endif
extern int32_t blood_last_trap_code(void);
extern uint64_t td_control_open(void);
extern void td_control_close(uint64_t);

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
  X(napi_get_null)                           \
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
  X(napi_get_instance_data)                  \
  X(napi_set_instance_data)                  \
  X(napi_type_tag_object)                    \
  X(napi_check_object_type_tag)              \
  X(napi_coerce_to_string)                   \
  X(napi_throw_error)                        \
  X(napi_open_handle_scope)                  \
  X(napi_close_handle_scope)                 \
  X(napi_get_boolean)                        \
  X(napi_typeof)

// Derive the pointer type from the address because MSVC decays bare function names in __typeof__.
typedef struct {
#define TD_NODE_API_DECLARE(name) __typeof__(&name) name;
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
const void *td_answer_values(void);
napi_status td_node_typed_array(napi_env, const void *, size_t, bool, napi_value *);
napi_value td_node_error(napi_env env, const char *code, const char *message);
napi_value td_throw(napi_env env, const char *code, const char *message);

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

// One call from JavaScript: the memory of its arguments and the first failure.
typedef struct TdBlock TdBlock;
typedef struct {
  napi_env env;
  TdBlock *blocks;
  TdFailure failure;
} TdCall;

// Zeroed memory that lives until the call is forgotten.
void *td_keep(TdCall *call, size_t count, size_t size);
void td_forget(TdCall *call);

// The native object that carries `tag`, or null. No JavaScript value can supply
// a pointer of its own as a receiver.
void *td_receiver(napi_env env, napi_callback_info info, const napi_type_tag *tag, size_t count, napi_value *arguments,
                  void **data);

// A failed reader has recorded why. `field` names the value in that text and
// can be null.
bool td_number(TdCall *call, napi_value value, const char *field, uint32_t *out);
bool td_flag(TdCall *call, napi_value value, const char *field, bool *out);
bool td_text(TdCall *call, napi_value value, const char *field, engine_ReportText *out);
bool td_bounded_text(TdCall *call, napi_value value, size_t limit, engine_ReportText *out);
bool td_array_length(TdCall *call, napi_value array, const char *field, uint32_t *length);
bool td_element(TdCall *call, napi_value array, uint32_t index, napi_value *value);
// Memory for one row of `size` bytes per element of an array.
void *td_rows(TdCall *call, napi_value array, const char *field, size_t size, uint32_t *count);
// The texts of an array of strings, or null.
engine_ReportText *td_texts(TdCall *call, napi_value array, const char *field, uint32_t *count);
// An argument that is undefined or null is absent, which is a null handle.
napi_value td_given(TdCall *call, napi_value value);
// A field of a record. Only undefined is absent, so null meets the conversion.
bool td_field(TdCall *call, napi_value record, const char *name, bool optional, napi_value *out);
// A file as the host of a checkout read it. Absent bytes and an absent version
// have no address.
typedef struct {
  engine_ReportText path, bytes, version;
  uint32_t size;
  bool missing;
} TdSource;
bool td_checkout_source(TdCall *call, napi_value row, TdSource *out);
// An optional property that is undefined or null leaves a null handle.
bool td_property(TdCall *call, napi_value object, const char *name, napi_valuetype expected, bool optional,
                 napi_value *out);
bool td_mismatch(TdCall *call, const char *name, napi_valuetype expected, bool optional, napi_value value);
const char *td_type_name(napi_env env, napi_value value);

// The handle of the supplied files, or zero with the failure recorded. The
// caller read both lengths. Without retained files that list is null.
// `program` lifts the limits of an index, because nothing of a program is kept.
uint64_t td_node_sources(TdCall *call, napi_value files, uint32_t fresh, napi_value retained, uint32_t reused, bool program);
// Does nothing for zero and for files that a job has taken.
void td_release_inputs(uint64_t inputs);

// Work for Node's worker pool. Only run executes on a worker. On the owner
// thread convert returns 1 to resolve, 2 to reject, or 0 on failure, and
// release follows it.
typedef struct {
  const char *name;
  void (*run)(void *);
  uint32_t (*convert)(napi_env, void *, napi_value *);
  void (*release)(void *);
} TdTask;

// The queued work, or null with the failure recorded and the request untouched.
napi_async_work td_node_queue(TdCall *call, const TdTask *task, void *request, napi_value *promise);

#endif
