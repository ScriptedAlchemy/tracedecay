// A refresh holds an index owner until Node has settled the promise. Directory
// operations never wait for a disk read. Views retain only the vocabulary and
// immutable rows, so clearing the index cannot invalidate an earlier answer.
#include "words.h"
#include <stdio.h>
#ifdef __GLIBC__
#include <malloc.h>
#endif

typedef struct {
  uint32_t *data;
  size_t count;
} Column;
struct View {
  Vocabulary *vocab;
  uint64_t *pins;
  size_t count, words;
  Column columns[4];
  uint32_t changed, from_git, pending;
  double bytes;
};

// Blood borrows the first two words through the pin.
typedef struct {
  uint64_t address, count;
  atomic_uint owners;
} Pin;
static uint64_t create(uint64_t address, uint64_t count) {
  Pin *p = malloc(sizeof *p);
  if (!p) return 0;
  p->address = address;
  p->count = count;
  atomic_init(&p->owners, 1);
  return (uint64_t)p;
}
static bool live(uint64_t pin) { return atomic_load(&((Pin *)pin)->owners) > 1; }
static uint64_t retain(uint64_t pin) {
  atomic_fetch_add(&((Pin *)pin)->owners, 1);
  return pin;
}
static void release(uint64_t pin) {
  Pin *p = (Pin *)pin;
  if (p && atomic_fetch_sub(&p->owners, 1) == 1) {
    td_drop_words((uint32_t *)p->address);
    free(p);
  }
}
static void drop_vocab(Vocabulary *v) {
  if (v && atomic_fetch_sub(&v->owners, 1) == 1) {
    if (v->handle) td_vocabulary_drop(v->handle);
    free(v);
  }
}
static void drop_storage(Storage s) {
  if (s.checkout) td_checkout_drop(s.checkout, (uint64_t)release);
  if (s.pool) td_pool_drop(s.pool, (uint64_t)release);
  drop_vocab(s.vocab);
}
static void drop_index(napi_env env, void *data, void *hint) {
  (void)hint;
  Index *index = data;
  if (--index->owners) return;
  drop_storage(index->storage);
  if (index->constructor) api.napi_delete_reference(env, index->constructor);
#ifndef _WIN32
  pthread_mutex_destroy(&index->directory);
  pthread_mutex_destroy(&index->work);
#endif
  free(index);
}
static void drop_view(napi_env env, void *data, void *hint) {
  (void)env;
  (void)hint;
  View *v = data;
  if (!v) return;
  for (size_t i = 0; i < v->count; i++)
    release(v->pins[i]);
  free(v->pins);
  for (size_t i = 0; i < 4; i++)
    free(v->columns[i].data);
  drop_vocab(v->vocab);
  free(v);
}

static uint32_t list(uint64_t ctx, const uint32_t *sizes, size_t ns, const uint32_t *left, size_t nl,
                     const uint32_t *data, size_t nd, const uint32_t *links, size_t nk, const uint64_t *pins,
                     size_t count, uint64_t pending, uint64_t changed, uint64_t bytes, size_t words) {
  Refresh *r = (Refresh *)ctx;
  View *v = r->view = calloc(1, sizeof *v);
  if (!v) return 0;
  const uint32_t *values[] = {sizes, left, data, links};
  size_t lengths[] = {ns, nl, nd, nk};
  for (size_t i = 0; i < 4; i++) {
    if (!lengths[i]) continue;
    Column *c = &v->columns[i];
    c->count = lengths[i];
    c->data = calloc(c->count, sizeof(uint32_t));
    if (!c->data) return 0;
    memcpy(c->data, values[i], c->count * sizeof(uint32_t));
  }
  v->pins = calloc(count, sizeof(uint64_t));
  if (count && !v->pins) return 0;
  for (size_t i = 0; i < count; i++)
    if (pins[i]) v->pins[i] = retain(pins[i]);
  v->count = count;
  v->vocab = r->index->storage.vocab;
  atomic_fetch_add(&v->vocab->owners, 1);
  v->words = words;
  v->pending = (uint32_t)pending;
  v->changed = (uint32_t)changed;
  v->from_git = atomic_load(&r->from_git);
  v->bytes = (double)bytes;
  return 1;
}

