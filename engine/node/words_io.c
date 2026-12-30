// Standalone checkout I/O. A hosted call never enters either filesystem
// path or starts a child. Each Blood reader owns one lazy cat-file session.
#ifndef _WIN32
#define _GNU_SOURCE
#endif
#include "words.h"
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <time.h>
#ifdef _WIN32
#include <io.h>
#else
#include <spawn.h>
#include <signal.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>
#endif

#define LIMIT (1024 * 1024)
typedef engine_WordStat Stat;
typedef struct {
#ifdef _WIN32
  HANDLE child;
#else
  pid_t child;
#endif
  FILE *input, *output;
  bool failed;
} Batch;
struct Reader {
  engine_WordSource *plans;
  Batch batches[8];
  uint64_t now;
};

static uint64_t nanos(uint64_t sec, uint64_t ns) { return sec * 1000000000 + ns; }

#ifdef _WIN32
enum { WINDOWS = 1 };
static wchar_t *wide(const char *s) {
  int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, -1, NULL, 0);
  wchar_t *w = n ? calloc(n, sizeof *w) : NULL;
  if (w && !MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, -1, w, n)) {
    free(w);
    return NULL;
  }
  return w;
}
uint64_t words_now(void) {
  LARGE_INTEGER ticks, hz;
  QueryPerformanceCounter(&ticks);
  QueryPerformanceFrequency(&hz);
  return nanos(ticks.QuadPart / hz.QuadPart, (ticks.QuadPart % hz.QuadPart) * 1000000000 / hz.QuadPart);
}
// Windows counts 100 ns ticks from 1601. Compare Git and NTFS times
// using the same Unix epoch as the filesystem metadata.
static const int64_t unix_epoch_ticks = INT64_C(116444736000000000);
static uint64_t timestamp(FILETIME t) {
  return ((((uint64_t)t.dwHighDateTime << 32) | t.dwLowDateTime) - unix_epoch_ticks) * 100;
}
static Stat metadata(const char *path) {
  wchar_t *file = wide(path);
  WIN32_FILE_ATTRIBUTE_DATA d;
  bool found = file && GetFileAttributesExW(file, GetFileExInfoStandard, &d);
  free(file);
  if (!found) return (Stat){0};
  return (Stat){.exists = true,
                .regular = !(d.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)),
                .size = ((uint64_t)d.nFileSizeHigh << 32) | d.nFileSizeLow,
                .changed = timestamp(d.ftCreationTime),
                .modified = timestamp(d.ftLastWriteTime)};
}
static bool unchanged(const char *path, double before) {
  wchar_t *file = wide(path);
  if (!file) return false;
  HANDLE h = CreateFileW(file, 0, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING,
                         FILE_FLAG_OPEN_REPARSE_POINT, NULL);
  free(file);
  if (h == INVALID_HANDLE_VALUE) return false;
  FILE_BASIC_INFO info;
  bool ok = GetFileInformationByHandleEx(h, FileBasicInfo, &info, sizeof info) &&
            info.ChangeTime.QuadPart > 0 &&
            (info.ChangeTime.QuadPart - unix_epoch_ticks) / 10000.0 < before;
  CloseHandle(h);
  return ok;
}
static FILE *open_file(const char *path) {
  wchar_t *file = wide(path);
  if (!file) {
    errno = EINVAL;
    return NULL;
  }
  FILE *f = _wfopen(file, L"rb");
  free(file);
  return f;
}
static FILE *stream(HANDLE h, bool read) {
  int fd = _open_osfhandle((intptr_t)h, _O_BINARY | (read ? _O_RDONLY : _O_WRONLY));
  if (fd < 0) {
    CloseHandle(h);
    return NULL;
  }
  FILE *f = _fdopen(fd, read ? "rb" : "wb");
  if (!f) _close(fd);
  return f;
}
// Quote each argv element according to the Windows CRT backslash rules.
static wchar_t *command(char **args) {
  size_t n = 1;
  for (size_t i = 0; args[i]; i++)
    n += 2 * strlen(args[i]) + 3;
  char *line = malloc(n);
  if (!line) return NULL;
  char *p = line;
  for (size_t i = 0; args[i]; i++) {
    if (i) *p++ = ' ';
    *p++ = '"';
    size_t slashes = 0;
    for (char *s = args[i];; s++) {
      if (*s == '\\') {
        slashes++;
        continue;
      }
      if (!*s || *s == '"') slashes = 2 * slashes + (*s == '"');
      while (slashes) {
        *p++ = '\\';
        slashes--;
      }
      if (!*s) break;
      *p++ = *s;
    }
    *p++ = '"';
  }
  *p = 0;
  wchar_t *result = wide(line);
  free(line);
  return result;
}
static bool start(Batch *b, Inputs *in) {
  Git *g = &in->git;
  SECURITY_ATTRIBUTES security = {sizeof security, NULL, TRUE};
  HANDLE rd = NULL, wr = NULL;
  STARTUPINFOEXW startup = {0};
  startup.StartupInfo.cb = sizeof startup;
  startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
  SIZE_T attr_bytes = 0;
  bool ready = false;
  PROCESS_INFORMATION pi = {0};
  wchar_t *cmd = command(g->args), *cwd = wide(CHARS(in->root));
  size_t n = 2;
  for (size_t i = 0; g->env[i]; i++)
    n += strlen(g->env[i]) + 1;
  wchar_t *block = calloc(n, sizeof *block);
  if (!cmd || !cwd || !block) goto done;
  size_t at = 0;
  for (size_t i = 0; g->env[i]; i++) {
    int used = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, g->env[i], -1, block + at, (int)(n - at));
    if (!used) goto done;
    at += used;
  }
  if (!CreatePipe(&startup.StartupInfo.hStdInput, &wr, &security, 0) ||
      !CreatePipe(&rd, &startup.StartupInfo.hStdOutput, &security, 0) ||
      !SetHandleInformation(wr, HANDLE_FLAG_INHERIT, 0) || !SetHandleInformation(rd, HANDLE_FLAG_INHERIT, 0))
    goto done;
  startup.StartupInfo.hStdError = CreateFileW(L"NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
                                              &security, OPEN_EXISTING, 0, NULL);
  // Several readers may spawn concurrently. Inheriting a sibling's pipe
  // keeps EOF from reaching this session after a failed Git command.
  HANDLE handles[] = {startup.StartupInfo.hStdInput, startup.StartupInfo.hStdOutput,
                      startup.StartupInfo.hStdError};
  InitializeProcThreadAttributeList(NULL, 1, 0, &attr_bytes);
  startup.lpAttributeList = malloc(attr_bytes);
  if (!startup.lpAttributeList ||
      !InitializeProcThreadAttributeList(startup.lpAttributeList, 1, 0, &attr_bytes))
    goto done;
  ready = true;
  if (!UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles,
                                 sizeof handles, NULL, NULL) ||
      !CreateProcessW(NULL, cmd, NULL, NULL, TRUE,
                      CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT, block,
                      cwd, &startup.StartupInfo, &pi))
    goto done;
  CloseHandle(pi.hThread);
  b->child = pi.hProcess;
  b->input = stream(wr, false);
  b->output = stream(rd, true);
  wr = rd = NULL;
