/*
 * PTY shim via Porffor node:ffi, replacing node-pty on Linux/macOS (JS: native/porffor/pty.mjs).
 *
 * Each child owns one slot served by two detached threads:
 *   waiter: waitid() until exit, then reap.
 *   io:     signals event loop via pipe when pty_poll has data and flushes queued input (never reads master).
 * g_mu guards all slot state; freed by whichever of release, io, or waiter exits last.
 */
#if defined(_WIN32)

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <errno.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#define PTY_API __declspec(dllexport)
#define PTY_MAX_SLOTS 256
#define PTY_EXIT_UNKNOWN (-1)

struct pty_slot {
  int in_use;
  DWORD pid;
  HANDLE hProcess;
  HANDLE hJob;
  HPCON hPC;
  HANDLE hInWrite;
  HANDLE hOutRead;
  int started;
  int child_gone;
  int exited;
  int32_t exit_code;
  int released;
  int waiter_done;
};

static CRITICAL_SECTION g_cs;
static INIT_ONCE g_cs_once = INIT_ONCE_STATIC_INIT;
static struct pty_slot g_slots[PTY_MAX_SLOTS];

static BOOL CALLBACK init_cs_cb(PINIT_ONCE once, PVOID param, PVOID *ctx) {
  (void)once; (void)param; (void)ctx;
  InitializeCriticalSection(&g_cs);
  return TRUE;
}

static void lock_slots(void) {
  InitOnceExecuteOnce(&g_cs_once, init_cs_cb, NULL, NULL);
  EnterCriticalSection(&g_cs);
}

static void unlock_slots(void) { LeaveCriticalSection(&g_cs); }

static struct pty_slot *slot_get(int32_t handle) {
  if (handle < 0 || handle >= PTY_MAX_SLOTS || !g_slots[handle].in_use)
    return NULL;
  return &g_slots[handle];
}

static void slot_maybe_free(struct pty_slot *s) {
  if (!(s->released && (!s->started || s->waiter_done)))
    return;
  if (s->hPC) { ClosePseudoConsole(s->hPC); s->hPC = NULL; }
  if (s->hInWrite) { CloseHandle(s->hInWrite); s->hInWrite = NULL; }
  if (s->hOutRead) { CloseHandle(s->hOutRead); s->hOutRead = NULL; }
  if (s->hProcess) { CloseHandle(s->hProcess); s->hProcess = NULL; }
  if (s->hJob) { CloseHandle(s->hJob); s->hJob = NULL; }
  memset(s, 0, sizeof *s);
}

static wchar_t *utf8_to_wide(const char *s, size_t len) {
  int wlen = MultiByteToWideChar(CP_UTF8, 0, s, (int)len, NULL, 0);
  wchar_t *w = (wchar_t *)malloc(((size_t)wlen + 1) * sizeof(wchar_t));
  if (!w) return NULL;
  if (wlen > 0) MultiByteToWideChar(CP_UTF8, 0, s, (int)len, w, wlen);
  w[wlen] = 0;
  return w;
}

static wchar_t *find_env_value_wide(const uint8_t *env_blob, size_t env_len, const char *key) {
  size_t klen = strlen(key);
  size_t pos = 0;
  while (pos < env_len) {
    size_t start = pos;
    while (pos < env_len && env_blob[pos] != 0) pos++;
    size_t len = pos - start;
    if (len > klen + 1 && memcmp(env_blob + start, key, klen) == 0 && env_blob[start + klen] == '=') {
      return utf8_to_wide((const char *)env_blob + start + klen + 1, len - klen - 1);
    }
    if (pos < env_len) pos++;
  }
  return NULL;
}

static int append_quoted_arg(wchar_t **buf, size_t *len, size_t *cap, const wchar_t *arg) {
  size_t alen = wcslen(arg);
  int need_quote = alen == 0;
  for (size_t i = 0; i < alen && !need_quote; i++) {
    if (arg[i] == L' ' || arg[i] == L'\t' || arg[i] == L'"') need_quote = 1;
  }
  size_t worst = *len + alen * 2 + 4;
  if (worst > *cap) {
    size_t ncap = *cap ? *cap * 2 : 256;
    while (ncap < worst) ncap *= 2;
    wchar_t *nb = (wchar_t *)realloc(*buf, ncap * sizeof(wchar_t));
    if (!nb) return -1;
    *buf = nb;
    *cap = ncap;
  }
  if (*len > 0) (*buf)[(*len)++] = L' ';
  if (!need_quote) {
    memcpy(*buf + *len, arg, alen * sizeof(wchar_t));
    *len += alen;
    (*buf)[*len] = 0;
    return 0;
  }
  (*buf)[(*len)++] = L'"';
  size_t bs = 0;
  for (size_t i = 0; i < alen; i++) {
    if (arg[i] == L'\\') {
      bs++;
    } else if (arg[i] == L'"') {
      for (size_t k = 0; k < bs * 2 + 1; k++) (*buf)[(*len)++] = L'\\';
      (*buf)[(*len)++] = L'"';
      bs = 0;
    } else {
      for (size_t k = 0; k < bs; k++) (*buf)[(*len)++] = L'\\';
      bs = 0;
      (*buf)[(*len)++] = arg[i];
    }
  }
  for (size_t k = 0; k < bs * 2; k++) (*buf)[(*len)++] = L'\\';
  (*buf)[(*len)++] = L'"';
  (*buf)[*len] = 0;
  return 0;
}