static uint32_t load_byte(uint64_t address) { return atomic_load((_Atomic uint8_t *)address); }
static uint32_t exchange_byte(uint64_t address, uint32_t expected, uint32_t desired) {
  uint8_t before = (uint8_t)expected;
  return atomic_compare_exchange_strong((_Atomic uint8_t *)address, &before, (uint8_t)desired);
}
bool words_checked(Refresh *r) {
  int32_t code = blood_last_trap_code();
  if (code) atomic_store(&r->trap, code);
  return !code;
}
static uint32_t stopped(uint64_t ctx) {
  Refresh *r = (Refresh *)ctx;
  uint32_t state = td_control_is_cancelled(r->control, (uint64_t)load_byte);
  if (!words_checked(r)) return 0;
  if (state > 1) {
    r->error = "invalid Blood cancellation state";
    return 0;
  }
  return 1 + state;
}
static uint32_t expired(uint64_t ctx) {
  Refresh *r = (Refresh *)ctx;
  return 1 + (r->deadline && words_now() >= r->deadline);
}

static const char *compute(Refresh *r) {
  Storage *s = &r->index->storage;
  Inputs *in = &r->inputs;
  if (in->has_budget) r->deadline = words_now() + (uint64_t)in->budget * 1000000;
  uint64_t head = td_checkout_select(s->checkout, BYTES(in->root), (uint64_t)release);
  if (!words_checked(r) || !head) return "cannot allocate word checkout";
  s->checkout = head;
  if (!s->pool) {
    s->pool = td_pool_open();
    if (!words_checked(r) || !s->pool) return "cannot allocate word pool";
  }
  if (!s->vocab) {
    Vocabulary *v = calloc(1, sizeof *v);
    if (!v) return "cannot allocate word vocabulary";
    atomic_init(&v->owners, 1);
    v->handle = td_vocabulary_open();
    if (!words_checked(r) || !v->handle) {
      drop_vocab(v);
      return "cannot allocate word vocabulary";
    }
    s->vocab = v;
  }
  if (!words_prepare(r)) return "cannot allocate checkout file";
  engine_RefreshHost host = {(uint64_t)r,      (uint64_t)stopped, (uint64_t)expired, (uint64_t)words_read,
                             s->vocab->handle, (uint64_t)list,    (uint64_t)create,  (uint64_t)live,
                             (uint64_t)retain, (uint64_t)release};
  uint32_t status = td_word_refresh(r->keys, in->paths.count, words_parallelism(), head, s->pool, &host);
  if (!words_checked(r) || r->error) return r->error;
  switch (status) {
  case 1:
    if (r->view) return NULL;
    break;
  case 2:
    return "cannot allocate word row";
  case 3:
    return "cannot allocate checkout file";
  case 4:
    return "cannot grow word vocabulary";
  }
  return "incomplete Blood checkout read";
}

static void retire(Refresh *r) {
  if (!r->registered) return;
  lock(&r->index->directory);
  td_retire_refresh(&r->index->tickets, r->control);
  words_checked(r);
  unlock(&r->index->directory);
  r->registered = false;
}
static void run(void *data) {
  Refresh *r = data;
  lock(&r->index->work);
  r->error = compute(r);
  unlock(&r->index->work);
  retire(r);
  r->cancelled = stopped((uint64_t)r) == 2;
  words_finish(r);
  words_free_inputs(&r->inputs);
  r->inputs = (Inputs){0};
#ifdef __GLIBC__
  if (r->view && r->view->changed > 1000) malloc_trim(0);
#endif
}
static void dispose(void *data) {
  Refresh *r = data;
  retire(r);
  if (r->control) td_control_close(r->control);
  words_free_inputs(&r->inputs);
  drop_view(NULL, r->view, NULL);
  drop_index(r->index->env, r->index, NULL);
  free(r);
}

// No JavaScript value can supply a native pointer to the constructor.
static const napi_type_tag view_tag = {0x1123b15b6c824da8ULL, 0x91228dc689938ae6ULL};
static const napi_type_tag index_tag = {0x8836ebfe1fa048ecULL, 0x947340d78a4ce956ULL};
static _Thread_local View **constructing;
static napi_value make_view(napi_env env, napi_callback_info info) {
  napi_value self;
  if (!constructing || !*constructing) {
    api.napi_throw_error(env, NULL, "Class contains no `constructor`, can not new it!");
    return NULL;
  }
  if (api.napi_get_cb_info(env, info, NULL, NULL, &self, NULL) != napi_ok ||
      api.napi_type_tag_object(env, self, &view_tag) != napi_ok ||
      api.napi_wrap(env, self, *constructing, drop_view, NULL, NULL) != napi_ok)
    return NULL;
  *constructing = NULL;
  return self;
}
static uint32_t convert(napi_env env, void *data, napi_value *out) {
  Refresh *r = data;
  char message[80];
  const char *reason = r->error;
  if (r->trap) {
    snprintf(message, sizeof message, "Blood engine trapped (%d)", atomic_load(&r->trap));
    reason = message;
  }
  if (reason)
    *out = td_node_error(env, "GenericFailure", reason);
  else if (r->cancelled)
    *out = td_node_error(env, "Cancelled", "code engine job was cancelled");
  else {
    napi_value ctor;
    if (api.napi_get_reference_value(env, r->index->constructor, &ctor) != napi_ok) return 0;
    constructing = &r->view;
    napi_status status = api.napi_new_instance(env, ctor, 0, NULL, out);
    constructing = NULL;
    return status == napi_ok && !r->view;
  }
  return 2;
}

