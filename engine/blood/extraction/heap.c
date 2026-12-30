// Blood owns every parser, tree and cursor of a read, and releases them on each
// way out. Tree-sitter allocates through a counter here, which also cancels the
// job at a chosen allocation and so stops the parser at any point of its work.
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef void (*Emit)(void *context, const uint8_t *json, size_t length);
bool td_extraction_read(const uint8_t *path, size_t path_length, const uint8_t *source, size_t source_length,
                        bool declarations, uint64_t job, Emit emit, void *context);
bool td_extraction_syntax(const uint8_t *language, size_t language_length, const uint8_t *source, size_t source_length,
                          uint64_t job, Emit emit, void *context);
uint64_t td_control_open(void);
void td_control_close(uint64_t job);
int32_t blood_last_trap_code(void);
void ts_set_allocator(void *(*malloc)(size_t), void *(*calloc)(size_t, size_t), void *(*realloc)(void *, size_t),
                      void (*free)(void *));

static size_t live, peak, allocations, cancel_at = SIZE_MAX;
// The running job's control cell. Its first byte is the state, where 1 is cancelled.
static uint64_t job;

static void check(bool passed, const char *rule, const char *file, size_t at) {
    if (passed && blood_last_trap_code() == 0) return;
    printf("failed: %s (%s, cancelled at allocation %zu, trap %d)\n", rule, file, at, blood_last_trap_code());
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
    if (live > peak) peak = live;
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

static void keep(void *context, const uint8_t *json, size_t length) {
    char **kept = context;
    *kept = malloc(length + 1);
    if (!*kept) abort();
    memcpy(*kept, json, length);
    (*kept)[length] = 0;
}

typedef struct { const char *language, *path; char *source; } File;

// Reads under a fresh job that is cancelled at the given allocation, or before
// the start for zero.
static Answer read_file(const File *file, bool syntax, size_t cancelled) {
    Answer answer = { NULL, 0 };
    job = td_control_open();
    check(job != 0, "a job cell opens", file->path, cancelled);
    if (cancelled == 0) cancel();
    allocations = 0;
    cancel_at = cancelled;
    const uint8_t *source = (const uint8_t *)file->source;
    const char *name = syntax ? file->language : file->path;
    bool read = syntax
        ? td_extraction_syntax((const uint8_t *)name, strlen(name), source, strlen(file->source),
                               job, keep, &answer.json)
        : td_extraction_read((const uint8_t *)name, strlen(name), source, strlen(file->source), false,
                             job, keep, &answer.json);
    cancel_at = SIZE_MAX;
    td_control_close(job);
    answer.allocations = allocations;
    check(read && answer.json, "a read answers", file->path, cancelled);
    return answer;
}

static bool refused(const Answer *answer) { return !strstr(answer->json, "\"refused\":null"); }

// Cancels at points from before the read to its end. A cancellation after the
// last check changes nothing, so the refused points are a prefix.
static size_t cancel_everywhere(const File *file, bool syntax) {
    size_t base = live, stopped = 0;
    bool finished = false;
    Answer whole = read_file(file, syntax, SIZE_MAX);
    check(!refused(&whole), "a read without a cancellation finishes", file->path, SIZE_MAX);
    check(live == base, "a finished read releases everything", file->path, SIZE_MAX);
    for (size_t at = 0; at <= whole.allocations; at += whole.allocations / 100 + 1) {
        Answer answer = read_file(file, syntax, at);
        if (refused(&answer)) {
            check(strstr(answer.json, "\"refused\":\"Tree-sitter parsing was stopped\"") != NULL,
                  "a cancelled read says so", file->path, at);
            check(!finished, "a later cancellation does not stop more", file->path, at);
            stopped++;
        } else {
            check(!strcmp(answer.json, whole.json), "a late cancellation changes nothing", file->path, at);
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
    for (size_t i = 0; i < sizeof files / sizeof *files; i++) {
        // A small file is checked only at its start.
        bool long_file = files[i].source == items || files[i].source == deep;
        size_t stopped = cancel_everywhere(&files[i], false);
        check(stopped > (long_file ? 1 : 0), "a cancellation stops the parse", files[i].path, stopped);
        // A syntax read checks its job again in the walk and when that is done.
        stopped = cancel_everywhere(&files[i], true);
        check(stopped > 1, "a cancellation stops the syntax read", files[i].path, stopped);
    }
    check(peak > base, "the counter sees the parser's heap", "", 0);
    cutting_a_deep_part_costs_little_beside_the_first_parse("{-", " x ", "-}", 1000);
    cutting_a_deep_part_costs_little_beside_the_first_parse("(", "1", " + 1)", 3000);
    check(live == base, "nothing is left", "", 0);
    free(items);
    free(deep);
    puts("released");
    return 0;
}