done:
  if (ready) DeleteProcThreadAttributeList(startup.lpAttributeList);
  free(startup.lpAttributeList);
  if (wr) CloseHandle(wr);
  if (rd) CloseHandle(rd);
  if (startup.StartupInfo.hStdInput) CloseHandle(startup.StartupInfo.hStdInput);
  if (startup.StartupInfo.hStdOutput) CloseHandle(startup.StartupInfo.hStdOutput);
  if (startup.StartupInfo.hStdError && startup.StartupInfo.hStdError != INVALID_HANDLE_VALUE)
    CloseHandle(startup.StartupInfo.hStdError);
  free(block);
  free(cmd);
  free(cwd);
  return b->input && b->output;
}
#else
enum { WINDOWS = 0 };
static uint64_t clock_ns(clockid_t id) {
  struct timespec t;
  clock_gettime(id, &t);
  return nanos(t.tv_sec, t.tv_nsec);
}
uint64_t words_now(void) { return clock_ns(CLOCK_MONOTONIC); }
static Stat metadata(const char *path) {
  struct stat s;
  if (lstat(path, &s)) return (Stat){0};
#ifdef __APPLE__
  struct timespec c = s.st_ctimespec, m = s.st_mtimespec;
#else
  struct timespec c = s.st_ctim, m = s.st_mtim;
#endif
  return (Stat){.exists = true,
                .regular = S_ISREG(s.st_mode),
                .device = s.st_dev,
                .inode = s.st_ino,
                .size = s.st_size,
                .changed = nanos(c.tv_sec, c.tv_nsec),
                .modified = nanos(m.tv_sec, m.tv_nsec)};
}
static FILE *open_file(const char *path) {
  int fd = open(path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);
  if (fd < 0) return NULL;
  FILE *f = fdopen(fd, "rb");
  if (!f) close(fd);
  return f;
}
static bool make_pipe(int p[2]) {
#ifdef __linux__
  return !pipe2(p, O_CLOEXEC);
#else
  if (pipe(p)) return false;
  if (fcntl(p[0], F_SETFD, FD_CLOEXEC) == 0 && fcntl(p[1], F_SETFD, FD_CLOEXEC) == 0) return true;
  close(p[0]);
  close(p[1]);
  return false;
#endif
}
static bool start(Batch *b, Inputs *in) {
  int input[2], output[2];
  if (!make_pipe(input)) return false;
  if (!make_pipe(output)) {
    close(input[0]);
    close(input[1]);
    return false;
  }
  posix_spawn_file_actions_t actions;
  if (!posix_spawn_file_actions_init(&actions)) {
    pid_t pid;
#if defined(__APPLE__) && __ENVIRONMENT_MAC_OS_X_VERSION_MIN_REQUIRED__ >= 260000
    int chdir_error = posix_spawn_file_actions_addchdir(&actions, CHARS(in->root));
#else
    int chdir_error = posix_spawn_file_actions_addchdir_np(&actions, CHARS(in->root));
#endif
    if (!chdir_error &&
        !posix_spawn_file_actions_adddup2(&actions, input[0], STDIN_FILENO) &&
        !posix_spawn_file_actions_adddup2(&actions, output[1], STDOUT_FILENO) &&
        !posix_spawn_file_actions_addopen(&actions, STDERR_FILENO, "/dev/null", O_WRONLY, 0) &&
        !posix_spawnp(&pid, in->git.args[0], &actions, NULL, in->git.args, in->git.env)) {
      b->child = pid;
      b->input = fdopen(input[1], "w");
      b->output = fdopen(output[0], "r");
    }
    posix_spawn_file_actions_destroy(&actions);
  }
  close(input[0]);
  close(output[1]);
  if (!b->input) close(input[1]);
  if (!b->output) close(output[0]);
  return b->input && b->output;
}
#endif