static void *receiver(napi_env env, napi_callback_info info, napi_value *args, size_t n, void **tag) {
  napi_value self;
  void *ptr = NULL;
  bool matches = false;
  if (api.napi_get_cb_info(env, info, &n, args, &self, tag) != napi_ok ||
      api.napi_check_object_type_tag(env, self, tag ? &view_tag : &index_tag, &matches) != napi_ok ||
      !matches || api.napi_unwrap(env, self, &ptr) != napi_ok) {
    words_throw(env, "InvalidArg", "Invalid receiver");
    return NULL;
  }
  return ptr;
}
static napi_value refresh(napi_env env, napi_callback_info info) {
  napi_value args[7], promise;
  Index *index = receiver(env, info, args, 7, NULL);
  if (!index) return NULL;
  Refresh *r = calloc(1, sizeof *r);
  if (!r) return words_throw(env, "GenericFailure", "cannot allocate Blood job control");
  atomic_init(&r->error, NULL);
  atomic_init(&r->from_git, 0);
  atomic_init(&r->trap, 0);
  r->index = index;
  index->owners++;
  if (!words_inputs(env, args, &r->inputs)) {
    dispose(r);
    return NULL;
  }
  r->control = td_control_open();
  if (!words_checked(r) || !r->control) {
    dispose(r);
    return words_throw(env, "GenericFailure", "cannot allocate Blood job control");
  }
  lock(&index->directory);
  r->registered = td_register_refresh(&index->tickets, r->inputs.ticket, r->control);
  words_checked(r);
  unlock(&index->directory);
  if (r->trap || !r->registered) {
    dispose(r);
    return words_throw(env, "GenericFailure", "cannot allocate Blood refresh ticket");
  }
  if (!td_node_queue(env, r, run, convert, dispose, &promise))
    return words_throw(env, "GenericFailure", "Blood node queue could not schedule code engine work");
  return promise;
}

static napi_value cancel(napi_env env, napi_callback_info info) {
  napi_value arg;
  Index *index = receiver(env, info, &arg, 1, NULL);
  uint32_t ticket;
  if (!index || !words_number(env, arg, &ticket, NULL)) return NULL;
  lock(&index->directory);
  uint32_t status = td_cancel_refresh(&index->tickets, ticket, (uint64_t)load_byte, (uint64_t)exchange_byte);
  unlock(&index->directory);
  if (blood_last_trap_code() || (status != 1 && status != 2))
    return words_throw(env, "GenericFailure", "invalid Blood refresh signal");
  return NULL;
}
static void discard(void *data) {
  Storage *s = data;
  drop_storage(*s);
  *s = (Storage){0};
}
static uint32_t cleared(napi_env env, void *data, napi_value *out) {
  (void)data;
  return api.napi_get_undefined(env, out) == napi_ok;
}
static void free_storage(void *data) {
  discard(data);
  free(data);
}
static napi_value clear(napi_env env, napi_callback_info info) {
  Index *index = receiver(env, info, NULL, 0, NULL);
  if (!index) return NULL;
  Storage *s = malloc(sizeof *s);
  if (!s) return words_throw(env, "GenericFailure", "cannot allocate checkout cleanup");
  lock(&index->work);
  *s = index->storage;
  index->storage = (Storage){0};
  unlock(&index->work);
  napi_value ignored;
  if (!td_node_queue(env, s, discard, cleared, free_storage, &ignored))
    return words_throw(env, "GenericFailure", "Blood node queue could not schedule code engine work");
  return NULL;
}

static napi_value property(napi_env env, napi_callback_info info) {
  void *tag;
  View *v = receiver(env, info, NULL, 0, &tag);
  if (!v) return NULL;
  napi_value result;
  size_t which = (size_t)tag;
  napi_status status;
  if (which < 4) {
    Column c = v->columns[which];
    status = td_node_typed_array(env, c.data, c.count, true, &result);
  } else {
    double values[] = {v->changed, v->from_git, v->pending, v->bytes};
    status = api.napi_create_double(env, values[which - 4], &result);
  }
  return status == napi_ok ? result
                           : words_throw(env, "GenericFailure", "cannot construct word query result");
}

