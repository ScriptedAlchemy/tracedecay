// Copy all JavaScript inputs before queuing. No worker sees a Node handle or
// a typed array whose backing store the caller can change or detach.
#include "words.h"
#include <stdio.h>

bool words_strings(TdCall *call, napi_value value, const char *field, Strings *out) {
  return (out->items = td_texts(call, value, field, &out->count)) != NULL;
}

static bool buffer(TdCall *call, napi_value row, TdSource *out) {
  napi_value value;
  return td_field(call, row, "path", false, &value) && td_text(call, value, "Buffer.path", &out->path) &&
         td_field(call, row, "text", false, &value) && td_text(call, value, "Buffer.text", &out->bytes);
}

static bool sources(TdCall *call, napi_value value, bool (*read)(TdCall *, napi_value, TdSource *), Sources *out) {
  if (!(out->items = td_rows(call, value, NULL, sizeof *out->items, &out->paths.count)) ||
      !(out->paths.items = td_keep(call, out->paths.count, sizeof *out->paths.items))) return false;
  for (uint32_t i = 0; i < out->paths.count; i++) {
    napi_handle_scope scope;
    napi_value row;
    if (!td_node_ok(api.napi_open_handle_scope(call->env, &scope), &call->failure, "")) return false;
    bool accepted = td_element(call, value, i, &row) && read(call, row, &out->items[i]);
    api.napi_close_handle_scope(call->env, scope);
    if (!accepted) return false;
    out->paths.items[i] = out->items[i].path;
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
    if (!td_element(call, keys, i, &key) || !td_text(call, key, field, &name) ||
        !td_node_ok(api.napi_get_property(env, object, key, &value), &call->failure, "") ||
        !td_text(call, value, field, &held)) return false;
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
  if (!td_field(call, row, "program", false, &value) || !td_text(call, value, "GitIndex.program", &program) ||
      !td_field(call, row, "args", false, &value) || !words_strings(call, value, "GitIndex.args", &args) ||
      !(git->args = td_keep(call, (size_t)args.count + 2, sizeof *git->args))) return false;
  bool usable = program.length && plain(program);
  git->args[0] = CHARS(program);
  for (uint32_t i = 0; i < args.count; i++) {
    git->args[i + 1] = CHARS(args.items[i]);
    usable = usable && plain(args.items[i]);
  }
  if (!td_field(call, row, "env", false, &value) || !environment(call, value, git, &usable) ||
      !td_field(call, row, "entries", false, &value) || !td_text(call, value, "GitIndex.entries", &git->entries) ||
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
  return td_text(call, arguments[0], NULL, &in->root) && words_strings(call, arguments[1], NULL, &in->paths) &&
         td_number(call, arguments[2], NULL, &in->ticket) &&
         (!(buffers = td_given(call, arguments[3])) || sources(call, buffers, buffer, &in->buffers)) &&
         (!(budget = td_given(call, arguments[4])) || (in->has_budget = td_number(call, budget, NULL, &in->budget))) &&
         (!(git = td_given(call, arguments[5])) || git_input(call, git, &in->git)) &&
         (!(hosted = td_given(call, arguments[6])) || (in->supplied = sources(call, hosted, td_checkout_source, &in->hosted)));
}
