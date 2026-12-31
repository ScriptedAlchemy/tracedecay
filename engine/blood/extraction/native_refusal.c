#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

// The test binary has an empty grammar registry, as in a minimal build.
const size_t __wrap_td_grammar_count = 0;
bool td_unbundled_sites(void);
bool td_register_refresh(uint64_t *head, uint64_t ticket, uint64_t cell);
void td_retire_refresh(uint64_t *head, uint64_t cell);
bool td_word_alloc_pool(void);
bool td_word_alloc_vocabulary(uint64_t size);
bool td_word_alloc_module(void);
int32_t blood_last_trap_code(void);

void *__real_calloc(size_t count, size_t size);
void *__real_realloc(void *address, size_t size);

enum Allocator { NONE, CALLOC, REALLOC };
static struct {
    enum Allocator allocator;
    size_t count, size;
    void *address;
    bool fired;
} fault;

static void check(bool passed, const char *operation) {
    int32_t trap = blood_last_trap_code();
    if (passed && trap == 0) return;
    fprintf(stderr, "%s failed (Blood trap %d)\n", operation, trap);
    exit(1);
}

// Only the matching allocation in this test executable is refused.
void td_word_alloc_fail_calloc(uint64_t count, uint64_t size) {
    fault.allocator = CALLOC;
    fault.count = count;
    fault.size = size;
    fault.fired = false;
}

void td_word_alloc_fail_realloc(uint64_t address, uint64_t size) {
    fault.allocator = REALLOC;
    fault.address = (void *)(uintptr_t)address;
    fault.size = size;
    fault.fired = false;
}

bool td_word_alloc_fired(void) {
    fault.allocator = NONE;
    bool fired = fault.fired;
    fault.fired = false;
    return fired;
}

void *__wrap_calloc(size_t count, size_t size) {
    if (fault.allocator == CALLOC && fault.count == count && fault.size == size && !fault.fired) {
        fault.fired = true;
        return NULL;
    }
    return __real_calloc(count, size);
}

void *__wrap_realloc(void *address, size_t size) {
    if (fault.allocator == REALLOC && fault.address == address && fault.size == size && !fault.fired) {
        fault.fired = true;
        return NULL;
    }
    return __real_realloc(address, size);
}

uint64_t td_word_alloc_pin(uint64_t address, uint64_t count) {
    check(!fault.fired && address != 0 && count == 3, "handing allocated words to the pin owner");
    return address;
}

int main(void) {
    check(td_unbundled_sites(), "leaving source sites unparsed without the selected grammar");
    uint64_t head = 0;
    check(td_register_refresh(&head, 1, 1) && head != 0, "registering the first ticket");
    uint64_t previous = head;
    td_word_alloc_fail_calloc(1, 24);
    bool refused = !td_register_refresh(&head, 2, 2);
    check(td_word_alloc_fired() && refused && head == previous, "refusing a ticket without changing the directory");
    check(td_register_refresh(&head, 2, 2) && head != previous, "retrying ticket registration");
    td_retire_refresh(&head, 2);
    check(head == previous, "retaining the original ticket");
    td_retire_refresh(&head, 1);
    check(head == 0, "retiring the original ticket");

    check(td_word_alloc_pool(), "refusing and retrying pooled word storage");
    check(td_word_alloc_vocabulary(8), "refusing and retrying vocabulary text growth");
    check(td_word_alloc_vocabulary(32), "refusing and retrying vocabulary end-offset growth");
    check(td_word_alloc_module(), "propagating and retrying a module-label allocation refusal");
    return 0;
}