static wchar_t *build_cmdline(const uint8_t *argv_blob, size_t argv_len) {
  wchar_t *cmd = NULL;
  size_t len = 0, cap = 0, pos = 0;
  while (pos < argv_len) {
    size_t start = pos;
    while (pos < argv_len && argv_blob[pos] != 0) pos++;
    wchar_t *w = utf8_to_wide((const char *)argv_blob + start, pos - start);
    if (!w) { free(cmd); return NULL; }
    int rc = append_quoted_arg(&cmd, &len, &cap, w);
    free(w);
    if (rc < 0) { free(cmd); return NULL; }
    if (pos < argv_len) pos++;
  }
  return cmd;
}

static wchar_t *build_env_block(const uint8_t *env_blob, size_t env_len) {
  if (env_len == 0) return NULL;
  int wlen = MultiByteToWideChar(CP_UTF8, 0, (const char *)env_blob, (int)env_len, NULL, 0);
  wchar_t *w = (wchar_t *)malloc(((size_t)wlen + 2) * sizeof(wchar_t));
  if (!w) return NULL;
  MultiByteToWideChar(CP_UTF8, 0, (const char *)env_blob, (int)env_len, w, wlen);
  w[wlen] = 0;
  w[wlen + 1] = 0;
  return w;
}

static DWORD WINAPI waiter_thread_win(LPVOID arg) {
  struct pty_slot *s = (struct pty_slot *)arg;
  lock_slots();
  HANDLE hProc = s->hProcess;
  unlock_slots();
  WaitForSingleObject(hProc, INFINITE);
  DWORD code = 0;
  int32_t exit_code = GetExitCodeProcess(hProc, &code) ? (int32_t)code : PTY_EXIT_UNKNOWN;
  lock_slots();
  s->child_gone = 1;
  s->exit_code = exit_code;
  HPCON hPC = s->hPC;
  s->hPC = NULL;
  unlock_slots();
  if (hPC) ClosePseudoConsole(hPC);
  lock_slots();
  s->exited = 1;
  s->waiter_done = 1;
  slot_maybe_free(s);
  unlock_slots();
  return 0;
}

PTY_API int32_t pty_spawn_cstr(const char *file, const uint8_t *argv, size_t argv_len,
                               const uint8_t *env, size_t env_len, const char *cwd,
                               uint32_t cols, uint32_t rows) {
  (void)file;
  wchar_t *cmdline = build_cmdline(argv, argv_len);
  wchar_t *env_block = build_env_block(env, env_len);
  wchar_t *cwd_w = (cwd && cwd[0]) ? utf8_to_wide(cwd, strlen(cwd)) : NULL;
  wchar_t *job_name_w = find_env_value_wide(env, env_len, "PASEO_WIN_JOB_NAME");
  int32_t result = -ENOMEM;
  HANDLE hInRead = NULL, hInWrite = NULL, hOutRead = NULL, hOutWrite = NULL;
  HANDLE hJob = NULL;
  HPCON hPC = NULL;
  LPPROC_THREAD_ATTRIBUTE_LIST attrList = NULL;
  struct pty_slot *slot = NULL;
  int32_t handle = -1;

  if (!cmdline) goto out;

  lock_slots();
  for (int i = 0; i < PTY_MAX_SLOTS; i++) {
    if (!g_slots[i].in_use) {
      handle = i;
      slot = &g_slots[i];
      slot->in_use = 1;
      break;
    }
  }
  unlock_slots();
  if (!slot) { result = -EMFILE; goto out; }

  if (!CreatePipe(&hInRead, &hInWrite, NULL, 0) || !CreatePipe(&hOutRead, &hOutWrite, NULL, 0)) {
    result = -EIO;
    goto fail;
  }

  COORD size = { (SHORT)cols, (SHORT)rows };
  HRESULT hr = CreatePseudoConsole(size, hInRead, hOutWrite, 0, &hPC);
  CloseHandle(hInRead); hInRead = NULL;
  CloseHandle(hOutWrite); hOutWrite = NULL;
  if (FAILED(hr)) { result = -EIO; goto fail; }

  SIZE_T attrSize = 0;
  InitializeProcThreadAttributeList(NULL, 1, 0, &attrSize);
  attrList = (LPPROC_THREAD_ATTRIBUTE_LIST)malloc(attrSize);
  if (!attrList || !InitializeProcThreadAttributeList(attrList, 1, 0, &attrSize) ||
      !UpdateProcThreadAttribute(attrList, 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, hPC, sizeof(hPC), NULL, NULL)) {
    result = -EIO;
    goto fail;
  }

  STARTUPINFOEXW siEx;
  memset(&siEx, 0, sizeof siEx);
  siEx.StartupInfo.cb = sizeof siEx;
  siEx.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
  siEx.lpAttributeList = attrList;

  if (job_name_w && job_name_w[0]) {
    hJob = OpenJobObjectW(JOB_OBJECT_ASSIGN_PROCESS, FALSE, job_name_w);
  }

  PROCESS_INFORMATION pi;
  memset(&pi, 0, sizeof pi);
  DWORD flags = EXTENDED_STARTUPINFO_PRESENT |
                (env_block ? CREATE_UNICODE_ENVIRONMENT : 0) |
                (hJob ? CREATE_SUSPENDED : 0);
  if (!CreateProcessW(NULL, cmdline, NULL, NULL, FALSE, flags, env_block, cwd_w, &siEx.StartupInfo, &pi)) {
    DWORD err = GetLastError();
    result = (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) ? -ENOENT : -EACCES;
    goto fail;
  }
  if (hJob) {
    if (!AssignProcessToJobObject(hJob, pi.hProcess)) {
      CloseHandle(hJob);
      hJob = NULL;
    }
    ResumeThread(pi.hThread);
  }
  CloseHandle(pi.hThread);

  lock_slots();
  slot->pid = pi.dwProcessId;
  slot->hProcess = pi.hProcess;
  slot->hJob = hJob;
  slot->hPC = hPC;
  slot->hInWrite = hInWrite;
  slot->hOutRead = hOutRead;
  unlock_slots();
  hJob = NULL; hPC = NULL; hInWrite = NULL; hOutRead = NULL;
  slot = NULL;
  result = handle;

fail:
  if (attrList) { DeleteProcThreadAttributeList(attrList); free(attrList); }
  if (hJob) CloseHandle(hJob);
  if (hPC) ClosePseudoConsole(hPC);
  if (hInRead) CloseHandle(hInRead);
  if (hInWrite) CloseHandle(hInWrite);
  if (hOutRead) CloseHandle(hOutRead);
  if (hOutWrite) CloseHandle(hOutWrite);
  if (slot) { lock_slots(); memset(slot, 0, sizeof *slot); unlock_slots(); }
out:
  free(job_name_w);
  free(cmdline);
  free(env_block);
  free(cwd_w);
  return result;
}

