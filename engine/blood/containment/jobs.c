// A trap must end its own job only. This links the engine of the addon and makes
// the parser report one node that ends far behind its source, at each place in
// turn where Blood asks for an end. Some of them slice the source by it and
// trap. After every trap the published generation answers as before, and its
// files can be reused.
#include <stdarg.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "engine/blood/engine.h"

int32_t blood_last_trap_code(void);
uint32_t td_load_byte(uint64_t address);

typedef struct {
    uint32_t context[4];
    const void *id, *tree;
} Node;

// The look at an end that gets a wrong answer, counted from one. Zero is none.
static size_t looks, wrong;

uint32_t __real_ts_node_end_byte(Node node);
uint32_t __wrap_ts_node_end_byte(Node node) { return ++looks == wrong ? UINT32_MAX : __real_ts_node_end_byte(node); }

static void check(bool passed, const char *what, const char *detail) {
    if (passed) return;
    printf("failed: %s: %s\n", what, detail ? detail : "");
    exit(1);
}

// An answer is rendered as text. A value is one growing string.
typedef struct {
    char *text;
    size_t length;
} Value;

static void append(Value *value, const char *format, ...) {
    va_list arguments, again;
    va_start(arguments, format);
    va_copy(again, arguments);
    size_t added = (size_t)vsnprintf(NULL, 0, format, arguments);
    value->text = realloc(value->text, value->length + added + 1);
    if (!value->text) exit(1);
    vsnprintf(value->text + value->length, added + 1, format, again);
    value->length += added;
    va_end(again);
    va_end(arguments);
}

static Value *create(Value **out) {
    *out = calloc(1, sizeof **out);
    if (!*out) exit(1);
    append(*out, "%s", "");
    return *out;
}

static int32_t put_text(uint64_t env, const char *text, size_t length, Value **out) {
    (void)env;
    append(create(out), "%.*s", (int)length, text);
    return 0;
}

static int32_t put_number(uint64_t env, uint32_t number, Value **out) {
    (void)env;
    append(create(out), "%u", number);
    return 0;
}

static int32_t put_flag(uint64_t env, bool flag, Value **out) {
    (void)env;
    append(create(out), "%s", flag ? "true" : "false");
    return 0;
}

static int32_t put_record(uint64_t env, Value **keys, size_t key_count, Value **values, size_t count, Value **out) {
    (void)env;
    (void)key_count;
    create(out);
    append(*out, "{");
    for (size_t i = 0; i < count; i++)
        if (values[i]) append(*out, "%s=%s;", keys[i]->text, values[i]->text);
    append(*out, "}");
    return 0;
}

static int32_t put_list(uint64_t env, uint64_t count, Value **out) {
    (void)env;
    append(create(out), "%llu:", (unsigned long long)count);
    return 0;
}

static int32_t put_element(uint64_t env, Value *list, uint64_t index, Value *value) {
    (void)env;
    (void)index;
    append(list, "%s,", value ? value->text : "-");
    return 0;
}

static int32_t enter_scope(uint64_t env, uint64_t *scope) {
    (void)env;
    *scope = 1;
    return 0;
}

static int32_t leave_scope(uint64_t env, uint64_t scope) {
    (void)env;
    (void)scope;
    return 0;
}

static int32_t put_words(uint64_t env, const uint32_t *words, size_t count, bool wide, Value **out) {
    (void)env;
    (void)wide;
    create(out);
    for (size_t i = 0; i < count; i++) append(*out, "%u ", words[i]);
    return 0;
}

static int32_t put_failure(uint64_t env, const char *code, size_t code_length, const char *text, size_t length, Value **out) {
    (void)env;
    append(create(out), "%.*s: %.*s", (int)code_length, code, (int)length, text);
    return 0;
}

static const engine_AnswerValues values = {
    .text = (uint64_t)put_text, .number = (uint64_t)put_number, .flag = (uint64_t)put_flag,
    .record = (uint64_t)put_record, .list = (uint64_t)put_list, .element = (uint64_t)put_element,
    .open = (uint64_t)enter_scope, .close = (uint64_t)leave_scope, .words = (uint64_t)put_words,
    .failure = (uint64_t)put_failure,
};

