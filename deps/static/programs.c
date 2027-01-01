// The functions of libsqlite3 and libhexu-paseo-pty that a static program reaches through node:ffi, which
// has no libraries to load there. See porffor/patches/32-runtime-node-ffi-use-linked-libraries.patch.
#define SQLITE(F) \
  F(sqlite3_open_v2) \
  F(sqlite3_close_v2) \
  F(sqlite3_errmsg) \
  F(sqlite3_errstr) \
  F(sqlite3_busy_timeout) \
  F(sqlite3_exec) \
  F(sqlite3_get_autocommit) \
  F(sqlite3_changes64) \
  F(sqlite3_last_insert_rowid) \
  F(sqlite3_prepare_v2) \
  F(sqlite3_reset) \
  F(sqlite3_clear_bindings) \
  F(sqlite3_finalize) \
  F(sqlite3_bind_parameter_count) \
  F(sqlite3_bind_null) \
  F(sqlite3_bind_int64) \
  F(sqlite3_bind_double) \
  F(sqlite3_bind_text) \
  F(sqlite3_bind_blob) \
  F(sqlite3_step) \
  F(sqlite3_column_count) \
  F(sqlite3_column_name) \
  F(sqlite3_column_type) \
  F(sqlite3_column_int64) \
  F(sqlite3_column_double) \
  F(sqlite3_column_text) \
  F(sqlite3_column_blob) \
  F(sqlite3_column_bytes)

#define PTY(F) \
  F(pty_spawn_cstr) \
  F(pty_start) \
  F(pty_poll) \
  F(pty_release) \
  F(pty_pid) \
  F(pty_resize) \
  F(pty_write) \
  F(pty_kill) \
  F(pty_signal_number) \
  F(pty_strerror)

// Only the addresses are used, so the types do not matter.
#define DECLARE(name) extern void name(void);
SQLITE(DECLARE)
PTY(DECLARE)

// These stand in for the functions of SQLite: see sqlite-checkpoint.c. The first row of a name counts.
extern void paseo_sqlite3_open_v2(void), paseo_sqlite3_prepare_v2(void), paseo_sqlite3_close_v2(void);

const struct { const char *library, *name; void (*function)(void); } porf_ffi_linked[] = {
  { "libsqlite3.so.0", "sqlite3_open_v2", paseo_sqlite3_open_v2 },
  { "libsqlite3.so.0", "sqlite3_prepare_v2", paseo_sqlite3_prepare_v2 },
  { "libsqlite3.so.0", "sqlite3_close_v2", paseo_sqlite3_close_v2 },
#define ROW(name) { "libsqlite3.so.0", #name, name },
  SQLITE(ROW)
#undef ROW
#define ROW(name) { "libhexu-paseo-pty.so", #name, name },
  PTY(ROW)
#undef ROW
#define ROW(name) { "libpaseo-pty.so", #name, name },
  PTY(ROW)
  { 0 },
};
