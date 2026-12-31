// A trap must end its own job only. This links the engine of the addon and makes
// the parser report one node that ends far behind its source, at each place in
// turn where Blood asks for an end. Some of them slice the source by it and
// trap. After every trap the published generation answers as before, and its
// files can be reused. An index without memory for its answer loses nothing either.
#include <stdarg.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <tree_sitter/api.h>

#include "engine/blood/engine.h"

// The look at an end that gets a wrong answer, counted from one. Zero is none.
static size_t looks, wrong;

uint32_t real_ts_node_end_byte(TSNode node);
uint32_t ts_node_end_byte(TSNode node) { return ++looks == wrong ? UINT32_MAX : real_ts_node_end_byte(node); }

// A trap runs no cleanup, so it leaves the tree of its file behind.
static size_t trees;

TSTree *real_ts_parser_parse_with_options(TSParser *parser, const TSTree *old, TSInput input, TSParseOptions options);
TSTree *ts_parser_parse_with_options(TSParser *parser, const TSTree *old, TSInput input, TSParseOptions options) {
    TSTree *tree = real_ts_parser_parse_with_options(parser, old, input, options);
    trees += tree != NULL;
    return tree;
}

void real_ts_tree_delete(TSTree *tree);
void ts_tree_delete(TSTree *tree) {
    trees -= tree != NULL;
    real_ts_tree_delete(tree);
}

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

typedef bool Entry(const engine_JobGrant *, const engine_EngineRequest *, uint64_t *);
enum { READ = 1, INDEX = 2, CALLERS = 3, FINISHED = 1, REFUSED = 4 };

typedef struct {
    Entry *entry;
    engine_EngineRequest request;
} Job;

static uint64_t owner;

typedef struct {
    uint32_t status;
    size_t trees;
    const char *text;
} Outcome;

// Runs one job as the addon does, on one processor to keep the looks in order.
// The text is its answer or its error.
static Outcome run(Job job, uint32_t operation) {
    uint64_t engine = 0, control = 0, answer = 0;
    check(td_admit_job(owner, false, &engine, &control) == 1, "the engine admits the next job", NULL);
    looks = trees = 0;
    uint32_t status = td_execute(engine, operation, 1, (uint64_t)job.entry, &job.request, control, 0, &answer);
    check(status == FINISHED || status == REFUSED, "a job finishes or is refused", NULL);
    Value *value = NULL;
    bool rejected = false;
    check(td_settle_job(&values, 0, status, answer, &rejected, (uint64_t *)&value) == 0 && value, "a job settles", NULL);
    td_release_answer(answer);
    td_retire_job(owner);
    return (Outcome){status, trees, value->text};
}

static const char *finished(Outcome outcome, const char *what) {
    check(outcome.status == FINISHED, what, outcome.text);
    return outcome.text;
}

static engine_ReportText text(const char *value) { return (engine_ReportText){(uint64_t)value, strlen(value)}; }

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
static uint64_t supply(const File *files, size_t count, bool program) {
    uint64_t inputs;
    size_t kept = 0;
    for (size_t i = 0; i < count; i++) kept += files[i].digest != NULL;
    check(td_open_inputs(count - kept, kept, program, 0, (uint64_t)refuse, &inputs), "inputs open", NULL);
    for (size_t i = 0; i < count; i++) {
        const char *path = files[i].path, *body = files[i].digest ? files[i].digest : files[i].source;
        check(td_input_path(inputs, strlen(path), (uint64_t)path, (uint64_t)fill, (uint64_t)refuse), "a path is read", path);
        check((files[i].digest ? td_input_digest : td_input_source)(inputs, strlen(body), (uint64_t)body, (uint64_t)fill,
                                                                    (uint64_t)refuse), "a file is read", path);
    }
    return inputs;
}

// Every value that Blood shares by handle has one of 65,536 slots of the process.
static uint64_t slots[65536];

static size_t take_slots(size_t limit) {
    size_t taken = 0;
    while (taken < limit && (slots[taken] = td_pool_open()) != 0) taken++;
    return taken;
}

static void free_slots(size_t taken) {
    while (taken > 0) td_pool_drop(slots[--taken], 0);
}

static size_t spare_slots(void) {
    size_t spare = take_slots(sizeof slots / sizeof *slots);
    free_slots(spare);
    return spare;
}

static Outcome index_files(const File *files, size_t count) {
    Job job = {.entry = td_job_index};
    job.request.files = supply(files, count, false);
    return run(job, INDEX);
}

static const char *facts(void) {
    Job job = {.entry = td_job_facts};
    job.request.resolve = true;
    return finished(run(job, READ), "facts answer");
}