static void stop(Batch *b) {
  if (b->child) {
#ifdef _WIN32
    TerminateProcess(b->child, 1);
    WaitForSingleObject(b->child, INFINITE);
    CloseHandle(b->child);
#else
    kill(b->child, SIGKILL);
    while (waitpid(b->child, NULL, 0) < 0 && errno == EINTR) {
    }
#endif
  }
  if (b->input) fclose(b->input);
  if (b->output) fclose(b->output);
  *b = (Batch){.failed = true};
}

static bool blob_read(Refresh *r, Batch *b, const engine_WordSource *plan, const char *file, Stat s,
                      Text *out) {
  if (b->failed) return false;
#ifdef _WIN32
  if (!unchanged(file, r->inputs.git.before)) return false;
#else
  (void)file;
#endif
  const char *blob = CHARS(r->inputs.git.entries) + plan->blob;
  size_t len = plan->length;
  if (!b->child && !start(b, &r->inputs)) goto broken;
  char header[160];
  if (fprintf(b->input, "%.*s\n", (int)len, blob) < 0 || fflush(b->input) ||
      !fgets(header, sizeof header, b->output))
    goto broken;
  int32_t reply = td_word_blob_size((const uint8_t *)blob, len, (const uint8_t *)header, strlen(header));
  if (!words_checked(r) || reply < -1) goto broken;
  if (reply == -1) return false;
  size_t size = (size_t)reply;
  char *bytes = malloc(size + 1);
  if (!bytes || fread(bytes, 1, size + 1, b->output) != size + 1 || bytes[size] != '\n') {
    free(bytes);
    goto broken;
  }
  // A checkout with carriage returns is longer than its blob.
  if (s.size != size) {
    char *crlf = malloc(s.size);
    bool same = crlf && td_checkout_bytes((uint8_t *)bytes, size, (uint8_t *)crlf, s.size);
    free(bytes);
    if (!words_checked(r) || !same) {
      free(crlf);
      return false;
    }
    bytes = crlf;
  }
  *out = (Text){(uint64_t)bytes, s.size};
  atomic_fetch_add(&r->from_git, 1);
  return true;
broken:
  stop(b);
  return false;
}

// Blood calls the text of a path a WordPath.
_Static_assert(sizeof(Text) == sizeof(engine_WordPath), "path layout");
#define PATHS(list) (const engine_WordPath *)(list).items, (list).count

