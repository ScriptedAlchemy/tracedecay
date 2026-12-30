// Copy all JavaScript inputs before queuing. No worker sees a Node handle or
// a typed array whose backing store the caller can change or detach.
#include "words.h"
#include <stdio.h>

napi_value words_throw(napi_env env, const char *code, const char *message) {
  napi_value error = td_node_error(env, code, message);
  if (error) api.napi_throw(env, error);
  return NULL;
}

static bool fail(napi_env env, const char *code, const char *message, const char *field) {
  char detail[512];
  snprintf(detail, sizeof detail, "%s%s%s", message, field ? " on " : "", field ? field : "");
  words_throw(env, code, detail);
  return false;
}

static bool oom(napi_env env) { return fail(env, "GenericFailure", "cannot allocate word inputs", NULL); }

static napi_valuetype type(napi_env env, napi_value value) {
  napi_valuetype tag = napi_undefined;
  api.napi_typeof(env, value, &tag);
  return tag;
}

static const char *name(napi_env env, napi_value v) {
  static const char *names[] = {"Undefined", "Null",   "Boolean",  "Number",   "String",
                                "Symbol",    "Object", "Function", "External", "BigInt"};
  return names[type(env, v)];
}

static bool present(napi_env env, napi_value value) { return type(env, value) > napi_null; }

static bool get(napi_env env, napi_value obj, const char *key, bool optional, napi_value *out) {
  if (api.napi_get_named_property(env, obj, key, out) != napi_ok)
    return fail(env, "ObjectExpected", "get_named_property error", NULL);
  if (optional || type(env, *out) != napi_undefined) return true;
  char message[96];
  snprintf(message, sizeof message, "Missing field `%s`", key);
  return fail(env, "InvalidArg", message, NULL);
}

static bool text(napi_env env, napi_value v, Text *out, const char *field) {
  size_t n;
  if (api.napi_get_value_string_utf8(env, v, NULL, 0, &n) != napi_ok) {
    char detail[128] = "", message[320];
    napi_value str;
    napi_valuetype kind = type(env, v);
    if ((kind == napi_number || kind == napi_boolean) && api.napi_coerce_to_string(env, v, &str) == napi_ok) {
      detail[0] = ' ';
      if (api.napi_get_value_string_utf8(env, str, detail + 1, sizeof detail - 2, &n) == napi_ok)
        strcpy(detail + 1 + n, " ");
    } else if (kind == napi_object)
      strcpy(detail, " {}");
    snprintf(message, sizeof message, "Failed to convert JavaScript value `%s%s` into rust type `String`",
             name(env, v), detail);
    return fail(env, "StringExpected", message, field);
  }
  out->ptr = malloc(n + 1);
  if (!out->ptr) return oom(env);
  return api.napi_get_value_string_utf8(env, v, out->ptr, n + 1, &out->len) == napi_ok;
}

static bool numeric(napi_env env, napi_value v, const char *kind, const char *field) {
  char message[128];
  snprintf(message, sizeof message, "Failed to convert napi value %s into rust type `%s`", name(env, v),
           kind);
  return fail(env, "NumberExpected", message, field);
}

bool words_number(napi_env env, napi_value v, uint32_t *out, const char *field) {
  return api.napi_get_value_uint32(env, v, out) == napi_ok || numeric(env, v, "u32", field);
}

static bool length(napi_env env, napi_value v, uint32_t *n, const char *field) {
  return api.napi_get_array_length(env, v, n) == napi_ok ||
         fail(env, "ArrayExpected", "Failed to get Array length", field);
}

void words_free_strings(Strings *s) {
  if (s->items)
    for (uint32_t i = 0; i < s->count; i++)
      free(s->items[i].ptr);
  free(s->items);
}

bool words_strings(napi_env env, napi_value v, Strings *s, const char *field) {
  if (!length(env, v, &s->count, field)) return false;
  s->items = calloc(s->count, sizeof(Text));
  if (s->count && !s->items) return oom(env);
  for (uint32_t i = 0; i < s->count; i++) {
    napi_value item;
    if (api.napi_get_element(env, v, i, &item) != napi_ok || !text(env, item, &s->items[i], field))
      return false;
  }
  return true;
}

static bool bytes(napi_env env, napi_value value, Text *out) {
  napi_typedarray_type kind;
  void *data;
  if (api.napi_get_typedarray_info(env, value, &kind, &out->len, &data, NULL, NULL) != napi_ok)
    return fail(env, "InvalidArg", "Failed to create reference from TypedArray", "CheckoutSource.bytes");
  if (kind != napi_uint8_array) {
    static const char *types[] = {"Int8",   "Uint8",   "Uint8Clamped", "Int16",    "Uint16",   "Int32",
                                  "Uint32", "Float32", "Float64",      "BigInt64", "BigUint64"};
    char message[96];
    snprintf(message, sizeof message, "Expected Uint8Array, got %sArray",
             (unsigned)kind < sizeof types / sizeof *types ? types[kind] : "Typed");
    return fail(env, "InvalidArg", message, "CheckoutSource.bytes");
  }
  out->ptr = malloc(out->len + 1);
  if (!out->ptr) return oom(env);
  if (out->len) memcpy(out->ptr, data, out->len);
  return true;
}