static napi_value query(napi_env env, napi_callback_info info) {
  void *tag;
  napi_value arg;
  View *v = receiver(env, info, &arg, 1, &tag);
  if (!v) return NULL;
  Strings parts = {0};
  if (!words_strings(env, arg, &parts, NULL)) {
    words_free_strings(&parts);
    return NULL;
  }
  uint32_t mode = (uint32_t)(uintptr_t)tag;
  size_t count = mode == 1 && parts.count > 8 ? 8 : parts.count;
  size_t n = 0;
  for (size_t i = 0; i < count; i++)
    n += parts.items[i].len;
  uint8_t *phrase = malloc(n + 1);
  uint64_t *ends = calloc(count + 1, sizeof *ends);
  uint64_t result = 0;
  int32_t status = -1;
  if (phrase && ends) {
    size_t at = 0;
    for (size_t i = 0; i < count; i++) {
      memcpy(phrase + at, parts.items[i].ptr, parts.items[i].len);
      ends[i] = at += parts.items[i].len;
    }
    status = td_word_query(td_node_values(), (uint64_t)env, v->pins, v->count, v->vocab->handle, v->words,
                           mode, phrase, n, ends, count, &result);
    if (blood_last_trap_code()) status = -1;
  }
  free(ends);
  free(phrase);
  words_free_strings(&parts);
  if (!status && result) return (napi_value)result;
  return words_throw(env, "GenericFailure",
                     status > 0 ? "cannot construct word query result" : "invalid word query result");
}

static napi_value make_index(napi_env env, napi_callback_info info) {
  napi_value self, ctor, target;
  void *data;
  if (api.napi_get_cb_info(env, info, NULL, NULL, &self, &data) != napi_ok ||
      api.napi_get_new_target(env, info, &target) != napi_ok || !target ||
      api.napi_get_reference_value(env, data, &ctor) != napi_ok)
    return words_throw(env, "InvalidArg", "WordIndex requires new");
  Index *index = calloc(1, sizeof *index);
  if (!index) goto failed;
#ifndef _WIN32
  if (pthread_mutex_init(&index->work, NULL)) {
    free(index);
    goto failed;
  }
  if (pthread_mutex_init(&index->directory, NULL)) {
    pthread_mutex_destroy(&index->work);
    free(index);
    goto failed;
  }
#endif
  index->owners = 1;
  index->env = env;
  if (api.napi_create_reference(env, ctor, 1, &index->constructor) == napi_ok &&
      api.napi_type_tag_object(env, self, &index_tag) == napi_ok &&
      api.napi_wrap(env, self, index, drop_index, NULL, NULL) == napi_ok)
    return self;
  drop_index(env, index, NULL);
failed:
  return words_throw(env, "GenericFailure", "cannot allocate word index");
}
static void drop_constructor(napi_env env, void *data, void *hint) {
  (void)hint;
  api.napi_delete_reference(env, data);
}

#define METHOD(key, fn, id)                                                                                  \
  {.utf8name = key, .method = fn, .attributes = napi_default_method, .data = (void *)(id)}
#define GET(key, id)                                                                                         \
  {.utf8name = key, .getter = property, .attributes = napi_configurable, .data = (void *)(id)}
bool words_host_register(napi_env env, napi_value exports) {
  napi_property_descriptor view_methods[] = {METHOD("data", property, 2),
                                             METHOD("holders", query, 2),
                                             METHOD("holdingParts", query, 1),
                                             METHOD("leftOut", property, 1),
                                             METHOD("links", property, 3),
                                             METHOD("rank", query, 0),
                                             METHOD("sizes", property, 0),
                                             GET("changed", 4),
                                             GET("fromGit", 5),
                                             GET("pending", 6),
                                             GET("bytes", 7)};
  napi_property_descriptor index_methods[] = {METHOD("cancel", cancel, 0), METHOD("clear", clear, 0),
                                              METHOD("refresh", refresh, 0)};
  napi_value view, index;
  napi_ref ctor;
  if (api.napi_define_class(env, "WordView", NAPI_AUTO_LENGTH, make_view, NULL,
                            sizeof view_methods / sizeof *view_methods, view_methods, &view) != napi_ok ||
      api.napi_create_reference(env, view, 1, &ctor) != napi_ok)
    return false;
  if (api.napi_define_class(env, "WordIndex", NAPI_AUTO_LENGTH, make_index, ctor,
                            sizeof index_methods / sizeof *index_methods, index_methods, &index) != napi_ok ||
      api.napi_add_finalizer(env, index, ctor, drop_constructor, NULL, NULL) != napi_ok) {
    api.napi_delete_reference(env, ctor);
    return false;
  }
  return api.napi_set_named_property(env, exports, "WordView", view) == napi_ok &&
         api.napi_set_named_property(env, exports, "WordIndex", index) == napi_ok;
}
