#include <stdint.h>

// The caller owns the callback and context for the duration of td_walk.
uint32_t td_poll(uint64_t callback, uint64_t context) {
    return ((uint32_t (*)(uint64_t))(uintptr_t)callback)(context);
}