bool words_prepare(Refresh *r) {
  Inputs *in = &r->inputs;
  size_t n = in->paths.count;
  Reader *reader = r->reader = td_keep(&r->call, 1, sizeof *reader);
  r->keys = td_keep(&r->call, n, sizeof *r->keys);
  if (!reader || !r->keys || !(reader->plans = td_keep(&r->call, n, sizeof *reader->plans))) return false;
  td_word_sources(PATHS(in->paths), PATHS(in->buffers.paths), PATHS(in->hosted.paths), in->supplied,
                  PATHS(in->git.converted), BYTES(in->git.entries), (uint64_t)r->index, r->keys, n, reader->plans, n);
  if (!words_checked(r)) return false;
  if (in->supplied) return true;
#ifdef _WIN32
  FILETIME now;
  GetSystemTimeAsFileTime(&now);
  reader->now = timestamp(now);
#else
  reader->now = clock_ns(CLOCK_REALTIME);
#endif
  return true;
}
void words_finish(Refresh *r) {
  for (size_t i = 0; r->reader && i < 8; i++)
    stop(&r->reader->batches[i]);
}

static bool disk_read(const char *path, Stat s, Text *out) {
  FILE *f = open_file(path);
  if (!f) return errno == ENOENT;
  size_t capacity = s.size + 1;
  char *bytes = malloc(capacity);
  size_t n = 0;
  while (bytes) {
    n += fread(bytes + n, 1, capacity - n, f);
    if (n < capacity || n > LIMIT) break;
    capacity = LIMIT + 1;
    char *more = realloc(bytes, capacity);
    if (!more) {
      free(bytes);
      bytes = NULL;
      break;
    }
    bytes = more;
  }
  bool ok = bytes && n <= LIMIT && !ferror(f);
  fclose(f);
  if (ok)
    *out = (Text){(uint64_t)bytes, n};
  else
    free(bytes);
  return ok;
}

static char *join(Text root, Text path) {
  const char *folder = CHARS(root), *name = CHARS(path);
  if (strlen(folder) != root.length || strlen(name) != path.length) return NULL;
  bool absolute = name[0] == '/';
#ifdef _WIN32
  absolute = absolute || name[0] == '\\' || (path.length > 1 && name[1] == ':');
#endif
  size_t size = root.length + path.length + 2;
  char *file = malloc(size);
  if (file) snprintf(file, size, "%s%s%s", absolute ? "" : folder, absolute || !root.length ? "" : "/", name);
  return file;
}

uint32_t words_read(uint64_t ctx, uint64_t lane, uint64_t i, uint64_t buffers) {
  Refresh *r = (Refresh *)ctx;
  if (r->error || r->trap || lane >= 8 || i >= r->inputs.paths.count) return 0;
  Inputs *in = &r->inputs;
  Text path = in->paths.items[i], content = {0}, version = {0};
  engine_WordSource *plan = &r->reader->plans[i];
  engine_WordRow row = {.key = r->keys[i]};
  uint64_t checkout = r->index->storage.checkout;
  bool readable = true, owned = false;
  if (plan->editor) {
    content = in->buffers.items[plan->editor - 1].content;
    row.size = content.length;
  } else if (in->supplied) {
    Source *s = plan->hosted ? &in->hosted.items[plan->hosted - 1] : NULL;
    readable = s && (s->content.address || s->missing);
    if (s) {
      content = s->content;
      version = s->version;
      row.size = s->size;
      if (version.address) {
        bool known = td_checkout_known(checkout, row.key, BYTES(version));
        if (!words_checked(r)) return 0;
        if (known) return 1;
        row.flags = 8;
      }
    }
  } else {
    char *file = join(in->root, path);
    if (!file) {
      r->error = "cannot allocate checkout file";
      return 0;
    }
    Stat s = metadata(file);
    uint32_t action =
        td_word_disk(checkout, (uint64_t)r->index, plan, &s, WINDOWS, r->reader->now, in->git.before, &row);
    bool planned = words_checked(r) && action >= 1 && action <= 5;
    if (planned && action == 3) readable = false;
    if (planned && action >= 4) {
      readable = (action == 5 && blob_read(r, &r->reader->batches[lane], plan, file, s, &content)) ||
                 disk_read(file, s, &content);
      owned = true;
    }
    free(file);
    if (!planned || action == 1) return planned;
  }
  uint32_t status =
      td_word_read(buffers, &row, BYTES(version), readable, BYTES(path), BYTES(content), !plan->editor);
  if (owned) free(CHARS(content));
  if (!words_checked(r)) return 0;
  if (status != 1) r->error = status == 2 ? "cannot grow word vocabulary" : "cannot keep the words of a file";
  return status == 1;
}
