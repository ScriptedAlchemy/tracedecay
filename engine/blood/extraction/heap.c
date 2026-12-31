// Blood owns every parser, tree and cursor of a read, and releases them on each
// way out. Tree-sitter allocates through a counter here, which also cancels the
// job at a chosen allocation and so stops the parser at any point of its work.
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef void (*Emit)(void *context, const char *json, size_t length);
bool td_extraction(const char *mode, size_t mode_length, const char *name, size_t name_length, const char *source,
                   size_t source_length, uint64_t job, Emit emit, void *context);
uint64_t td_control_open(void);
void td_control_close(uint64_t job);
int32_t blood_last_trap_code(void);
void ts_set_allocator(void *(*malloc)(size_t), void *(*calloc)(size_t, size_t), void *(*realloc)(void *, size_t),
                      void (*free)(void *));

#ifdef TEST_NATIVE_REFUSALS
// Exercise installation failure with a real, parseable grammar. Only the
// test executable intercepts this call. Normal reads still use Tree-sitter.
typedef struct TSParser TSParser;
typedef struct TSLanguage TSLanguage;
extern const size_t td_grammar_count;
size_t td_test_grammar_count;
void check_native_refusals(void);
void td_parser_alloc_begin(size_t fail_at);
size_t td_parser_alloc_end(void);
size_t td_parser_alloc_live(void);
static bool refuse_install;
bool ts_parser_set_language(TSParser *, const TSLanguage *);
bool td_test_set_language(TSParser *parser, const TSLanguage *language) {
    if (refuse_install && language) return false;
    return ts_parser_set_language(parser, language);
}
#endif

static size_t live, allocations, cancel_at = SIZE_MAX;
// The running job's control cell. Its first byte is the state, where 1 is cancelled.
static uint64_t job;

static void check(bool passed, const char *rule, const char *file, size_t at) {
    int32_t trap = blood_last_trap_code();
    if (passed && trap == 0) return;
    printf("failed: %s (%s, allocation %zu, trap %d)\n", rule, file, at, trap);
    exit(1);
}

static void cancel(void) { *(volatile uint8_t *)(uintptr_t)job = 1; }

// Keeps the block behind it aligned. Not every C library has max_align_t.
typedef union { size_t size; long double number; void *pointer; } Header;

static void *counted_realloc(void *block, size_t size) {
    Header *old = block ? (Header *)block - 1 : NULL;
    size_t before = old ? old->size : 0;
    Header *header = realloc(old, sizeof(Header) + size);
    if (!header) abort();
    header->size = size;
    live += size - before;
    if (++allocations == cancel_at) cancel();
    return header + 1;
}

static void *counted_malloc(size_t size) { return counted_realloc(NULL, size); }

static void *counted_calloc(size_t count, size_t size) {
    return memset(counted_malloc(count * size), 0, count * size);
}

static void counted_free(void *block) {
    if (!block) return;
    Header *header = (Header *)block - 1;
    live -= header->size;
    free(header);
}

typedef struct { char *json; size_t allocations; } Answer;

static void keep(void *context, const char *json, size_t length) {
    char **kept = context;
    *kept = malloc(length + 1);
    if (!*kept) abort();
    memcpy(*kept, json, length);
    (*kept)[length] = 0;
}

typedef struct { const char *language, *path; char *source; } File;

// Reads the rows, or the syntax, under a fresh job that is cancelled at the
// given allocation, or before the start for zero.
static Answer read_file(const File *file, bool syntax, size_t cancelled) {
    const char *mode = syntax ? "syntax" : "rows", *name = syntax ? file->language : file->path;
    Answer answer = { NULL, 0 };
    job = td_control_open();
    check(job != 0, "a job cell opens", file->path, cancelled);
    if (cancelled == 0) cancel();
    allocations = 0;
    cancel_at = cancelled;
    bool read = td_extraction(mode, strlen(mode), name, strlen(name), file->source, strlen(file->source), job, keep,
                              &answer.json);
    cancel_at = SIZE_MAX;
    check(read && answer.json, "a read answers", file->path, cancelled);
    td_control_close(job);
    answer.allocations = allocations;
    return answer;
}

#ifdef TEST_NATIVE_REFUSALS
// A successful read identifies the feed and cursor allocations reachable in
// this mode. Refuse each in turn while Tree-sitter keeps its regular allocator.
static void refuse_parser_allocations(const File *file, bool syntax) {
    size_t base = live;
    td_parser_alloc_begin(SIZE_MAX);
    Answer whole = read_file(file, syntax, SIZE_MAX);
    size_t attempts = td_parser_alloc_end();
    check(attempts >= 2 && !strstr(whole.json, "\"refused\":"),
          "the read allocates a feed and cursor and finishes", file->path, SIZE_MAX);
    check(live == base && td_parser_alloc_live() == 0,
          "a finished read releases parser and Tree-sitter allocations", file->path, SIZE_MAX);
    for (size_t at = 1; at <= attempts; at++) {
        td_parser_alloc_begin(at);
        Answer refused = read_file(file, syntax, SIZE_MAX);
        check(td_parser_alloc_end() >= at, "the chosen allocation was refused", file->path, at);
        check(strncmp(refused.json, "{\"refused\":\"", sizeof "{\"refused\":\"" - 1) == 0,
              "allocation failure answers with a refusal", file->path, at);
        check(live == base && td_parser_alloc_live() == 0,
              "a refused read releases parser and Tree-sitter allocations", file->path, at);
        free(refused.json);
    }
    Answer again = read_file(file, syntax, SIZE_MAX);
    check(strcmp(again.json, whole.json) == 0, "retry returns the original rows", file->path, SIZE_MAX);
    check(live == base && td_parser_alloc_live() == 0,
          "retry releases parser and Tree-sitter allocations", file->path, SIZE_MAX);
    free(again.json);
    free(whole.json);
}
#endif