static Outcome syntax(const char *path) {
    Job job = {.entry = td_job_syntax};
    job.request.source.path = text(path);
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

// Where the callers of `target` in lib.rs stand, in one indexed file and in one
// that is only on disk.
static Outcome account(File indexed, const char *root, const char *disk) {
    Job job = {.entry = td_job_account};
    engine_ReportText others[] = {text(disk)};
    job.request.files = supply(&indexed, 1, false);
    job.request.source.path = text("lib.rs");
    job.request.source.name = text("target");
    job.request.root = text(root);
    job.request.others = (uint64_t)others;
    job.request.other_count = 1;
    job.request.operation = CALLERS;
    job.request.limit = job.request.depth = 1;
    return run(job, READ);
}

// The repair of these files blanks `LIB_API` by the offsets of its node.
#define WRAPPED(name, body) "LIB_BEGIN_NAMESPACE\nLIB_API const std::category& " name "() noexcept { " body " }\nLIB_END_NAMESPACE\n"

static File library = {"lib.rs", "pub fn target() {}\npub fn caller() { target(); }\n", NULL};
static File wrapped = {"get.cpp", WRAPPED("get", "return readCategory();"), NULL};
static File added = {"next.cpp", WRAPPED("next", "return readCategory();"), NULL};

// In the work on one file of an index. Leaves a generation of all three files.
static size_t trap_index(void) {
    finished(index_files((File[]){library, wrapped}, 2), "the first index");
    const char *before = facts();
    const char *tree = finished(syntax(wrapped.path), "the first syntax");
    check(strstr(tree, "state=rows;") != NULL, "a file has its syntax", tree);
    library.digest = digest_of(before, library.path);
    wrapped.digest = digest_of(before, wrapped.path);
    const File kept[] = {library, wrapped}, all[] = {library, wrapped, added};
    size_t traps = 0;
    for (size_t at = 1;; at++) {
        wrong = at;
        Outcome outcome = index_files(all, 3);
        wrong = 0;
        if (looks < at) break;
        check((outcome.status == REFUSED) == (outcome.trees > 0), "only a trap refuses an index", outcome.text);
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
    finished(index_files(all, 3), "an index of the file that trapped");
    const char *grown = facts();
    check(strstr(grown, "next.cpp::next") != NULL, "the file that trapped has its symbols", grown);
    return traps;
}

// In a read, outside of any unit.
static size_t trap_syntax(void) {
    const File kept[] = {library, wrapped}, all[] = {library, wrapped, added};
    const char *grown = facts();
    const char *tree = finished(syntax(wrapped.path), "syntax");
    size_t traps = 0;
    for (size_t at = 1;; at++) {
        wrong = at;
        Outcome outcome = syntax(wrapped.path);
        wrong = 0;
        if (looks < at) return traps;
        check((outcome.status == REFUSED) == (outcome.trees > 0), "only a trap refuses a read", outcome.text);
        if (outcome.status == FINISHED) continue;
        traps++;
        check(strstr(outcome.text, "GenericFailure: Blood engine trapped (") == outcome.text, "a refused read trapped", outcome.text);
        check(strcmp(finished(syntax(wrapped.path), "syntax after a trap"), tree) == 0, "the next read has the syntax", NULL);
        check(strcmp(facts(), grown) == 0, "the generation answers as before", NULL);
        finished(index_files(kept, 2), "an index of the kept files");
        finished(index_files(all, 3), "an index of a new file");
        check(strcmp(facts(), grown) == 0, "the new file makes the same generation", NULL);
    }
}

// In a program, which holds nothing of the generation.
static size_t trap_program(void) {
    const File scripts[] = {{"a.ts", "export function first() {}\n", NULL},
                            {"b.ts", "import { first } from './a';\nexport function second() { first(); }\n", NULL}};
    const char *before = facts();
    const char *whole = NULL;
    size_t traps = 0;
    for (size_t at = 0;; at++) {
        Job job = {.entry = td_job_program};
        job.request.files = supply(scripts, 2, true);
        wrong = at;
        Outcome outcome = run(job, READ);
        wrong = 0;
        if (at == 0) {
            whole = finished(outcome, "a program");
            continue;
        }
        if (looks < at) return traps;
        if (outcome.status == FINISHED) continue;
        traps++;
        check(strstr(outcome.text, "GenericFailure: Blood engine trapped (") == outcome.text, "a refused program trapped", outcome.text);
        job.request.files = supply(scripts, 2, true);
        check(strcmp(finished(run(job, READ), "the next program"), whole) == 0, "the next program is whole", NULL);
        check(strcmp(facts(), before) == 0, "the generation answers as before", NULL);
    }
}

// An index that runs out of slots at each place in turn is refused, keeps the
// generation before it and gives back every slot that it had.
static size_t refuse_slots(void) {
    const File kept[] = {library, wrapped}, all[] = {library, wrapped, added};
    finished(index_files(kept, 2), "an index of the kept files");
    const char *before = facts();
    size_t spare = spare_slots();
    for (size_t left = 0;; left++) {
        Job job = {.entry = td_job_index};
        job.request.files = supply(all, 3, false);
        size_t taken = take_slots(spare - 1 - left);
        Outcome outcome = run(job, INDEX);
        free_slots(taken);
        if (outcome.status == FINISHED) {
            finished(index_files(kept, 2), "an index of the kept files");
            check(spare_slots() == spare, "an index gives its slots back", NULL);
            return left;
        }
        check(strstr(outcome.text, "trapped") == NULL, "a refusal is no trap", outcome.text);
        check(strcmp(facts(), before) == 0, "the generation answers as before", outcome.text);
        check(spare_slots() == spare, "a refused index gives its slots back", outcome.text);
    }
}

// `answer` with every `.txt` as `.cpp`.
static const char *as_source(const char *answer) {
    char *renamed = strdup(answer);
    for (char *at = renamed; (at = strstr(at, ".txt")) != NULL;) memcpy(at, ".cpp", 4);
    return renamed;
}

// In the reading of one file of an account. No parser takes a `.txt`, so one
// with the same text shows what an account says about a file without syntax.
static void trap_account(size_t *indexed, size_t *disk) {
    const char *root = getenv("TEST_TMPDIR") ? getenv("TEST_TMPDIR") : ".";
    // Only the syntax tells that `target` is a variable here.
    const char *source = WRAPPED("user", "int target = 1; return pick(target);");
    for (size_t i = 0; i < 2; i++) {
        char path[4096];
        snprintf(path, sizeof path, "%s/disk.%s", root, i ? "txt" : "cpp");
        FILE *file = fopen(path, "w");
        check(file && fputs(source, file) >= 0 && fclose(file) == 0, "a file is written", path);
    }
    File parsed = {"user.cpp", source, NULL}, plain = {"user.txt", source, NULL};
    finished(index_files((File[]){library, parsed, plain}, 3), "an index of the accounted files");
    const char *before = facts();
    const char *whole = finished(account(parsed, root, "disk.cpp"), "an account");
    const char *without_indexed = as_source(finished(account(plain, root, "disk.cpp"), "an account of an indexed text"));
    const char *without_disk = as_source(finished(account(parsed, root, "disk.txt"), "an account of a text on disk"));
    check(strcmp(whole, without_indexed) != 0 && strcmp(whole, without_disk) != 0 && strcmp(without_indexed, without_disk) != 0,
          "the syntax of each file shows in the account", whole);
    for (size_t at = 1;; at++) {
        wrong = at;
        Outcome outcome = account(parsed, root, "disk.cpp");
        wrong = 0;
        if (looks < at) return;
        finished(outcome, "the account still answers");
        if (outcome.trees == 0) continue;
        if (strcmp(outcome.text, without_indexed) == 0) ++*indexed;
        else if (strcmp(outcome.text, without_disk) == 0) ++*disk;
        else check(false, "one file loses its syntax and nothing else", outcome.text);
        check(strcmp(finished(account(parsed, root, "disk.cpp"), "the next account"), whole) == 0, "the next account is whole", NULL);
        check(strcmp(facts(), before) == 0, "the generation answers as before", NULL);
        File kept = {parsed.path, NULL, digest_of(before, parsed.path)};
        finished(index_files((File[]){library, kept, plain}, 3), "an index that keeps the accounted file");
        check(strcmp(facts(), before) == 0, "the kept file makes the same generation", NULL);
    }
}

int main(void) {
    check(td_open_engine((const uint8_t *)"fixture.trap", 12, (const uint8_t *)"checkout", 8, &owner), "the engine opens", NULL);
    size_t index = trap_index(), read = trap_syntax(), program = trap_program(), refused = refuse_slots(), indexed = 0, disk = 0;
    trap_account(&indexed, &disk);
    printf("contained traps: %zu in an index, %zu in a syntax read, %zu in a program, %zu in an indexed file of an account and "
           "%zu in one on disk\n", index, read, program, indexed, disk);
    printf("an index was refused at %zu places without a slot\n", refused);
    check(index && read && program && refused && indexed && disk, "every place has a trap or a refusal", NULL);

    enum { CLOSE = 1, FINALIZE = 2 };
    td_signal_job(owner, CLOSE);
    td_signal_job(owner, FINALIZE);
    return 0;
}