static uint32_t exchange(uint64_t address, uint32_t expected, uint32_t desired) {
    uint8_t held = (uint8_t)expected;
    return __atomic_compare_exchange_n((uint8_t *)address, &held, (uint8_t)desired, false, __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE);
}

typedef bool Entry(const engine_JobGrant *, const engine_EngineRequest *, uint64_t *);
enum { READ = 1, INDEX = 2, FINISHED = 1, REFUSED = 4 };

typedef struct {
    Entry *entry;
    engine_EngineRequest request;
    uint64_t answer;
    int32_t trap;
} Job;

static bool work(uint64_t context, const engine_JobGrant *grant) {
    Job *job = (Job *)context;
    bool succeeded = job->entry(grant, &job->request, &job->answer);
    job->trap = blood_last_trap_code();
    return succeeded;
}

static uint64_t owner;

typedef struct {
    uint32_t status;
    // Of an entry that could not store an answer.
    int32_t trap;
    const char *text;
} Outcome;

// Runs one job as the addon does. The text is its answer or its error.
static Outcome run(Job job, uint32_t operation) {
    uint64_t grant[2] = {0};
    check(td_admit_job(owner, false, grant, 2) == 1, "the engine admits the next job", NULL);
    looks = 0;
    uint32_t status = td_execute(grant[0], operation, td_available_processors(), (uint64_t)&job, (uint64_t)work, grant[1],
                                 (uint64_t)td_load_byte, (uint64_t)exchange, 0);
    check(status == FINISHED || status == REFUSED, "a job finishes or is refused", NULL);
    Value *value = NULL;
    bool rejected = false;
    if (job.answer)
        check(td_settle_job(&values, 0, status, job.answer, &rejected, (uint64_t *)&value) == 0 && value, "an answer settles", NULL);
    td_release_answer(job.answer);
    td_retire_job(owner, (uint64_t)td_memory_trim);
    return (Outcome){status, job.trap, value ? value->text : ""};
}

static const char *finished(Outcome outcome, const char *what) {
    check(outcome.status == FINISHED, what, outcome.text);
    return outcome.text;
}

typedef struct {
    const char *path, *source, *digest;
} File;

static bool fill(uint64_t context, uint8_t *text, size_t size) {
    memcpy(text, (const char *)context, size);
    return true;
}

static void refuse(uint64_t context, const uint8_t *reason, size_t length) {
    printf("failed: a source is refused: %.*s for %s\n", (int)length, (const char *)reason, (const char *)context);
    exit(1);
}

// A file with a digest keeps the source that the engine already holds.
static Outcome index_files(const File *files, size_t count) {
    Job job = {.entry = td_job_index};
    size_t kept = 0;
    for (size_t i = 0; i < count; i++) kept += files[i].digest != NULL;
    check(td_open_inputs(count - kept, kept, 0, (uint64_t)refuse, &job.request.files), "inputs open", NULL);
    for (size_t i = 0; i < count; i++) {
        const char *path = files[i].path, *body = files[i].digest ? files[i].digest : files[i].source;
        check(td_input_path(job.request.files, strlen(path), (uint64_t)path, (uint64_t)fill, (uint64_t)refuse), "a path is read", path);
        check((files[i].digest ? td_input_digest : td_input_source)(job.request.files, strlen(body), (uint64_t)body,
                                                                    (uint64_t)fill, (uint64_t)refuse), "a file is read", path);
    }
    return run(job, INDEX);
}

static const char *facts(void) {
    Job job = {.entry = td_job_facts};
    job.request.resolve = true;
    return finished(run(job, READ), "facts answer");
}

static Outcome syntax(const char *path) {
    Job job = {.entry = td_job_syntax};
    job.request.source.path = (engine_ReportText){(uint64_t)path, strlen(path)};
    return run(job, READ);
}

// The digest that `facts` states for `path`.
static const char *digest_of(const char *answer, const char *path) {
    char row[256];
    snprintf(row, sizeof row, "{path=%s;digest=", path);
    const char *found = strstr(answer, row);
    check(found != NULL, "facts list a file with its digest", path);
    found += strlen(row);
    return strndup(found, strcspn(found, ";"));
}