// Cancels at points from before the read to its end. A cancellation after the
// last check changes nothing, so the refused points are a prefix.
static size_t cancel_everywhere(const File *file, bool syntax) {
    size_t base = live, stopped = 0;
    Answer whole = read_file(file, syntax, SIZE_MAX);
    check(!strstr(whole.json, "\"refused\":"), "a read without a cancellation finishes", file->path, SIZE_MAX);
    check(whole.allocations > 0, "the counter sees the parser's heap", file->path, SIZE_MAX);
    check(live == base, "a finished read releases everything", file->path, SIZE_MAX);
    bool finished = false;
    for (size_t at = 0; at <= whole.allocations; at += whole.allocations / 100 + 1) {
        Answer answer = read_file(file, syntax, at);
        if (strcmp(answer.json, whole.json)) {
            check(!strcmp(answer.json, "{\"refused\":\"Tree-sitter parsing was stopped\"}"),
                  "a cancelled read says so and nothing else", file->path, at);
            check(!finished, "a later cancellation does not stop more", file->path, at);
            stopped++;
        } else {
            finished = true;
        }
        check(live == base, "a cancelled read releases everything", file->path, at);
        free(answer.json);
    }
    Answer again = read_file(file, syntax, SIZE_MAX);
    check(!strcmp(again.json, whole.json), "the next read starts clean", file->path, SIZE_MAX);
    free(again.json);
    free(whole.json);
    return stopped;
}

static char *repeated(const char *before, const char *open, const char *middle, const char *close, size_t levels,
                      const char *after) {
    size_t size = strlen(before) + (strlen(open) + strlen(close)) * levels + strlen(middle) + strlen(after) + 1;
    char *text = malloc(size), *end = text;
    if (!text) abort();
    end += sprintf(end, "%s", before);
    for (size_t i = 0; i < levels; i++) end += sprintf(end, "%s", open);
    end += sprintf(end, "%s", middle);
    for (size_t i = 0; i < levels; i++) end += sprintf(end, "%s", close);
    sprintf(end, "%s", after);
    return text;
}

// Recovering from errors is most of the work in a malformed file, and what is
// left after the cut must not repeat it.
static void cutting_a_deep_part_costs_little_beside_the_first_parse(const char *open, const char *middle,
                                                                    const char *close, size_t levels) {
    File file = { "rust", "deep.rs",
                  repeated("fn deep() { let a = ", open, middle, close, levels, "; }\nfn after() { b(); }\n") };
    // A syntax read makes the same first parse and never cuts it.
    Answer first = read_file(&file, true, SIZE_MAX), whole = read_file(&file, false, SIZE_MAX);
    check(strstr(whole.json, "NestedTooDeeply") != NULL, "a cut parse is partial", open, SIZE_MAX);
    check(whole.allocations * 2 <= first.allocations * 3, "a cut costs at most half a parse", open, SIZE_MAX);
    free(first.json);
    free(whole.json);
    free(file.source);
}

int main(void) {
    ts_set_allocator(counted_malloc, counted_calloc, counted_realloc, counted_free);
    char *items = repeated("", "fn item() { call(); }\n", "", "", 512, "");
    char *deep = repeated("fn deep() { let a = ", "(", "1", ")", 1500, "; }\nfn after() {}\n");
    const File files[] = {
        { "rust", "plain.rs", "fn a() { b(); }\n" },
        { "rust", "items.rs", items },
        { "rust", "cut.rs", deep },
        { "rust", "macro.rs", "m! { fn inner() -> i32 { 1 } }\nfn after() {}\n" },
        { "typescript", "repaired.ts", "interface P {\n  <A>(r: R): Promise<A>\n  <B>(r: R): Promise<B>\n}\n" },
        { "cpp", "damaged.cpp", "int broken(int a, {\n}\nint after() { return 1; }\n" },
        { "markdown", "inline.md", "# Title\n\n[ref](a.rs) text\n" },
    };
    size_t base = live;
#ifdef TEST_NATIVE_REFUSALS
    check_native_refusals();
    td_test_grammar_count = td_grammar_count;
    refuse_parser_allocations(&files[0], false);
    refuse_parser_allocations(&files[0], true);
    refuse_install = true;
    Answer refused = read_file(&files[0], false, SIZE_MAX);
    refuse_install = false;
    check(strstr(refused.json, "Incompatible language version") != NULL,
          "a refused parseable grammar reports its ABI version", files[0].path, SIZE_MAX);
    free(refused.json);
    check(live == base, "failed installation releases the parser", files[0].path, SIZE_MAX);
#endif
    for (size_t i = 0; i < sizeof files / sizeof *files; i++) {
        // A small file is checked only at its start.
        bool long_file = files[i].source == items || files[i].source == deep;
        size_t stopped = cancel_everywhere(&files[i], false);
        check(stopped > (long_file ? 1 : 0), "a cancellation stops the parse", files[i].path, stopped);
        // A syntax read checks its job again in the walk and when that is done.
        stopped = cancel_everywhere(&files[i], true);
        check(stopped > 1, "a cancellation stops the syntax read", files[i].path, stopped);
    }
    cutting_a_deep_part_costs_little_beside_the_first_parse("{-", " x ", "-}", 1000);
    cutting_a_deep_part_costs_little_beside_the_first_parse("(", "1", " + 1)", 3000);
    check(live == base, "nothing is left", "", 0);
    free(items);
    free(deep);
    puts("released");
    return 0;
}