PTY_API int32_t pty_start_polling(int32_t handle) {
  lock_slots();
  struct pty_slot *s = slot_get(handle);
  if (!s || s->started || s->released) { unlock_slots(); return -EBADF; }
  HANDLE hThread = CreateThread(NULL, 0, waiter_thread_win, s, 0, NULL);
  if (!hThread) {
    TerminateProcess(s->hProcess, 1);
    s->child_gone = 1;
    unlock_slots();
    return -EAGAIN;
  }
  CloseHandle(hThread);
  s->started = 1;
  unlock_slots();
  return 0;
}

PTY_API int32_t pty_poll(int32_t handle, uint8_t *out, uint32_t len, int32_t status[2]) {
  lock_slots();
  struct pty_slot *s = slot_get(handle);
  if (!s || s->released || !s->hOutRead || !s->started) { unlock_slots(); return -EBADF; }
  DWORD avail = 0;
  BOOL peekOk = PeekNamedPipe(s->hOutRead, NULL, 0, NULL, &avail, NULL);
  if (peekOk && avail > 0) {
    DWORD toRead = avail < len ? avail : len;
    DWORD got = 0;
    BOOL readOk = ReadFile(s->hOutRead, out, toRead, &got, NULL);
    unlock_slots();
    return readOk ? (int32_t)got : 0;
  }
  int32_t result = 0;
  if (s->exited) {
    status[0] = s->exit_code;
    status[1] = 0;
    if (s->hPC) { ClosePseudoConsole(s->hPC); s->hPC = NULL; }
    if (s->hInWrite) { CloseHandle(s->hInWrite); s->hInWrite = NULL; }
    if (s->hOutRead) { CloseHandle(s->hOutRead); s->hOutRead = NULL; }
    result = -1;
  }
  unlock_slots();
  return result;
}

PTY_API void pty_release(int32_t handle) {
  HPCON hPC = NULL;
  lock_slots();
  struct pty_slot *s = slot_get(handle);
  if (s && !s->released) {
    s->released = 1;
    hPC = s->hPC;
    s->hPC = NULL;
    slot_maybe_free(s);
  }
  unlock_slots();
  if (hPC) ClosePseudoConsole(hPC);
}

PTY_API int32_t pty_write(int32_t handle, const uint8_t *data, size_t len) {
  lock_slots();
  struct pty_slot *s = slot_get(handle);
  int32_t rc = 0;
  if (!s || s->released) rc = -EBADF;
  else if (!s->hInWrite || s->exited) rc = -EIO;
  else if (len > 0) {
    DWORD written = 0;
    if (!WriteFile(s->hInWrite, data, (DWORD)len, &written, NULL)) rc = -EIO;
  }
  unlock_slots();
  return rc;
}

PTY_API int32_t pty_resize(int32_t handle, uint32_t cols, uint32_t rows) {
  lock_slots();
  struct pty_slot *s = slot_get(handle);
  int32_t rc = 0;
  if (!s || s->released) rc = -EBADF;
  else if (!s->hPC) rc = -EIO;
  else {
    COORD size = { (SHORT)cols, (SHORT)rows };
    rc = SUCCEEDED(ResizePseudoConsole(s->hPC, size)) ? 0 : -EIO;
  }
  unlock_slots();
  return rc;
}

PTY_API int32_t pty_kill(int32_t handle, int32_t sig) {
  (void)sig;
  lock_slots();
  struct pty_slot *s = slot_get(handle);
  int32_t rc = 0;
  if (!s || s->released) rc = -EBADF;
  else if (s->child_gone || !s->hProcess) rc = -ESRCH;
  else rc = TerminateProcess(s->hProcess, 1) ? 0 : -EPERM;
  unlock_slots();
  return rc;
}