static bool source(napi_env env, napi_value obj, Source *s, bool hosted) {
  napi_value v;
  if (!get(env, obj, "path", false, &v) ||
      !text(env, v, &s->path, hosted ? "CheckoutSource.path" : "Buffer.path"))
    return false;
  if (!hosted) return get(env, obj, "text", false, &v) && text(env, v, &s->content, "Buffer.text");
  if (!get(env, obj, "bytes", true, &v) || (present(env, v) && !bytes(env, v, &s->content)) ||
      !get(env, obj, "version", true, &v) ||
      (present(env, v) && !text(env, v, &s->version, "CheckoutSource.version")) ||
      !get(env, obj, "size", false, &v) || !words_number(env, v, &s->size, "CheckoutSource.size") ||
      !get(env, obj, "missing", false, &v))
    return false;
  return api.napi_get_value_bool(env, v, &s->missing) == napi_ok ||
         fail(env, "BooleanExpected", "Failed to convert napi value into rust type `bool`",
              "CheckoutSource.missing");
}

static bool sources(napi_env env, napi_value v, Sources *s, bool hosted) {
  if (!length(env, v, &s->count, NULL)) return false;
  s->items = calloc(s->count, sizeof(Source));
  if (s->count && !s->items) return oom(env);
  for (uint32_t i = 0; i < s->count; i++) {
    napi_handle_scope scope;
    napi_value obj;
    if (api.napi_open_handle_scope(env, &scope) != napi_ok) return false;
    bool ok = api.napi_get_element(env, v, i, &obj) == napi_ok && source(env, obj, &s->items[i], hosted);
    api.napi_close_handle_scope(env, scope);
    if (!ok) return false;
  }
  return true;
}

static bool environment(napi_env env, napi_value obj, Git *git) {
  napi_value keys;
  uint32_t count;
  if (api.napi_get_property_names(env, obj, &keys) != napi_ok)
    return fail(env, "ObjectExpected", "Failed to get property names", "GitIndex.env");
  if (!length(env, keys, &count, "GitIndex.env")) return false;
  git->env = calloc((size_t)count + 1, sizeof(char *));
  if (!git->env) return oom(env);
  for (uint32_t i = 0; i < count; i++) {
    Text k = {0}, v = {0};
    napi_value key, value;
    bool ok = api.napi_get_element(env, keys, i, &key) == napi_ok && text(env, key, &k, "GitIndex.env") &&
              api.napi_get_property(env, obj, key, &value) == napi_ok && text(env, value, &v, "GitIndex.env");
    if (ok) {
      git->env[i] = malloc(k.len + v.len + 2);
      if (!git->env[i])
        ok = oom(env);
      else
        snprintf(git->env[i], k.len + v.len + 2, "%s=%s", k.ptr, v.ptr);
      if (strlen(k.ptr) != k.len || strlen(v.ptr) != v.len || strchr(k.ptr, '=')) git->program.len = 0;
    }
    free(k.ptr);
    free(v.ptr);
    if (!ok) return false;
  }
  return true;
}

static bool git_input(napi_env env, napi_value obj, Git *g) {
  napi_value v;
  Strings args = {0};
  if (!get(env, obj, "program", false, &v) || !text(env, v, &g->program, "GitIndex.program") ||
      !get(env, obj, "args", false, &v) || !words_strings(env, v, &args, "GitIndex.args")) {
    words_free_strings(&args);
    return false;
  }
  g->args = calloc((size_t)args.count + 2, sizeof(char *));
  if (!g->args) {
    words_free_strings(&args);
    return oom(env);
  }
  g->args[0] = g->program.ptr;
  for (uint32_t i = 0; i < args.count; i++) {
    g->args[i + 1] = args.items[i].ptr;
    if (strlen(args.items[i].ptr) != args.items[i].len) g->program.len = 0;
  }
  free(args.items);
  return get(env, obj, "env", false, &v) && environment(env, v, g) && get(env, obj, "entries", false, &v) &&
         text(env, v, &g->entries, "GitIndex.entries") && get(env, obj, "before", false, &v) &&
         (api.napi_get_value_double(env, v, &g->before) == napi_ok ||
          numeric(env, v, "f64", "GitIndex.before")) &&
         get(env, obj, "converted", false, &v) && words_strings(env, v, &g->converted, "GitIndex.converted");
}

bool words_inputs(napi_env env, napi_value *v, Inputs *in) {
  return text(env, v[0], &in->root, NULL) && words_strings(env, v[1], &in->paths, NULL) &&
         words_number(env, v[2], &in->ticket, NULL) &&
         (!present(env, v[3]) || sources(env, v[3], &in->buffers, false)) &&
         (!(in->has_budget = present(env, v[4])) || words_number(env, v[4], &in->budget, NULL)) &&
         (!present(env, v[5]) || git_input(env, v[5], &in->git)) &&
         (!(in->supplied = present(env, v[6])) || sources(env, v[6], &in->hosted, true));
}

static void free_sources(Sources s) {
  if (s.items)
    for (uint32_t i = 0; i < s.count; i++) {
      free(s.items[i].path.ptr);
      free(s.items[i].content.ptr);
      free(s.items[i].version.ptr);
    }
  free(s.items);
}

void words_free_inputs(Inputs *in) {
  free(in->root.ptr);
  words_free_strings(&in->paths);
  free_sources(in->buffers);
  free_sources(in->hosted);
  Git *g = &in->git;
  if (g->args)
    for (size_t i = 1; g->args[i]; i++)
      free(g->args[i]);
  if (g->env)
    for (size_t i = 0; g->env[i]; i++)
      free(g->env[i]);
  free(g->args);
  free(g->env);
  free(g->program.ptr);
  free(g->entries.ptr);
  words_free_strings(&g->converted);
}