static engine_ReportText text(const char *value) { return (engine_ReportText){(uint64_t)value, strlen(value)}; }

int main(void) {
    engine_EngineScope scope = {text("fixture.trap"), text("repository.fixture"), text("checkout")};
    check(td_open_engine(&scope, &owner), "the engine opens", NULL);
    File library = {"lib.rs", "pub fn target() {}\npub fn caller() { target(); }\n", NULL};
    // The repair of these files blanks `LIB_API` by the offsets of its node.
#define WRAPPED(name) "LIB_BEGIN_NAMESPACE\nLIB_API const std::category& " name \
                      "() noexcept { return readCategory(); }\nLIB_END_NAMESPACE\n"
    File wrapped = {"get.cpp", WRAPPED("get"), NULL};
    File added = {"next.cpp", WRAPPED("next"), NULL};
    finished(index_files((File[]){library, wrapped}, 2), "the first index");
    const char *before = facts();
    const char *tree = finished(syntax(wrapped.path), "the first syntax");
    check(strstr(tree, "state=rows;") != NULL, "a file has its syntax", tree);
    library.digest = digest_of(before, library.path);
    wrapped.digest = digest_of(before, wrapped.path);
    const File kept[] = {library, wrapped}, all[] = {library, wrapped, added};

    // In the work on one file of an index.
    size_t traps = 0;
    for (size_t at = 1;; at++) {
        wrong = at;
        Outcome outcome = index_files(all, 3);
        wrong = 0;
        if (looks < at) break;
        if (outcome.status == REFUSED) {
            traps++;
            check(strstr(outcome.text, "GenericFailure: code-index source file \"next.cpp\" (sha256:") == outcome.text &&
                  strstr(outcome.text, ") panicked: code-index parallel worker runtime failed: code-index worker unit 0 "
                                       "panicked: Blood trap ") != NULL, "the error names the file and the trap", outcome.text);
            check(strcmp(facts(), before) == 0, "the generation answers as before", outcome.text);
            check(strcmp(finished(syntax(wrapped.path), "syntax after a trap"), tree) == 0, "a file keeps its syntax", outcome.text);
        }
        finished(index_files(kept, 2), "an index of the kept files");
        check(strcmp(facts(), before) == 0, "the kept files make the same generation", NULL);
    }
    check(traps > 0, "an index traps", NULL);
    finished(index_files(all, 3), "an index of the file that trapped");
    const char *grown = facts();
    check(strstr(grown, "next.cpp::next") != NULL, "the file that trapped has its symbols", grown);
    printf("%zu traps in an index", traps);

    // In a read, outside of any unit.
    traps = 0;
    for (size_t at = 1;; at++) {
        wrong = at;
        Outcome outcome = syntax(wrapped.path);
        wrong = 0;
        if (looks < at) break;
        if (outcome.status == FINISHED) continue;
        traps++;
        check(outcome.trap != 0 && !*outcome.text, "a refused read trapped", outcome.text);
        check(strcmp(finished(syntax(wrapped.path), "syntax after a trap"), tree) == 0, "the next read has the syntax", NULL);
        check(strcmp(facts(), grown) == 0, "the generation answers as before", NULL);
        finished(index_files(kept, 2), "an index of the kept files");
        check(strcmp(facts(), before) == 0, "the kept files make the same generation", NULL);
        finished(index_files(all, 3), "an index of a new file");
        check(strcmp(facts(), grown) == 0, "the new file makes the same generation", NULL);
    }
    check(traps > 0, "a read traps", NULL);
    printf(" and %zu in a read are contained\n", traps);

    enum { CLOSE = 1, FINALIZE = 2 };
    td_signal_job(owner, CLOSE, (uint64_t)td_load_byte, (uint64_t)exchange, (uint64_t)td_memory_trim);
    td_signal_job(owner, FINALIZE, (uint64_t)td_load_byte, (uint64_t)exchange, (uint64_t)td_memory_trim);
    return 0;
}
