// Reads files for the extraction tests, one after another until stdin ends.
// A request is the line `<mode> <path bytes> <source bytes>` followed by the path
// and the source. An answer is the line `<bytes>` followed by JSON.
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#include <windows.h>
#else
#include <pthread.h>
#endif

typedef void (*Emit)(void *context, const uint8_t *json, size_t length);
bool td_extraction_read(const uint8_t *path, size_t path_length, const uint8_t *source, size_t source_length,
                        bool declarations, uint64_t job, Emit emit, void *context);
bool td_extraction_syntax(const uint8_t *language, size_t language_length, const uint8_t *source, size_t source_length,
                          uint64_t job, Emit emit, void *context);
bool td_extraction_languages(Emit emit, void *context);
int32_t blood_last_trap_code(void);

// DECLARATIONS leaves out the calls of TypeScript. SYNTAX has a language in place
// of the path. LANGUAGES lists the registry and needs neither.
enum { ROWS, DECLARATIONS, SYNTAX, LANGUAGES };

// A quarter of what an index worker has, so that a visitor's recursion has room to grow.
enum { STACK_BYTES = 4 * 1024 * 1024 };

static void answer(void *context, const uint8_t *json, size_t length) {
    *(bool *)context = true;
    printf("%zu\n", length);
    fwrite(json, 1, length, stdout);
    fflush(stdout);
}

static int serve(void) {
    int mode;
    size_t path, source;
    while (scanf("%d %zu %zu", &mode, &path, &source) == 3 && getchar() == '\n') {
        uint8_t *text = malloc(path + source + 1);
        if (!text || fread(text, 1, path + source, stdin) != path + source) return 1;
        bool answered = false;
        bool read = mode == LANGUAGES ? td_extraction_languages(answer, &answered)
            : mode == SYNTAX
            ? td_extraction_syntax(text, path, text + path, source, 0, answer, &answered)
            : td_extraction_read(text, path, text + path, source, mode == DECLARATIONS, 0, answer, &answered);
        if (!read && !answered) {
            char json[64];
            int length = snprintf(json, sizeof json, "{\"trap\":%d}", blood_last_trap_code());
            answer(&answered, (const uint8_t *)json, (size_t)length);
        }
        free(text);
    }
    return feof(stdin) ? 0 : 1;
}

#ifdef _WIN32
static DWORD WINAPI run(LPVOID status) {
    *(int *)status = serve();
    return 0;
}

int main(void) {
    int status = 1;
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
    HANDLE thread = CreateThread(NULL, STACK_BYTES, run, &status, STACK_SIZE_PARAM_IS_A_RESERVATION, NULL);
    if (!thread) return 1;
    WaitForSingleObject(thread, INFINITE);
    return status;
}
#else
static void *run(void *status) {
    *(int *)status = serve();
    return NULL;
}

int main(void) {
    int status = 1;
    pthread_t thread;
    pthread_attr_t attributes;
    if (pthread_attr_init(&attributes) || pthread_attr_setstacksize(&attributes, STACK_BYTES) ||
        pthread_create(&thread, &attributes, run, &status) || pthread_join(thread, NULL)) return 1;
    return status;
}
#endif
