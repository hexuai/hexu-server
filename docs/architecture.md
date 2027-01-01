# Architecture

`hexu-server` turns backend runtimes into single-file portable executables with zero system Node.js dependency.

## Self-extracting launcher (`src/main.rs`)

- Compresses the staged backend bundle (`tar` + `zstd --long=23`) and embeds the archive and 16-hex-char release ID into the Rust launcher via `HEXU_SERVER_PAYLOAD` and `HEXU_SERVER_PAYLOAD_ID`.
- On first invocation, atomically unpacks into `$HEXU_SERVER_DIR/<id>` (falling back to `$HEXUD_DIR`, `$XDG_DATA_HOME/hexu-server`, or `~/.local/share/hexu-server`) using `renameat_with(RENAME_NOREPLACE)` / `MoveFileW`, then `exec`s the unpacked binary.
- Supports `--unpack=<dir>` for package managers and `hexu install`.

## Static Linux builds and `PORF_FFI_LINKED`

- Linux releases compile against musl via Zig 0.17.1 with static `libuv`, `openssl`, `zlib`, `brotli`, `zstd`, and `sqlite3` built from SHA-256-verified sources in `deps/static/sources.sha256`.
- Because static musl binaries have no `dlopen(3)`, patch `32` routes `node:ffi` lookups through static symbol tables in `deps/static/programs.c` (`libsqlite3`, `libhexu-paseo-pty`) and `deps/static/speech.c` (`libhexu-paseo-sherpa`).
- `hexu-paseo-transcribe` links dynamically against glibc 2.28+ so system GPU drivers can load at runtime.

## Backend separation

`hexu-server` owns the packaging, Porffor patch set, static libraries, and launcher. Backend TypeScript sources live in their own repositories (starting with `maci0/hexu-paseo`, passed via `HEXU_PASEO_DIR`) and bundled plugins live in `maci0/hexu/plugins` (passed via `HEXU_PLUGINS_DIR`).
