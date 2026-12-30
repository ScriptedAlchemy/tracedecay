#ifndef TRACEDECAY_NODE_WORDS_H
#define TRACEDECAY_NODE_WORDS_H
#include "node_api_internal.h"
#include <stdlib.h>
#include <string.h>
#include <stdatomic.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
typedef SRWLOCK WordLock;
static inline void lock(WordLock *m) { AcquireSRWLockExclusive(m); }
static inline void unlock(WordLock *m) { ReleaseSRWLockExclusive(m); }
#else
#include <pthread.h>
typedef pthread_mutex_t WordLock;
static inline void lock(WordLock *m) { pthread_mutex_lock(m); }
static inline void unlock(WordLock *m) { pthread_mutex_unlock(m); }
#endif

#ifndef _WIN32
#include "engine/blood/engine.h"
#else
typedef struct {
  uint64_t head;
} engine_RefreshDirectory;
typedef struct {
  uint64_t key, size, stamp, flags;
} engine_WordRow;
typedef struct {
  uint64_t context, cancelled, expired, read, vocabulary, list, create, live, retain, release;
} engine_RefreshHost;
typedef struct engine_NodeValues engine_NodeValues;
typedef struct {
  uint64_t address, length;
} engine_WordPath;
typedef struct {
  uint64_t editor, hosted, blob, length, changed, modified, inode, size;
} engine_WordSource;
typedef struct {
  uint64_t size, inode, device, changed, modified, regular, exists;
} engine_WordStat;
#endif
extern int32_t blood_last_trap_code(void);
extern uint64_t td_control_open(void);
extern void td_control_close(uint64_t);
extern uint32_t td_control_is_cancelled(uint64_t, uint64_t);
extern bool td_register_refresh(engine_RefreshDirectory *, uint64_t, uint64_t);
extern void td_retire_refresh(engine_RefreshDirectory *, uint64_t);
extern uint32_t td_cancel_refresh(engine_RefreshDirectory *, uint64_t, uint64_t, uint64_t);
extern uint64_t td_checkout_select(uint64_t, const uint8_t *, size_t, uint64_t);
extern void td_checkout_drop(uint64_t, uint64_t);
extern bool td_checkout_known(uint64_t, uint64_t, bool, const uint8_t *, size_t, uint64_t, uint64_t);
extern uint32_t td_checkout_bytes(const uint8_t *, size_t, uint8_t *, size_t);
extern uint64_t td_pool_open(void);
extern void td_pool_drop(uint64_t, uint64_t);
extern void td_drop_words(uint32_t *);
extern uint64_t td_vocabulary_open(void);
extern void td_vocabulary_drop(uint64_t);
extern int32_t td_word_blob_size(const uint8_t *, size_t, const uint8_t *, size_t);
extern bool td_word_sources(const engine_WordPath *, size_t, const engine_WordPath *, size_t,
                            const engine_WordPath *, size_t, bool, const engine_WordPath *, size_t,
                            const uint8_t *, size_t, uint64_t, uint64_t *, size_t, engine_WordSource *,
                            size_t);
extern uint32_t td_word_disk(uint64_t, uint64_t, const engine_WordSource *, const engine_WordStat *, bool,
                             uint64_t, double, engine_WordRow *);
extern uint32_t td_word_refresh(const uint64_t *, size_t, uint64_t, uint64_t, uint64_t,
                                const engine_RefreshHost *);
extern uint32_t td_word_read(uint64_t, const engine_WordRow *, const uint8_t *, size_t, bool, const uint8_t *,
                             size_t, const uint8_t *, size_t, bool);
extern int32_t td_word_query(const engine_NodeValues *, uint64_t, const uint64_t *, size_t, uint64_t,
                             uint64_t, uint32_t, const uint8_t *, size_t, const uint64_t *, size_t,
                             uint64_t *);

#define api td_node_api
#define BYTES(s) (const uint8_t *)(s).ptr, (s).len
typedef struct {
  char *ptr;
  size_t len;
} Text;
typedef struct {
  Text *items;
  uint32_t count;
} Strings;
typedef struct {
  Text path, content, version;
  uint32_t size;
  bool missing;
} Source;
typedef struct {
  Source *items;
  uint32_t count;
} Sources;
typedef struct {
  Text program, entries;
  char **args, **env;
  Strings converted;
  double before;
} Git;
typedef struct {
  Text root;
  Strings paths;
  Sources buffers, hosted;
  Git git;
  uint32_t ticket, budget;
  bool has_budget, supplied;
} Inputs;

typedef struct {
  uint64_t handle;
  atomic_uint owners;
} Vocabulary;
typedef struct {
  uint64_t checkout, pool;
  Vocabulary *vocab;
} Storage;
typedef struct {
  Storage storage;
  engine_RefreshDirectory tickets;
  WordLock work, directory;
  unsigned owners; // Only the JS thread releases jobs or the wrapped index.
  napi_env env;
  napi_ref constructor;
} Index;
typedef struct View View;
typedef struct Reader Reader;
typedef struct {
  Index *index;
  Inputs inputs;
  uint64_t control, deadline, *keys;
  bool registered, cancelled;
  Reader *reader;
  View *view;
  _Atomic(const char *) error;
  atomic_uint from_git;
  atomic_int trap;
} Refresh;

napi_value words_throw(napi_env env, const char *code, const char *message);
bool words_number(napi_env, napi_value, uint32_t *, const char *);
bool words_strings(napi_env, napi_value, Strings *, const char *);
void words_free_strings(Strings *);
bool words_inputs(napi_env, napi_value *, Inputs *);
void words_free_inputs(Inputs *);
bool words_prepare(Refresh *);
void words_finish(Refresh *);
uint32_t words_read(uint64_t, uint64_t, uint64_t, uint64_t);
uint64_t words_now(void);
uint64_t words_parallelism(void);
bool words_checked(Refresh *);
#endif
