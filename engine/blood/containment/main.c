// A trap in one unit must end that unit only. The jobs that follow on the same
// threads, and the job that runs beside it, must not notice. The trap leaves a
// span open, and the spans of later units must still close and add up.
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

uint32_t td_telemetry_open(const uint8_t *setting, uint64_t length, uint64_t *handle, uint64_t handles);
bool td_probe_jobs(uint64_t count, uint64_t workers, uint64_t period, uint64_t telemetry,
                   uint64_t ordinal, uint64_t finished, int32_t trap);
int32_t blood_last_trap_code(void);

enum { ASSERTION_FAILED = 9, ROUNDS = 20 };

static void check(bool passed, const char *what) {
    if (passed && blood_last_trap_code() == 0) return;
    printf("failed: %s (trap %d)\n", what, blood_last_trap_code());
    exit(1);
}

int main(void) {
    const char *directory = getenv("TEST_TMPDIR");
    char path[4096];
    snprintf(path, sizeof path, "%s/stderr", directory ? directory : ".");
    if (!freopen(path, "w", stderr)) return 1;

    uint64_t timings = 0;
    check(td_telemetry_open((const uint8_t *)"1", 1, &timings, 1) == 1, "timings open");

    for (int round = 0; round < ROUNDS; round++) {
        // Every other round runs with timings off, which has no handle.
        uint64_t telemetry = round % 2 ? timings : 0;
        // Rows 7, 15, 23, 31 and 39 trap.
        check(td_probe_jobs(40, 4, 8, telemetry, 7, 35, ASSERTION_FAILED), "lanes contain their traps");
        check(td_probe_jobs(3, 1, 2, telemetry, 1, 2, ASSERTION_FAILED), "a single lane contains its trap");
        check(td_probe_jobs(40, 4, 41, telemetry, 40, 40, 0), "the next jobs run clean");
    }

    fflush(stderr);
    FILE *log = fopen(path, "r");
    if (!log) return 1;
    int logged = 0;
    unsigned long closed = 0;
    unsigned long total = 0;
    char line[256];
    while (fgets(line, sizeof line, log)) {
        logged += strcmp(line, "ERROR code_index.unit: trapped (9)\n") == 0;
        const char *count = strstr(line, " closed=");
        if (strncmp(line, "TRACE code_index.probe: close ", 30) != 0 || !count) continue;
        // Lanes log out of order, so the last total is the largest.
        unsigned long sum = strtoul(count + strlen(" closed="), NULL, 10);
        if (sum > total) total = sum;
        closed++;
    }
    fclose(log);
    check(logged == ROUNDS * 2 * (5 + 1), "every contained trap is logged");
    // The clean jobs after each trap account for 40 of these units.
    check(closed == ROUNDS / 2 * 2 * (35 + 2 + 40), "every finished unit closes its span");
    check(total == closed, "a trap inside a span leaves the totals usable");
    puts("contained");
    return 0;
}
