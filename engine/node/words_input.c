// Copy all JavaScript inputs before queuing. No worker sees a Node handle or
// a typed array whose backing store the caller can change or detach.
#include "words.h"
#include <stdio.h>

static napi_valuetype type(TdCall *call, napi_value value) {
  napi_valuetype type = napi_undefined;
  api.napi_typeof(call->env, value, &type);
  return type;
}

// Unlike CodeEngine, this never shows what an object or a function holds.
static bool text(TdCall *call, napi_value value, const char *field, Text *out) {
  napi_valuetype kind = type(call, value);
  if (kind != napi_object && kind != napi_function && kind != napi_bigint) return td_text(call, value, field, out);
  return td_fail(&call->failure, "StringExpected",
                 "Failed to convert JavaScript value `%s%s` into rust type `String`%s%s", td_type_name(call->env, value),
                 kind == napi_object ? " {}" : "", field ? " on " : "", field ? field : "");
}

static bool bytes(TdCall *call, napi_value value, Text *out) {
  napi_typedarray_type kind;
  if (api.napi_get_typedarray_info(call->env, value, &kind, NULL, NULL, NULL, NULL) != napi_ok)
    return td_fail(&call->failure, TD_INVALID, "Failed to create reference from TypedArray on CheckoutSource.bytes");
  if (kind > napi_biguint64_array)
    return td_fail(&call->failure, TD_INVALID, "Expected Uint8Array, got TypedArray on CheckoutSource.bytes");
  return td_source_bytes(call, value, out);
}

bool words_strings(TdCall *call, napi_value value, const char *field, Strings *out) {
  if (!(out->items = td_rows(call, value, field, sizeof *out->items, &out->count))) return false;
  for (uint32_t i = 0; i < out->count; i++) {
    napi_value item;
    if (!td_element(call, value, i, &item) || !text(call, item, field, &out->items[i])) return false;
  }
  return true;
}

// Null and undefined both omit the bytes and the version of a hosted source.
static bool source(TdCall *call, napi_value row, bool hosted, Text *path, Source *out) {
  napi_value value;
  if (!td_field(call, row, "path", false, &value) ||
      !text(call, value, hosted ? "CheckoutSource.path" : "Buffer.path", path)) return false;
  if (!hosted) return td_field(call, row, "text", false, &value) && text(call, value, "Buffer.text", &out->content);
  return td_field(call, row, "bytes", true, &value) &&
         (!(value = td_given(call, value)) || bytes(call, value, &out->content)) &&
         td_field(call, row, "version", true, &value) &&
         (!(value = td_given(call, value)) || text(call, value, "CheckoutSource.version", &out->version)) &&
         td_field(call, row, "size", false, &value) && td_number(call, value, "CheckoutSource.size", &out->size) &&
         td_field(call, row, "missing", false, &value) && td_flag(call, value, "CheckoutSource.missing", &out->missing);
}

static bool sources(TdCall *call, napi_value value, bool hosted, Sources *out) {
  if (!(out->items = td_rows(call, value, NULL, sizeof *out->items, &out->paths.count)) ||
      !(out->paths.items = td_keep(call, out->paths.count, sizeof *out->paths.items))) return false;
  for (uint32_t i = 0; i < out->paths.count; i++) {
    napi_handle_scope scope;
    napi_value row;
    if (api.napi_open_handle_scope(call->env, &scope) != napi_ok) return false;
    bool read = td_element(call, value, i, &row) && source(call, row, hosted, &out->paths.items[i], &out->items[i]);
    api.napi_close_handle_scope(call->env, scope);
    if (!read) return false;
  }
  return true;
}

// Whether a child process can receive the text.
static bool plain(Text text) { return strlen(CHARS(text)) == text.length; }

static bool environment(TdCall *call, napi_value object, Git *git, bool *usable) {
  static const char field[] = "GitIndex.env";
  napi_env env = call->env;
  napi_value keys, key, value;
  uint32_t count;
  if (!td_node_ok(api.napi_get_property_names(env, object, &keys), &call->failure,
                  "Failed to get property names on GitIndex.env") ||
      !td_array_length(call, keys, field, &count) || !(git->env = td_keep(call, (size_t)count + 1, sizeof *git->env)))
    return false;
  for (uint32_t i = 0; i < count; i++) {
    Text name, held;
    if (!td_element(call, keys, i, &key) || !text(call, key, field, &name) ||
        !td_node_ok(api.napi_get_property(env, object, key, &value), &call->failure, "") ||
        !text(call, value, field, &held)) return false;
    size_t size = name.length + held.length + 2;
    if (!(git->env[i] = td_keep(call, size, 1))) return false;
    snprintf(git->env[i], size, "%s=%s", CHARS(name), CHARS(held));
    *usable = *usable && plain(name) && plain(held) && !strchr(CHARS(name), '=');
  }
  return true;
}

static bool git_input(TdCall *call, napi_value row, Git *git) {
  napi_value value;
  Text program;
  Strings args;
  if (!td_field(call, row, "program", false, &value) || !text(call, value, "GitIndex.program", &program) ||
      !td_field(call, row, "args", false, &value) || !words_strings(call, value, "GitIndex.args", &args) ||
      !(git->args = td_keep(call, (size_t)args.count + 2, sizeof *git->args))) return false;
  bool usable = program.length && plain(program);
  git->args[0] = CHARS(program);
  for (uint32_t i = 0; i < args.count; i++) {
    git->args[i + 1] = CHARS(args.items[i]);
    usable = usable && plain(args.items[i]);
  }
  if (!td_field(call, row, "env", false, &value) || !environment(call, value, git, &usable) ||
      !td_field(call, row, "entries", false, &value) || !text(call, value, "GitIndex.entries", &git->entries) ||
      !td_field(call, row, "before", false, &value)) return false;
  if (api.napi_get_value_double(call->env, value, &git->before) != napi_ok)
    return td_fail(&call->failure, "NumberExpected", "Failed to convert napi value %s into rust type `f64` on GitIndex.before",
                   td_type_name(call->env, value));
  // Without entries no file is read from Git, so no command starts.
  if (!usable) git->entries.length = 0;
  return td_field(call, row, "converted", false, &value) &&
         words_strings(call, value, "GitIndex.converted", &git->converted);
}

bool words_inputs(TdCall *call, napi_value *arguments, Inputs *in) {
  napi_value buffers, budget, git, hosted;
  return text(call, arguments[0], NULL, &in->root) && words_strings(call, arguments[1], NULL, &in->paths) &&
         td_number(call, arguments[2], NULL, &in->ticket) &&
         (!(buffers = td_given(call, arguments[3])) || sources(call, buffers, false, &in->buffers)) &&
         (!(budget = td_given(call, arguments[4])) || (in->has_budget = td_number(call, budget, NULL, &in->budget))) &&
         (!(git = td_given(call, arguments[5])) || git_input(call, git, &in->git)) &&
         (!(hosted = td_given(call, arguments[6])) || (in->supplied = sources(call, hosted, true, &in->hosted)));
}