PTY_API int32_t pty_pid(int32_t handle) {
  lock_slots();
  struct pty_slot *s = slot_get(handle);
  int32_t pid = s ? (int32_t)s->pid : -EBADF;
  unlock_slots();
  return pid;
}

PTY_API int32_t pty_signal_number(const uint8_t *name, size_t len) {
  static const struct { const char *n; int num; } sigs[] = {
    {"SIGHUP", 1}, {"SIGINT", 2}, {"SIGQUIT", 3}, {"SIGKILL", 9}, {"SIGTERM", 15}
  };
  for (size_t i = 0; i < sizeof sigs / sizeof sigs[0]; i++) {
    if (strlen(sigs[i].n) == len && memcmp(sigs[i].n, name, len) == 0) return sigs[i].num;
  }
  return -EINVAL;
}

PTY_API int32_t pty_strerror(int32_t code, uint8_t *out, size_t out_len) {
  const char *msg = strerror(code);
  if (!msg) msg = "unknown error";
  size_t n = strlen(msg);
  if (n > out_len) n = out_len;
  memcpy(out, msg, n);
  return (int32_t)n;
}

#else /* !_WIN32 */

#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>

#if defined(__APPLE__)
#include <util.h>
#else
#include <pty.h>
#include <linux/close_range.h>
#endif

extern char **environ;

#define PTY_MAX_SLOTS 256
#define FALLBACK_MAX_FD 65536
/* Retry interval for a terminal no process has open. */
#define HANGUP_RECHECK_MS 100

/* Exit code when another caller reaped the child (ECHILD). */
#define PTY_EXIT_UNKNOWN (-1)

struct pty_slot {
  int in_use;
  pid_t pid;
  int master;  /* -1 once closed */
  int wake[2]; /* io thread wake pipe, both ends non-blocking */
  int ready;   /* pipe end the event loop waits on */
  int armed;   /* pty_poll found nothing, and the event loop waits */
  int started;
  int child_gone; /* waiter is done with pid; kill() must not use it */
  int exited;     /* exit_code/exit_signal are final */
  int32_t exit_code;
  int32_t exit_signal;
  int released;
  int io_done;
  int waiter_done;
  uint8_t *wq; /* pending input not yet accepted by the master */
  size_t wq_head;
  size_t wq_len;
  size_t wq_cap;
};

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static struct pty_slot g_slots[PTY_MAX_SLOTS];

static int set_cloexec_nonblock(int fd, int nonblock) {
  int fl = fcntl(fd, F_GETFD);
  if (fl < 0 || fcntl(fd, F_SETFD, fl | FD_CLOEXEC) < 0)
    return -1;
  if (nonblock) {
    fl = fcntl(fd, F_GETFL);
    if (fl < 0 || fcntl(fd, F_SETFL, fl | O_NONBLOCK) < 0)
      return -1;
  }
  return 0;
}

static int make_pipe(int fds[2], int nonblock) {
#if defined(__linux__)
  return pipe2(fds, O_CLOEXEC | (nonblock ? O_NONBLOCK : 0));
#else
  if (pipe(fds) < 0)
    return -1;
  if (set_cloexec_nonblock(fds[0], nonblock) < 0 ||
      set_cloexec_nonblock(fds[1], nonblock) < 0) {
    int saved = errno;
    close(fds[0]);
    close(fds[1]);
    errno = saved;
    return -1;
  }
  return 0;
#endif
}

static struct pty_slot *slot_get(int32_t handle) {
  if (handle < 0 || handle >= PTY_MAX_SLOTS || !g_slots[handle].in_use)
    return NULL;
  return &g_slots[handle];
}

/* Caller holds g_mu. */
static void slot_maybe_free(struct pty_slot *s) {
  if (!(s->released && (!s->started || (s->io_done && s->waiter_done))))
    return;
  if (s->master >= 0)
    close(s->master);
  close(s->wake[0]);
  close(s->wake[1]);
  if (s->ready >= 0)
    close(s->ready);
  free(s->wq);
  memset(s, 0, sizeof *s);
}

static void signal_pipe(int fd) {
  ssize_t r;
  do {
    r = write(fd, "w", 1);
  } while (r < 0 && errno == EINTR);
  /* EAGAIN: the pipe already holds an unread byte. */
}

static void wake_io(struct pty_slot *s) { signal_pipe(s->wake[1]); }

/* Splits NUL-terminated span into a NULL-terminated array (single allocation). */
static char **split_nul_list(const uint8_t *data, size_t len) {
  size_t count = 0;
  for (size_t i = 0; i < len; i++)
    if (data[i] == 0)
      count++;
  if (len > 0 && data[len - 1] != 0)
    count++;
  size_t vec_bytes = (count + 1) * sizeof(char *);
  char **vec = malloc(vec_bytes + len + 1);
  if (!vec)
    return NULL;
  char *strs = (char *)vec + vec_bytes;
  if (len > 0)
    memcpy(strs, data, len);
  strs[len] = 0;
  size_t n = 0;
  char *p = strs;
  while (n < count) {
    vec[n++] = p;
    p += strlen(p) + 1;
  }
  vec[n] = NULL;
  return vec;
}

static char *copy_span(const uint8_t *data, size_t len) {
  char *s = malloc(len + 1);
  if (!s)
    return NULL;
  if (len > 0)
    memcpy(s, data, len);
  s[len] = 0;
  return s;
}

