// Reads JavaScript arguments and reports what is wrong with them. The codes
// and texts are part of the addon's contract.
#include "node_api_internal.h"
#include <stdarg.h>
#include <stdio.h>

extern int32_t blood_last_trap_code(void);

bool td_fail(TdFailure *failure, const char *code, const char *format, ...) {
  va_list values;
  va_start(values, format);
  failure->code = code;
  vsnprintf(failure->reason, sizeof failure->reason, format, values);
  va_end(values);
  return false;
}

bool td_node_ok(napi_status status, TdFailure *failure, const char *reason) {
  static const char *const codes[] = {
      "Ok", "InvalidArg", "ObjectExpected", "StringExpected", "NameExpected", "FunctionExpected",
      "NumberExpected", "BooleanExpected", "ArrayExpected", "GenericFailure", "PendingException", "Cancelled",
  };
  if (status == napi_ok) return true;
  size_t index = (size_t)status;
  return td_fail(failure, index < sizeof codes / sizeof *codes ? codes[index] : "Unknown", "%s", reason);
}

bool td_blood_ok(TdFailure *failure) {
  int32_t code = blood_last_trap_code();
  return code == 0 || td_fail(failure, TD_GENERIC, "Blood engine trapped (%d)", code);
}

napi_value td_throw(napi_env env, const TdFailure *failure) {
  napi_value error = td_node_error(env, failure->code, failure->reason);
  if (error) td_node_api.napi_throw(env, error);
  return NULL;
}

static const char *kind_name(napi_valuetype type) {
  static const char *const names[] = {
      "Undefined", "Null", "Boolean", "Number", "String", "Symbol", "Object", "Function", "External", "BigInt",
  };
  return (size_t)type < sizeof names / sizeof *names ? names[type] : "Unknown";
}

const char *td_type_name(napi_env env, napi_value value) {
  napi_valuetype type;
  return td_node_api.napi_typeof(env, value, &type) == napi_ok ? kind_name(type) : "Unknown";
}

bool td_mismatch(napi_env env, const char *name, napi_valuetype expected, bool optional, napi_value value,
                 TdFailure *failure) {
  return td_fail(failure, TD_INVALID, "Object property '%s' type mismatch. Expect value to be %s%s%s, but received %s",
                 name, optional ? "Option<" : "", kind_name(expected), optional ? ">" : "", td_type_name(env, value));
}

bool td_property(napi_env env, napi_value object, const char *name, napi_valuetype expected, bool optional,
                 napi_value *value, TdFailure *failure) {
  napi_valuetype type;
  if (!td_node_ok(td_node_api.napi_get_named_property(env, object, name, value), failure, "get_named_property error") ||
      !td_node_ok(td_node_api.napi_typeof(env, *value, &type), failure, "Failed to detect napi value type")) return false;
  if (type == expected) return true;
  if (!optional || type > napi_null) return td_mismatch(env, name, expected, optional, *value, failure);
  *value = NULL;
  return true;
}

bool td_array_length(napi_env env, napi_value array, uint32_t *length, TdFailure *failure) {
  return td_node_ok(td_node_api.napi_get_array_length(env, array, length), failure, "Failed to get Array length");
}

bool td_element(napi_env env, napi_value array, uint32_t index, napi_value *value, TdFailure *failure) {
  napi_status status = td_node_api.napi_get_element(env, array, index, value);
  if (status == napi_ok) return true;
  char reason[64];
  snprintf(reason, sizeof reason, "Failed to get element with index `%u`", index);
  return td_node_ok(status, failure, reason);
}
