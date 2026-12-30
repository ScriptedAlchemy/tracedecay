// Reads the files that one engine call supplies. Blood judges each JavaScript
// value before the next is read, so a refused row costs no more than its path.
#include "node_api_internal.h"

#ifndef _WIN32
#include "engine/blood/engine.h"
#endif
extern bool td_open_inputs(uint64_t fresh, uint64_t retained, uint64_t context, uint64_t refuse, uint64_t *inputs);
extern bool td_input_path(uint64_t inputs, uint64_t length, uint64_t context, uint64_t fill, uint64_t refuse);
extern bool td_input_source(uint64_t inputs, uint64_t length, uint64_t context, uint64_t fill, uint64_t refuse);
extern bool td_input_digest(uint64_t inputs, uint64_t length, uint64_t context, uint64_t fill, uint64_t refuse);
extern void td_input_rank(uint64_t inputs, uint32_t rank);

typedef struct {
  napi_env env;
  napi_value value;
  uint64_t inputs;
  TdFailure *failure;
} Reader;

typedef bool (*Accept)(uint64_t inputs, uint64_t length, uint64_t context, uint64_t fill, uint64_t refuse);

// Node replaces a lone surrogate, so the text is always UTF-8. The buffer has
// room for the NUL that Node writes after it.
static bool fill(uint64_t context, uint8_t *text, size_t size) {
  Reader *reader = (Reader *)context;
  size_t length;
  napi_status status = td_node_api.napi_get_value_string_utf8(reader->env, reader->value, (char *)text, size, &length);
  return td_node_ok(status, reader->failure, "");
}

static void refuse(uint64_t context, const uint8_t *reason, size_t length) {
  Reader *reader = (Reader *)context;
  td_fail(reader->failure, TD_INVALID, "%.*s", (int)length, (const char *)reason);
}

static bool answered(Reader *reader, bool accepted) {
  if (!td_blood_ok(reader->failure)) return false;
  if (!accepted && !reader->failure->code) td_fail(reader->failure, TD_GENERIC, "invalid source input");
  return accepted;
}

// Only the length is read before Blood decides about the text.
static bool text(Reader *reader, napi_value row, const char *name, Accept accept) {
  size_t length;
  return td_property(reader->env, row, name, napi_string, false, &reader->value, reader->failure) &&
         td_node_ok(td_node_api.napi_get_value_string_utf8(reader->env, reader->value, NULL, 0, &length),
                    reader->failure, "") &&
         answered(reader, accept(reader->inputs, length, (uint64_t)reader, (uint64_t)fill, (uint64_t)refuse));
}

static bool rank(Reader *reader, napi_value row) {
  napi_value value;
  uint32_t number;
  if (!td_property(reader->env, row, "pathRank", napi_number, true, &value, reader->failure)) return false;
  if (!value) return true;
  if (!td_node_ok(td_node_api.napi_get_value_uint32(reader->env, value, &number), reader->failure, "")) return false;
  td_input_rank(reader->inputs, number);
  return td_blood_ok(reader->failure);
}

static bool rows(Reader *reader, napi_value list, uint32_t count, const char *name, Accept accept) {
  for (uint32_t i = 0; i < count; i++) {
    napi_handle_scope scope;
    napi_value row;
    if (!td_node_ok(td_node_api.napi_open_handle_scope(reader->env, &scope), reader->failure, "")) return false;
    bool read = td_element(reader->env, list, i, &row, reader->failure) &&
                text(reader, row, "path", td_input_path) && text(reader, row, name, accept) && rank(reader, row);
    // A pending exception does not stop this call.
    td_node_api.napi_close_handle_scope(reader->env, scope);
    if (!read) return false;
  }
  return true;
}

uint64_t td_node_sources(napi_env env, napi_value files, uint32_t fresh, napi_value retained, uint32_t reused) {
  TdFailure failure = {0};
  Reader reader = {.env = env, .failure = &failure};
  bool opened = td_open_inputs(fresh, reused, (uint64_t)&reader, (uint64_t)refuse, &reader.inputs);
  if (answered(&reader, opened) && !reader.inputs) {
    td_fail(&failure, TD_GENERIC, "cannot allocate a source file");
  }
  if (reader.inputs && rows(&reader, files, fresh, "source", td_input_source) &&
      rows(&reader, retained, reused, "digest", td_input_digest)) {
    return reader.inputs;
  }
  td_release_inputs(reader.inputs);
  td_throw(env, &failure);
  return 0;
}