/* Termios settings matching node-pty's src/unix/pty.cc. */
static void default_termios(struct termios *t) {
  memset(t, 0, sizeof *t);
  t->c_iflag = ICRNL | IXON | IXANY | IMAXBEL | BRKINT;
#if defined(IUTF8)
  t->c_iflag |= IUTF8;
#endif
  t->c_oflag = OPOST | ONLCR;
  t->c_cflag = CREAD | CS8 | HUPCL;
  t->c_lflag = ICANON | ISIG | IEXTEN | ECHO | ECHOE | ECHOK | ECHOKE | ECHOCTL;
  t->c_cc[VEOF] = 4;
  t->c_cc[VEOL] = 0xff;
  t->c_cc[VEOL2] = 0xff;
  t->c_cc[VERASE] = 0x7f;
  t->c_cc[VWERASE] = 23;
  t->c_cc[VKILL] = 21;
  t->c_cc[VREPRINT] = 18;
  t->c_cc[VINTR] = 3;
  t->c_cc[VQUIT] = 0x1c;
  t->c_cc[VSUSP] = 26;
  t->c_cc[VSTART] = 17;
  t->c_cc[VSTOP] = 19;
  t->c_cc[VLNEXT] = 22;
  t->c_cc[VDISCARD] = 15;
  t->c_cc[VMIN] = 1;
  t->c_cc[VTIME] = 0;
#if defined(VDSUSP)
  t->c_cc[VDSUSP] = 25;
#endif
#if defined(VSTATUS)
  t->c_cc[VSTATUS] = 20;
#endif
  cfsetispeed(t, B38400);
  cfsetospeed(t, B38400);
}

/* Child side between fork and exec: async-signal-safe calls only. */
static void child_exec(const char *file, char **argv, char **envp,
                       const char *cwd, int err_fd) {
  struct sigaction dfl;
  memset(&dfl, 0, sizeof dfl);
  dfl.sa_handler = SIG_DFL;
  for (int sig = 1; sig < NSIG; sig++)
    sigaction(sig, &dfl, NULL); /* fails harmlessly for SIGKILL/SIGSTOP */
  sigset_t none;
  sigemptyset(&none);
  sigprocmask(SIG_SETMASK, &none, NULL);

  /* Keep inherited descriptors out of the child. err_fd is already
   * close-on-exec, so it closes on a successful exec. */
#if defined(__linux__) && defined(SYS_close_range)
  if (syscall(SYS_close_range, 3U, ~0U, CLOSE_RANGE_CLOEXEC) != 0)
#endif
  {
    long max = sysconf(_SC_OPEN_MAX);
    if (max < 0 || max > FALLBACK_MAX_FD)
      max = FALLBACK_MAX_FD;
    for (int fd = 3; fd < max; fd++) {
      int fl = fcntl(fd, F_GETFD);
      if (fl >= 0)
        fcntl(fd, F_SETFD, fl | FD_CLOEXEC);
    }
  }

  int err = 0;
  if (cwd[0] != 0 && chdir(cwd) < 0) {
    err = errno;
  } else {
    environ = envp;
    execvp(file, argv);
    err = errno;
  }
  ssize_t r;
  do {
    r = write(err_fd, &err, sizeof err);
  } while (r < 0 && errno == EINTR);
  _exit(127);
}

/* Spawns file with NUL-separated argv/env in cwd (empty = current) on a cols x rows PTY.
 * Returns handle >= 0 or -errno (child chdir/exec errors reaped and returned as -errno). */
