// Checkpoints of a write-ahead log on a thread of their own. SQLite runs them inside the commit that
// crosses its limit, where syncing the log and the database can stop the daemon for a second on a
// busy disk. Paseo has a worker thread for this, which a Porffor program cannot start.
//
// The writer still syncs once whenever the log starts over, so the limit is higher than SQLite's.
#define _GNU_SOURCE
#include <pthread.h>
#include <signal.h>
#include <sqlite3.h>
#include <stdlib.h>
#include <string.h>

#ifndef PASEO_CHECKPOINT_BYTES
#define PASEO_CHECKPOINT_BYTES (64ll << 20)
#endif
// a log this large is copied on the writer's thread: the checkpoint thread fails or cannot keep up
#define PASEO_CHECKPOINT_BACKSTOP 4

struct checkpointer {
  struct checkpointer *next;
  sqlite3 *db;
  char *path;
  int pages, next_pages, started, wanted, running, stop;
  pthread_t thread;
  pthread_mutex_t lock;
  pthread_cond_t changed;
};

static struct checkpointer *all;
static pthread_mutex_t all_lock = PTHREAD_MUTEX_INITIALIZER;

static void *checkpoint_thread(void *arg) {
  struct checkpointer *c = arg;
  sqlite3 *own = NULL;
  pthread_mutex_lock(&c->lock);
  for (;;) {
    while (!c->wanted && !c->stop) pthread_cond_wait(&c->changed, &c->lock);
    if (c->stop) break;
    c->wanted = 0;
    c->running = 1;
    pthread_mutex_unlock(&c->lock);
    if (own == NULL && sqlite3_open_v2(c->path, &own, SQLITE_OPEN_READWRITE, NULL) != SQLITE_OK) {
      sqlite3_close_v2(own);
      own = NULL;
    }
    if (own != NULL) {
      sqlite3_exec(own, "PRAGMA synchronous = NORMAL", NULL, NULL, NULL);
      // passive: it takes no lock that a writer or a reader waits for
      sqlite3_wal_checkpoint_v2(own, NULL, SQLITE_CHECKPOINT_PASSIVE, NULL, NULL);
    }
    pthread_mutex_lock(&c->lock);
    c->running = 0;
    pthread_cond_broadcast(&c->changed);
  }
  pthread_mutex_unlock(&c->lock);
  sqlite3_close_v2(own);
  return NULL;
}

static int start(struct checkpointer *c) {
  pthread_attr_t attr;
  sigset_t every, before;
  if (pthread_attr_init(&attr) != 0) return 0;
  pthread_attr_setstacksize(&attr, 1 << 20); // the default of musl is 128 KB
  sigfillset(&every);
  pthread_sigmask(SIG_SETMASK, &every, &before);
  c->started = pthread_create(&c->thread, &attr, checkpoint_thread, c) == 0;
  pthread_sigmask(SIG_SETMASK, &before, NULL);
  pthread_attr_destroy(&attr);
  return c->started;
}

// Runs after each commit. A result other than SQLITE_OK would make the finished commit look failed.
static int committed(void *arg, sqlite3 *db, const char *schema, int pages) {
  struct checkpointer *c = arg;
  if (strcmp(schema, "main") != 0) return SQLITE_OK;
  if (pages < c->pages) c->next_pages = c->pages; // the log started over
  if (pages < c->next_pages) return SQLITE_OK;
  // Under steady writes a pass never copies the last pages, so it is repeated in steps, not after each commit.
  c->next_pages = pages + c->pages / 4;
  if (pages >= c->pages * PASEO_CHECKPOINT_BACKSTOP || (!c->started && !start(c))) {
    sqlite3_wal_checkpoint_v2(db, schema, SQLITE_CHECKPOINT_PASSIVE, NULL, NULL);
    return SQLITE_OK;
  }
  pthread_mutex_lock(&c->lock);
  if (!c->running) {
    c->wanted = 1;
    pthread_cond_broadcast(&c->changed);
  }
  pthread_mutex_unlock(&c->lock);
  return SQLITE_OK;
}

static void limit_from_page_size(struct checkpointer *c) {
  sqlite3_stmt *s;
  sqlite3_int64 size = 0;
  if (sqlite3_prepare_v2(c->db, "PRAGMA page_size", -1, &s, NULL) == SQLITE_OK && sqlite3_step(s) == SQLITE_ROW) size = sqlite3_column_int64(s, 0);
  sqlite3_finalize(s);
  c->next_pages = c->pages = (int)(PASEO_CHECKPOINT_BYTES / (size > 0 ? size : 4096));
}

int paseo_sqlite3_open_v2(const char *path, sqlite3 **db, int flags, const char *vfs) {
  const int result = sqlite3_open_v2(path, db, flags, vfs);
  if (result != SQLITE_OK || (flags & SQLITE_OPEN_READONLY) != 0) return result;
  const char *file = sqlite3_db_filename(*db, "main");
  struct checkpointer *c = file != NULL && *file != 0 ? calloc(1, sizeof(*c)) : NULL;
  if (c == NULL) return result; // in memory, or SQLite keeps its own checkpoints
  c->path = strdup(file);
  if (c->path == NULL) {
    free(c);
    return result;
  }
  c->db = *db;
  pthread_mutex_init(&c->lock, NULL);
  pthread_cond_init(&c->changed, NULL);
  pthread_mutex_lock(&all_lock);
  c->next = all;
  all = c;
  pthread_mutex_unlock(&all_lock);
  return result;
}

static struct checkpointer *find(sqlite3 *db, int remove) {
  pthread_mutex_lock(&all_lock);
  struct checkpointer **at = &all;
  while (*at != NULL && (*at)->db != db) at = &(*at)->next;
  struct checkpointer *c = *at;
  if (c != NULL && remove) *at = c->next;
  pthread_mutex_unlock(&all_lock);
  return c;
}

int paseo_sqlite3_prepare_v2(sqlite3 *db, const char *sql, int bytes, sqlite3_stmt **statement, const char **tail) {
  if (sql != NULL && sqlite3_strnicmp(sql, "PRAGMA wal_checkpoint", 21) == 0) {
    // SQLite refuses a second checkpoint at once, and only a commit on this thread starts another
    struct checkpointer *c = find(db, 0);
    if (c != NULL && c->started) {
      pthread_mutex_lock(&c->lock);
      while (c->running || c->wanted) pthread_cond_wait(&c->changed, &c->lock);
      pthread_mutex_unlock(&c->lock);
    }
  }
  const int result = sqlite3_prepare_v2(db, sql, bytes, statement, tail);
  // the program sets the page size and the log mode after opening, and may set its own limit
  if (sql != NULL && sqlite3_strnicmp(sql, "PRAGMA journal_mode = WAL", 25) == 0) {
    struct checkpointer *c = find(db, 0);
    if (c != NULL) {
      limit_from_page_size(c);
      sqlite3_wal_hook(db, committed, c);
    }
  }
  return result;
}

int paseo_sqlite3_close_v2(sqlite3 *db) {
  struct checkpointer *c = find(db, 1);
  if (c != NULL) {
    sqlite3_wal_hook(db, NULL, NULL);
    if (c->started) {
      pthread_mutex_lock(&c->lock);
      c->stop = 1;
      pthread_cond_broadcast(&c->changed);
      pthread_mutex_unlock(&c->lock);
      pthread_join(c->thread, NULL);
    }
    pthread_cond_destroy(&c->changed);
    pthread_mutex_destroy(&c->lock);
    free(c->path);
    free(c);
  }
  return sqlite3_close_v2(db);
}
