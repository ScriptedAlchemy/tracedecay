// Reads the files that one engine call supplies. Blood judges each JavaScript
// value before the next is read, so a refused row costs no more than its path.
#include "node_api_internal.h"

extern bool td_open_inputs(uint64_t fresh, uint64_t retained, bool program, uint64_t context, uint64_t refuse, uint64_t *inputs);
extern bool td_input_path(uint64_t inputs, uint64_t length, uint64_t context, uint64_t fill, uint64_t refuse);
extern bool td_input_source(uint64_t inputs, uint64_t length, uint64_t context, uint64_t fill, uint64_t refuse);
extern bool td_input_digest(uint64_t inputs, uint64_t length, uint64_t context, uint64_t fill, uint64_t refuse);
extern void td_input_rank(uint64_t inputs, uint32_t rank);

typedef struct {
  TdCall *call;
  napi_value value;
  uint64_t inputs;
} Reader;

typedef bool (*Accept)(uint64_t inputs, uint64_t length, uint64_t context, uint64_t fill, uint64_t refuse);

// Node replaces a lone surrogate, so the text is always UTF-8. The buffer has
// room for the NUL that Node writes after it.
static bool fill(uint64_t context, uint8_t *text, size_t size) {
  Reader *reader = (Reader *)context;
  size_t length;
  napi_status status =
      td_node_api.napi_get_value_string_utf8(reader->call->env, reader->value, (char *)text, size, &length);
  return td_node_ok(status, &reader->call->failure, "");
}

static void refuse(uint64_t context, const uint8_t *reason, size_t length) {
  Reader *reader = (Reader *)context;
  td_fail(&reader->call->failure, TD_INVALID, "%.*s", (int)length, (const char *)reason);
}

static bool answered(Reader *reader, bool accepted) {
  TdFailure *failure = &reader->call->failure;
  if (!td_blood_ok(failure)) return false;
  if (!accepted && !failure->code) td_fail(failure, TD_GENERIC, "invalid source input");
  return accepted;
}

// Only the length is read before Blood decides about the text.
static bool text(Reader *reader, napi_value row, const char *name, Accept accept) {
  TdCall *call = reader->call;
  size_t length;
  return td_property(call, row, name, napi_string, false, &reader->value) &&
         td_node_ok(td_node_api.napi_get_value_string_utf8(call->env, reader->value, NULL, 0, &length), &call->failure, "") &&
         answered(reader, accept(reader->inputs, length, (uint64_t)reader, (uint64_t)fill, (uint64_t)refuse));
}

static bool rank(Reader *reader, napi_value row) {
  TdCall *call = reader->call;
  napi_value value;
  uint32_t number;
  if (!td_property(call, row, "pathRank", napi_number, true, &value)) return false;
  if (!value) return true;
  if (!td_number(call, value, NULL, &number)) return false;
  td_input_rank(reader->inputs, number);
  return td_blood_ok(&call->failure);
}

static bool rows(Reader *reader, napi_value list, uint32_t count, const char *name, Accept accept) {
  TdCall *call = reader->call;
  for (uint32_t i = 0; i < count; i++) {
    napi_handle_scope scope;
    napi_value row;
    if (!td_node_ok(td_node_api.napi_open_handle_scope(call->env, &scope), &call->failure, "")) return false;
    bool read = td_element(call, list, i, &row) && text(reader, row, "path", td_input_path) &&
                text(reader, row, name, accept) && rank(reader, row);
    // A pending exception does not stop this call.
    td_node_api.napi_close_handle_scope(call->env, scope);
    if (!read) return false;
  }
  return true;
}

uint64_t td_node_sources(TdCall *call, napi_value files, uint32_t fresh, napi_value retained, uint32_t reused, bool program) {
  Reader reader = {.call = call};
  bool opened = td_open_inputs(fresh, reused, program, (uint64_t)&reader, (uint64_t)refuse, &reader.inputs);
  if (answered(&reader, opened) && !reader.inputs) {
    td_fail(&call->failure, TD_GENERIC, "cannot allocate a source file");
  }
  if (reader.inputs && rows(&reader, files, fresh, "source", td_input_source) &&
      rows(&reader, retained, reused, "digest", td_input_digest)) {
    return reader.inputs;
  }
  td_release_inputs(reader.inputs);
  return 0;
}