int32_t pty_spawn(const uint8_t *file, size_t file_len, const uint8_t *argv_blob,
                  size_t argv_len, const uint8_t *env_blob, size_t env_len,
                  const uint8_t *cwd_blob, size_t cwd_len, uint32_t cols,
                  uint32_t rows) {
  char *file_s = copy_span(file, file_len);
  char *cwd_s = copy_span(cwd_blob, cwd_len);
  char **argv = split_nul_list(argv_blob, argv_len);
  char **envp = split_nul_list(env_blob, env_len);
  int32_t result = -ENOMEM;
  int err_pipe[2] = {-1, -1};
  int wake[2] = {-1, -1};
  int master = -1;
  pid_t pid = -1;
  struct pty_slot *slot = NULL;
  int32_t handle = -1;

  if (!file_s || !cwd_s || !argv || !envp)
    goto out;
  if (argv[0] == NULL) {
    result = -EINVAL;
    goto out;
  }

  pthread_mutex_lock(&g_mu);
  for (int i = 0; i < PTY_MAX_SLOTS; i++) {
    if (!g_slots[i].in_use) {
      handle = i;
      slot = &g_slots[i];
      slot->in_use = 1; /* reserved; fields are filled below */
      slot->master = -1;
      slot->wake[0] = slot->wake[1] = slot->ready = -1;
      break;
    }
  }
  pthread_mutex_unlock(&g_mu);
  if (!slot) {
    result = -EMFILE;
    goto out;
  }

  if (make_pipe(err_pipe, 0) < 0 || make_pipe(wake, 1) < 0) {
    result = -errno;
    goto fail;
  }

  struct termios term;
  default_termios(&term);
  struct winsize ws = {.ws_row = (unsigned short)rows,
                       .ws_col = (unsigned short)cols};

  /* Block every signal across fork so the child cannot run the runtime's
   * handlers before it resets them. */
  sigset_t all, old;
  sigfillset(&all);
  pthread_sigmask(SIG_SETMASK, &all, &old);
  pid = forkpty(&master, NULL, &term, &ws);
  if (pid == 0)
    child_exec(file_s, argv, envp, cwd_s, err_pipe[1]);
  int fork_errno = errno;
  pthread_sigmask(SIG_SETMASK, &old, NULL);
  if (pid < 0) {
    result = -fork_errno;
    goto fail;
  }

  close(err_pipe[1]);
  err_pipe[1] = -1;
  int child_err = 0;
  ssize_t r;
  do {
    r = read(err_pipe[0], &child_err, sizeof child_err);
  } while (r < 0 && errno == EINTR);
  if (r == (ssize_t)sizeof child_err) {
    int st;
    while (waitpid(pid, &st, 0) < 0 && errno == EINTR) {
    }
    result = -child_err;
    goto fail;
  }

  if (set_cloexec_nonblock(master, 1) < 0) {
    result = -errno;
    kill(pid, SIGKILL);
    int st;
    while (waitpid(pid, &st, 0) < 0 && errno == EINTR) {
    }
    goto fail;
  }

  pthread_mutex_lock(&g_mu);
  slot->pid = pid;
  slot->master = master;
  slot->wake[0] = wake[0];
  slot->wake[1] = wake[1];
  pthread_mutex_unlock(&g_mu);
  master = -1;
  wake[0] = wake[1] = -1;
  result = handle;
  slot = NULL;

fail:
  if (master >= 0)
    close(master);
  if (wake[0] >= 0)
    close(wake[0]);
  if (wake[1] >= 0)
    close(wake[1]);
  if (slot) {
    pthread_mutex_lock(&g_mu);
    memset(slot, 0, sizeof *slot);
    pthread_mutex_unlock(&g_mu);
  }
out:
  if (err_pipe[0] >= 0)
    close(err_pipe[0]);
  if (err_pipe[1] >= 0)
    close(err_pipe[1]);
  free(file_s);
  free(cwd_s);
  free(argv);
  free(envp);
  return result;
}

/* FFI callers supply file and cwd as C strings, keeping the call within
 * the runtime's eight-argument ABI. */
int32_t pty_spawn_cstr(const char *file, const uint8_t *argv, size_t argv_len,
                       const uint8_t *env, size_t env_len, const char *cwd,
                       uint32_t cols, uint32_t rows) {
  return pty_spawn((const uint8_t *)file, strlen(file), argv, argv_len, env,
                   env_len, (const uint8_t *)cwd, strlen(cwd), cols, rows);
}

/* Caller holds g_mu. Returns 0, or -1 when the master refuses input. */
static int flush_queue_locked(struct pty_slot *s) {
  while (s->wq_len > 0) {
    ssize_t w = write(s->master, s->wq + s->wq_head, s->wq_len);
    if (w > 0) {
      s->wq_head += (size_t)w;
      s->wq_len -= (size_t)w;
    } else if (w < 0 && errno == EINTR) {
      continue;
    } else if (w < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
      return 0;
    } else {
      s->wq_head = 0;
      s->wq_len = 0; /* EIO: the slave side is gone, input has no reader */
      return -1;
    }
  }
  s->wq_head = 0;
  if (s->wq_cap > 65536) {
    free(s->wq);
    s->wq = NULL;
    s->wq_cap = 0;
  }
  return 0;
}

static void *io_thread(void *arg) {
  struct pty_slot *s = arg;
  int hung_up = 0;
  pthread_mutex_lock(&g_mu);
  while (!s->released && s->master >= 0) {
    if (s->armed && s->exited) {
      s->armed = 0;
      signal_pipe(s->ready);
    }
    short events = (short)((s->armed ? POLLIN : 0) | (s->wq_len > 0 ? POLLOUT : 0));
    struct pollfd pfd[2] = {
        {.fd = s->wake[0], .events = POLLIN},
        {.fd = events && !hung_up ? s->master : -1, .events = events},
    };
    pthread_mutex_unlock(&g_mu);
    int pr = poll(pfd, 2, hung_up ? HANGUP_RECHECK_MS : -1);
    int failed = pr < 0 && errno != EINTR;
    if (pr > 0 && pfd[0].revents) {
      char drain[64];
      while (read(pfd[0].fd, drain, sizeof drain) > 0) {
      }
    }
    pthread_mutex_lock(&g_mu);
    if (failed)
      break;
    hung_up = 0;
    if (pr <= 0 || s->master < 0)
      continue;
    if (pfd[1].revents & POLLOUT)
      flush_queue_locked(s);
    if (s->armed && (pfd[1].revents & POLLIN)) {
      s->armed = 0;
      signal_pipe(s->ready);
    } else if (pfd[1].revents & (POLLHUP | POLLERR)) {
      hung_up = 1;
    }
  }
  if (s->master >= 0)
    close(s->master); /* hangs up the session if the child is still alive */
  s->master = -1;
  if (s->armed && !s->released)
    signal_pipe(s->ready); /* poll failed, and pty_poll reports it */
  s->wq_len = 0;
  s->io_done = 1;
  slot_maybe_free(s);
  pthread_mutex_unlock(&g_mu);
  return NULL;
}

