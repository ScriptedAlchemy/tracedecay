// Reads files for the extraction tests, one after another until stdin ends.
// A request is the line `<mode> <name bytes> <source bytes>` followed by the
// name and the source, see td_extraction. An answer is one line of JSON.
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#include <windows.h>
#else
#include <pthread.h>
#endif

typedef void (*Emit)(void *context, const char *json, size_t length);
bool td_extraction(const char *mode, size_t mode_length, const char *name, size_t name_length, const char *source,
                   size_t source_length, uint64_t job, Emit emit, void *context);
int32_t blood_last_trap_code(void);

// A quarter of what an index worker has, so that a visitor's recursion has room to grow.
enum { STACK_BYTES = 4 * 1024 * 1024 };

static void print(void *out, const char *json, size_t length) { fwrite(json, 1, length, out); }

static int serve(void) {
    char mode[16];
    size_t name, source;
    while (scanf("%15s %zu %zu", mode, &name, &source) == 3 && getchar() == '\n') {
        char *text = malloc(name + source + 1);
        if (!text || fread(text, 1, name + source, stdin) != name + source) return 1;
        if (!td_extraction(mode, strlen(mode), text, name, text + name, source, 0, print, stdout))
            printf("{\"trap\":%d}", blood_last_trap_code());
        putchar('\n');
        fflush(stdout);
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
