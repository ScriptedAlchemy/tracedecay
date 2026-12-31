// Reads JavaScript arguments and reports what is wrong with them. The codes
// and texts are part of the addon's contract.
#include "node_api_internal.h"
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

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

napi_value td_throw(napi_env env, const char *code, const char *message) {
  napi_value error = td_node_error(env, code, message);
  if (error) td_node_api.napi_throw(env, error);
  return NULL;
}

struct TdBlock {
  TdBlock *next;
};

void *td_keep(TdCall *call, size_t count, size_t size) {
  TdBlock *block = calloc(1, sizeof *block + count * size);
  if (!block) {
    td_fail(&call->failure, TD_GENERIC, "cannot allocate code engine arguments");
    return NULL;
  }
  block->next = call->blocks;
  call->blocks = block;
  return block + 1;
}

void td_forget(TdCall *call) {
  while (call->blocks) {
    TdBlock *next = call->blocks->next;
    free(call->blocks);
    call->blocks = next;
  }
}

void *td_receiver(napi_env env, napi_callback_info info, const napi_type_tag *tag, size_t count, napi_value *arguments,
                  void **data) {
  napi_value self;
  void *object = NULL;
  bool matches = false;
  bool found = td_node_api.napi_get_cb_info(env, info, &count, arguments, &self, data) == napi_ok &&
               td_node_api.napi_check_object_type_tag(env, self, tag, &matches) == napi_ok && matches &&
               td_node_api.napi_unwrap(env, self, &object) == napi_ok;
  return found ? object : NULL;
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

static bool copy_text(TdCall *call, napi_value value, size_t length, engine_ReportText *out) {
  char *text = td_keep(call, length + 1, 1);
  if (!text || !td_node_ok(td_node_api.napi_get_value_string_utf8(call->env, value, text, length + 1, &length),
                           &call->failure, "")) return false;
  *out = (engine_ReportText){(uint64_t)text, length};
  return true;
}

static bool to_json(napi_env env, napi_value value, napi_value *out) {
  napi_value global, json, stringify, undefined;
  return td_node_api.napi_get_global(env, &global) == napi_ok &&
         td_node_api.napi_get_named_property(env, global, "JSON", &json) == napi_ok &&
         td_node_api.napi_get_named_property(env, json, "stringify", &stringify) == napi_ok &&
         td_node_api.napi_get_undefined(env, &undefined) == napi_ok &&
         td_node_api.napi_call_function(env, undefined, stringify, 1, &value, out) == napi_ok;
}

// Throws what a value that is not a string says about itself. That can be longer
// than a recorded failure. A function is described by its name, which can be
// another function or the same one, so only `names` of them are followed.
static void throw_string_expected(TdCall *call, napi_value value, const char *field, int names) {
  napi_env env = call->env;
  napi_valuetype type;
  napi_value detail = NULL;
  const char *before = "", *after = "", *empty = "", *shown = "";
  if (td_node_api.napi_typeof(env, value, &type) != napi_ok) type = napi_undefined;
  if (type == napi_function) {
    before = "function ", after = "(..) ", empty = "anonymous";
    if (names > 0) td_node_api.napi_get_named_property(env, value, "name", &detail);
  } else if (type == napi_object) {
    before = "Object ";
    to_json(env, value, &detail);
  } else if (type == napi_boolean || type == napi_number || type == napi_bigint) {
    after = " ";
    td_node_api.napi_coerce_to_string(env, value, &detail);
  }
  if (detail) {
    size_t length;
    engine_ReportText text;
    // An object without a JSON text is described by what it became instead.
    if (td_node_api.napi_get_value_string_utf8(env, detail, NULL, 0, &length) != napi_ok) {
      throw_string_expected(call, detail, field, names - 1);
      return;
    }
    if (!copy_text(call, detail, length, &text)) return;
    shown = *(const char *)text.address ? (const char *)text.address : empty;
  }
  const char *kind = *before ? "" : kind_name(type);
  size_t size = strlen(shown) + 160 + (field ? strlen(field) : 0);
  char *message = td_keep(call, size, 1);
  if (!message) return;
  snprintf(message, size, "Failed to convert JavaScript value `%s%s%s%s%s` into rust type `String`%s%s", before, kind,
           detail && *kind ? " " : "", shown, after, field ? " on " : "", field ? field : "");
  td_throw(env, "StringExpected", message);
}

// As td_node_ok, for a value that `field` can name.
static bool converted(TdCall *call, napi_status status, const char *field, const char *reason) {
  if (status == napi_ok) return true;
  char text[sizeof call->failure.reason];
  snprintf(text, sizeof text, "%s%s%s", reason, field ? " on " : "", field ? field : "");
  return td_node_ok(status, &call->failure, text);
}

bool td_number(TdCall *call, napi_value value, const char *field, uint32_t *out) {
  napi_status status = td_node_api.napi_get_value_uint32(call->env, value, out);
  if (status == napi_ok) return true;
  char reason[96];
  snprintf(reason, sizeof reason, "Failed to convert napi value %s into rust type `u32`", td_type_name(call->env, value));
  return converted(call, status, field, reason);
}

bool td_flag(TdCall *call, napi_value value, const char *field, bool *out) {
  return converted(call, td_node_api.napi_get_value_bool(call->env, value, out), field,
                   "Failed to convert napi value into rust type `bool`");
}

bool td_text(TdCall *call, napi_value value, const char *field, engine_ReportText *out) {
  size_t length;
  if (td_node_api.napi_get_value_string_utf8(call->env, value, NULL, 0, &length) == napi_ok)
    return copy_text(call, value, length, out);
  throw_string_expected(call, value, field, 4);
  return false;
}

bool td_bounded_text(TdCall *call, napi_value value, size_t limit, engine_ReportText *out) {
  size_t length;
  if (!td_node_ok(td_node_api.napi_get_value_string_utf8(call->env, value, NULL, 0, &length), &call->failure, "")) return false;
  if (length > limit) return td_fail(&call->failure, TD_INVALID, "string exceeds its UTF-8 byte limit");
  return copy_text(call, value, length, out);
}

// A copy, because the caller may change or detach the array later.
static bool source_bytes(TdCall *call, napi_value value, engine_ReportText *out) {
  static const char *const names[] = {"Int8",   "Uint8",   "Uint8Clamped", "Int16",    "Uint16",   "Int32",
                                      "Uint32", "Float32", "Float64",      "BigInt64", "BigUint64"};
  napi_valuetype type;
  napi_typedarray_type kind;
  size_t length;
  void *data;
  if (td_node_api.napi_typeof(call->env, value, &type) != napi_ok ||
      (type != napi_object && type != napi_function && type != napi_symbol && type != napi_external))
    return td_fail(&call->failure, TD_INVALID, "Failed to create reference from TypedArray on CheckoutSource.bytes");
  if (!td_node_ok(td_node_api.napi_get_typedarray_info(call->env, value, &kind, &length, &data, NULL, NULL), &call->failure,
                  "Get TypedArray info failed on CheckoutSource.bytes")) return false;
  if (kind != napi_uint8_array)
    return td_fail(&call->failure, TD_INVALID, "Expected Uint8Array, got %sArray on CheckoutSource.bytes",
                   (size_t)kind < sizeof names / sizeof *names ? names[kind] : "Unknown");
  void *bytes = td_keep(call, length, 1);
  if (!bytes) return false;
  if (length) memcpy(bytes, data, length);
  *out = (engine_ReportText){(uint64_t)bytes, length};
  return true;
}

bool td_array_length(TdCall *call, napi_value array, const char *field, uint32_t *length) {
  return converted(call, td_node_api.napi_get_array_length(call->env, array, length), field, "Failed to get Array length");
}

bool td_element(TdCall *call, napi_value array, uint32_t index, napi_value *value) {
  napi_status status = td_node_api.napi_get_element(call->env, array, index, value);
  if (status == napi_ok) return true;
  char reason[64];
  snprintf(reason, sizeof reason, "Failed to get element with index `%u`", index);
  return td_node_ok(status, &call->failure, reason);
}

void *td_rows(TdCall *call, napi_value array, const char *field, size_t size, uint32_t *count) {
  return td_array_length(call, array, field, count) ? td_keep(call, *count, size) : NULL;
}

engine_ReportText *td_texts(TdCall *call, napi_value array, const char *field, uint32_t *count) {
  engine_ReportText *texts = td_rows(call, array, field, sizeof *texts, count);
  for (uint32_t i = 0; texts && i < *count; i++) {
    napi_value text;
    if (!td_element(call, array, i, &text) || !td_text(call, text, field, &texts[i])) return NULL;
  }
  return texts;
}

napi_value td_given(TdCall *call, napi_value value) {
  napi_valuetype type;
  return td_node_api.napi_typeof(call->env, value, &type) == napi_ok && type > napi_null ? value : NULL;
}

static bool typed_property(TdCall *call, napi_value object, const char *name, napi_value *out, napi_valuetype *type) {
  return td_node_ok(td_node_api.napi_get_named_property(call->env, object, name, out), &call->failure,
                    "get_named_property error") &&
         td_node_ok(td_node_api.napi_typeof(call->env, *out, type), &call->failure, "Failed to detect napi value type");
}

bool td_field(TdCall *call, napi_value record, const char *name, bool optional, napi_value *out) {
  napi_valuetype type;
  if (!typed_property(call, record, name, out, &type)) return false;
  if (type != napi_undefined) return true;
  *out = NULL;
  return optional || td_fail(&call->failure, TD_INVALID, "Missing field `%s`", name);
}

bool td_checkout_source(TdCall *call, napi_value row, TdSource *out) {
  napi_value value;
  return td_field(call, row, "path", false, &value) && td_text(call, value, "CheckoutSource.path", &out->path) &&
         td_field(call, row, "bytes", true, &value) && (!value || source_bytes(call, value, &out->bytes)) &&
         td_field(call, row, "version", true, &value) &&
         (!value || td_text(call, value, "CheckoutSource.version", &out->version)) &&
         td_field(call, row, "size", false, &value) && td_number(call, value, "CheckoutSource.size", &out->size) &&
         td_field(call, row, "missing", false, &value) && td_flag(call, value, "CheckoutSource.missing", &out->missing);
}

bool td_mismatch(TdCall *call, const char *name, napi_valuetype expected, bool optional, napi_value value) {
  return td_fail(&call->failure, TD_INVALID, "Object property '%s' type mismatch. Expect value to be %s%s%s, but received %s",
                 name, optional ? "Option<" : "", kind_name(expected), optional ? ">" : "", td_type_name(call->env, value));
}

bool td_property(TdCall *call, napi_value object, const char *name, napi_valuetype expected, bool optional,
                 napi_value *out) {
  napi_valuetype type;
  if (!typed_property(call, object, name, out, &type)) return false;
  if (type == expected) return true;
  if (!optional || type > napi_null) return td_mismatch(call, name, expected, optional, *out);
  *out = NULL;
  return true;
}