static void *waiter_thread(void *arg) {
  struct pty_slot *s = arg;
  pthread_mutex_lock(&g_mu);
  pid_t pid = s->pid;
  pthread_mutex_unlock(&g_mu);

  /* WNOWAIT retains zombie until child_gone is set, preventing pty_kill on a recycled PID. */
  siginfo_t si;
  int r;
  do {
    memset(&si, 0, sizeof si);
    r = waitid(P_PID, (id_t)pid, &si, WEXITED | WNOWAIT);
  } while (r < 0 && errno == EINTR);

  int32_t code = PTY_EXIT_UNKNOWN, sig = 0;
  pthread_mutex_lock(&g_mu);
  s->child_gone = 1;
  pthread_mutex_unlock(&g_mu);
  if (r == 0) {
    int st = 0;
    pid_t w;
    do {
      w = waitpid(pid, &st, 0);
    } while (w < 0 && errno == EINTR);
    if (w == pid && WIFEXITED(st)) {
      code = WEXITSTATUS(st);
    } else if (w == pid && WIFSIGNALED(st)) {
      code = 0;
      sig = WTERMSIG(st);
    }
  }

  pthread_mutex_lock(&g_mu);
  s->exit_code = code;
  s->exit_signal = sig;
  s->exited = 1;
  wake_io(s);
  s->waiter_done = 1;
  slot_maybe_free(s);
  pthread_mutex_unlock(&g_mu);
  return NULL;
}

/* Caller holds g_mu and no waiter thread owns the child. */
static void reap_unstarted_child(struct pty_slot *s) {
  kill(s->pid, SIGKILL);
  while (waitpid(s->pid, NULL, 0) < 0 && errno == EINTR) {
  }
  s->child_gone = 1;
}

/* Starts slot threads; returns readiness fd (caller reads/closes) or -errno. Foreign threads never enter JS. */
int32_t pty_start(int32_t handle) {
  pthread_mutex_lock(&g_mu);
  struct pty_slot *s = slot_get(handle);
  if (!s || s->started || s->released) {
    pthread_mutex_unlock(&g_mu);
    return -EBADF;
  }
  int ready[2];
  if (make_pipe(ready, 1) < 0) {
    int err = errno;
    reap_unstarted_child(s);
    pthread_mutex_unlock(&g_mu);
    return -err;
  }
  s->ready = ready[1];
  s->armed = 1;
  pthread_attr_t attr;
  pthread_attr_init(&attr);
  pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
  pthread_t waiter, io;
  int err = pthread_create(&waiter, &attr, waiter_thread, s);
  if (err == 0) {
    s->started = 1;
    err = pthread_create(&io, &attr, io_thread, s);
    if (err != 0) {
      /* The waiter reaps the child. */
      kill(s->pid, SIGKILL);
      s->io_done = 1;
    }
  } else {
    reap_unstarted_child(s);
  }
  pthread_attr_destroy(&attr);
  pthread_mutex_unlock(&g_mu);
  if (err != 0) {
    close(ready[0]);
    return -err;
  }
  return ready[0];
}

/* Returns bytes read, 0 if empty, or -1 with exit status once exited and drained. */
int32_t pty_poll(int32_t handle, uint8_t *out, uint32_t len, int32_t status[2]) {
  pthread_mutex_lock(&g_mu);
  struct pty_slot *s = slot_get(handle);
  if (!s || s->released || s->master < 0 || !s->started) {
    pthread_mutex_unlock(&g_mu);
    return -EBADF;
  }
  /* Linux returns at most 4 KB per read. */
  size_t size = 0;
  while (size < len) {
    ssize_t n = read(s->master, out + size, len - size);
    if (n > 0)
      size += (size_t)n;
    else if (n == 0 || errno != EINTR)
      break;
  }
  int32_t result = (int32_t)size;
  if (size == 0 && s->exited) {
    status[0] = s->exit_code;
    status[1] = s->exit_signal;
    close(s->master);
    s->master = -1;
    wake_io(s);
    result = -1;
  } else if (size < 4096) {
    /* Re-arm immediately on small/empty reads (low echo latency); >=4 KiB bursts coalesce briefly. */
    s->armed = 1;
    wake_io(s);
  }
  pthread_mutex_unlock(&g_mu);
  return result;
}

/* Releases handle; io thread closes master (sending SIGHUP) while waiter still reaps. */
void pty_release(int32_t handle) {
  pthread_mutex_lock(&g_mu);
  struct pty_slot *s = slot_get(handle);
  if (s && !s->released) {
    s->released = 1;
    if (s->started && !s->io_done)
      wake_io(s);
    slot_maybe_free(s);
  }
  pthread_mutex_unlock(&g_mu);
}

/* Queues input for child; returns 0, -EBADF (unknown), -EIO (master closed), or -ENOMEM. */
int32_t pty_write(int32_t handle, const uint8_t *data, size_t len) {
  pthread_mutex_lock(&g_mu);
  struct pty_slot *s = slot_get(handle);
  int32_t rc = 0;
  if (!s || s->released) {
    rc = -EBADF;
  } else if (s->master < 0 || s->exited) {
    rc = -EIO;
  } else if (len > 0) {
    size_t off = 0;
    if (s->wq_len == 0) {
      while (off < len) {
        ssize_t w = write(s->master, data + off, len - off);
        if (w > 0) {
          off += (size_t)w;
        } else if (w < 0 && errno == EINTR) {
          continue;
        } else if (w < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
          break;
        } else {
          rc = -EIO;
          off = len;
          break;
        }
      }
    }
    size_t rem = len - off;
    if (rem > 0) {
      if (s->wq_head > 0 && s->wq_head + s->wq_len + rem > s->wq_cap) {
        if (s->wq_len > 0)
          memmove(s->wq, s->wq + s->wq_head, s->wq_len);
        s->wq_head = 0;
      }
      if (s->wq_head + s->wq_len + rem > s->wq_cap) {
        size_t cap = s->wq_cap ? s->wq_cap : 4096;
        while (cap < s->wq_head + s->wq_len + rem)
          cap *= 2;
        uint8_t *grown = realloc(s->wq, cap);
        if (!grown) {
          pthread_mutex_unlock(&g_mu);
          return -ENOMEM;
        }
        s->wq = grown;
        s->wq_cap = cap;
      }
      memcpy(s->wq + s->wq_head + s->wq_len, data + off, rem);
      s->wq_len += rem;
      if (off == 0) {
        if (flush_queue_locked(s) < 0)
          rc = -EIO;
      }
      if (rc == 0 && s->wq_len > 0)
        wake_io(s); /* io thread waits for POLLOUT and flushes the rest */
    }
  }
  pthread_mutex_unlock(&g_mu);
  return rc;
}

/* Resizes PTY (kernel sends SIGWINCH); returns 0, -EBADF, -EIO (closed), or -errno. */
int32_t pty_resize(int32_t handle, uint32_t cols, uint32_t rows) {
  pthread_mutex_lock(&g_mu);
  struct pty_slot *s = slot_get(handle);
  int32_t rc;
  if (!s || s->released) {
    rc = -EBADF;
  } else if (s->master < 0) {
    rc = -EIO;
  } else {
    struct winsize ws = {.ws_row = (unsigned short)rows,
                         .ws_col = (unsigned short)cols};
    rc = ioctl(s->master, TIOCSWINSZ, &ws) < 0 ? -errno : 0;
  }
  pthread_mutex_unlock(&g_mu);
  return rc;
}

/* Send sig to the child. Returns 0, -EBADF, -ESRCH once it was reaped, or
 * kill()'s -errno. */
int32_t pty_kill(int32_t handle, int32_t sig) {
  pthread_mutex_lock(&g_mu);
  struct pty_slot *s = slot_get(handle);
  int32_t rc;
  if (!s || s->released)
    rc = -EBADF;
  else if (s->child_gone)
    rc = -ESRCH;
  else
    rc = kill(s->pid, sig) < 0 ? -errno : 0;
  pthread_mutex_unlock(&g_mu);
  return rc;
}

int32_t pty_pid(int32_t handle) {
  pthread_mutex_lock(&g_mu);
  struct pty_slot *s = slot_get(handle);
  int32_t pid = s ? (int32_t)s->pid : -EBADF;
  pthread_mutex_unlock(&g_mu);
  return pid;
}

static const struct {
  const char *name;
  int num;
} k_signals[] = {
    {"SIGHUP", SIGHUP},   {"SIGINT", SIGINT},     {"SIGQUIT", SIGQUIT},
    {"SIGILL", SIGILL},   {"SIGTRAP", SIGTRAP},   {"SIGABRT", SIGABRT},
    {"SIGBUS", SIGBUS},   {"SIGFPE", SIGFPE},     {"SIGKILL", SIGKILL},
    {"SIGUSR1", SIGUSR1}, {"SIGSEGV", SIGSEGV},   {"SIGUSR2", SIGUSR2},
    {"SIGPIPE", SIGPIPE}, {"SIGALRM", SIGALRM},   {"SIGTERM", SIGTERM},
    {"SIGCHLD", SIGCHLD}, {"SIGCONT", SIGCONT},   {"SIGSTOP", SIGSTOP},
    {"SIGTSTP", SIGTSTP}, {"SIGTTIN", SIGTTIN},   {"SIGTTOU", SIGTTOU},
    {"SIGURG", SIGURG},   {"SIGXCPU", SIGXCPU},   {"SIGXFSZ", SIGXFSZ},
    {"SIGVTALRM", SIGVTALRM}, {"SIGPROF", SIGPROF}, {"SIGWINCH", SIGWINCH},
    {"SIGIO", SIGIO},     {"SIGSYS", SIGSYS},
};

/* Platform number for a signal name such as "SIGTERM", or -EINVAL. */
int32_t pty_signal_number(const uint8_t *name, size_t len) {
  for (size_t i = 0; i < sizeof k_signals / sizeof k_signals[0]; i++) {
    const char *n = k_signals[i].name;
    if (strlen(n) == len && memcmp(n, name, len) == 0)
      return k_signals[i].num;
  }
  return -EINVAL;
}

/* Copy strerror(code) into out without a terminator; returns the byte count
 * written (truncated to out_len). */
int32_t pty_strerror(int32_t code, uint8_t *out, size_t out_len) {
  char buf[256];
#if defined(__GLIBC__)
  const char *msg = strerror_r(code, buf, sizeof buf); /* GNU variant */
#else
  const char *msg = strerror_r(code, buf, sizeof buf) == 0 ? buf : "";
#endif
  size_t n = strlen(msg);
  if (n > out_len)
    n = out_len;
  memcpy(out, msg, n);
  return (int32_t)n;
}

#endif /* !_WIN32 */
