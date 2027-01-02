# Porffor patches reference

Pins [porffor-revision](../porffor-revision) (`ec1cba0`, alpha 30). Sets: [patches/porffor](../porffor/patches) (25), [patches/porffor-node-modules](../porffor/node-modules-patches) (1). `make porffor-compiler` checks out `.scratch/porffor/<key>`, applies `patches/porffor/*.patch` lexically, runs `compiler/precompile.js`. `make patches` applies `patches/porffor-node-modules/*.patch` to `paseo/node_modules/`. Number gaps = dropped/folded patches.

## Upstream PR rules (`CanadaHonk/porffor`)

- **AI (`AI_POLICY.md`):** disclose tool use/scope, own diff, write PR prose yourself (LLM prose closed, esp. batches); treat notes below as facts, never paste.
- **Scope/style (`.editorconfig`):** minimal single-bugfix diffs (no bundled features); 2-space, LF, UTF-8, no trailing whitespace, no forced final newline.
- **Titles:** `<area>: <short lowercase imperative>` (e.g. `codegen: keep thenables returned by annotated async functions`, `builtins/regexp: read UTF-16 sources as UTF-16`).
- **Rebase:** `1822edd` (`compiler: compile programs from whole-program types`) moved `compiler/{ada,uwebsockets,parse}.js` and `compiler/uwebsockets/porf_uws.cpp` to `compiler/deps/` & `compiler/syntax/`, rewriting `codegen.js`, `render.js`, `builtins/`. Rebase on `main`; verify repro fails before/passes after (`01`, `04`, `36` may be resolved/reshaped).
- **Checks:** after `compiler/builtins/*.ts` edits, run `node --experimental-import-text compiler/precompile.js` (check if upstream commits `compiler/builtins_precompiled.js`). Run `./selfhost verify` and `node test262/selfhost.js harness --threads=4 --expect-passes=113` (or a relevant subset) for compiler/builtin semantics.

Alpha 28 notes/benches: [porffor-upstream.md](https://github.com/hexuai/hexu/blob/main/docs/research/porffor-upstream.md).

## Summary

[01](#01-codegen-keep-thenables-returned-by-annotated-async-functions) (Codegen; Ready `#377`; `make porffor-async-return-check`),
[04](#04-codegen-walk-nested-member-expressions-once) (Codegen; Ready, add repro; `make porffor-cli`, `make porffor-worker`),
[05](#05-builtins-regexp-read-utf-16-sources-as-utf-16) (Builtins; Ready; `make porffor-regexp-check`),
[06](#06-runtimenode-add-nodesqlite-through-nodeffi) (`node:sqlite`; Open issue; `make porffor-sqlite-check`),
[08](#08-runtimenode-build-with-openssl-30-and-libuv-148) (TLS/Crypto/libuv; Open issue; [porffor-latest.yml](../.github/workflows/porffor-latest.yml) Ubuntu 24.04),
[10](#10-runtimenodeperf_hooks-add-monitoreventloopdelay) (`node:perf_hooks`; Open issue; `make porffor-event-loop-delay-check`),
[11](#11-runtimenodestream-keep-web-stream-adapters-on-named-import) (`node:stream`; Split first; `make porffor-web-stream-check`),
[13](#13-runtimenode-wake-for-unreferenced-file-watchers) (`node:fs`/libuv; Ready; `make porffor-fs-watch-check`),
[26](#26-runtimenodeffi-read-32-bit-bigint-limbs) (`node:ffi`; Ready; `make porffor-sqlite-check`),
[27](#27-runtimenodechild_process-accept-undefined-maxbuffer) (`node:child_process`; Ready; `make porffor-child-process-check`),
[28](#28-gc-keep-the-closure-of-an-unstarted-generator) (GC; Ready; `make porffor-generator-gc-check`),
[29](#29-windows-support) (Windows x64; Split first; [porffor-release.yml](../.github/workflows/release.yml) Windows x64),
[30](#30-runtimenodebuffer-bufferconcat-empty-list) (`node:buffer`; Ready; `make porffor-node-parity-check`),
[32](#32-runtimenodeffi-use-statically-linked-libraries) (`node:ffi` static; Downstream; Linux static, `make porffor-smoke`, `make porffor-pty-check`),
[33](#33-gc-report-span-allocation-details-on-oom) (GC diagnostics; Ready; [porffor-span-oom-check.ts](../scripts/porffor-span-oom-check.ts)),
[34](#34-gc-scan-across-run-cursor-when-wrapping-in-porf_gc_pool_run) (GC allocator; Ready; [porffor-span-oom-check.ts](../scripts/porffor-span-oom-check.ts), `make porffor-gc-pause-check`),
[35](#35-gc-mark-large-heaps-in-a-forked-snapshot) (GC latency Linux; Open issue; `make porffor-gc-pause-check`),
[36](#36-codegen-do-not-resolve-shadowed-or-unscoped-call-return-types) (Codegen; Ready; `make porffor-call-return-type-check`, `make porffor-standard-client-check`),
[37](#37-builtins-hash-bigint-keys-by-value-in-collections) (Builtins; Ready; `make porffor-node-parity-check`, `make porffor-standard-client-check`),
[38](#38-gc-throw-rangeerror-on-span-exhaustion) (GC OOM; Open issue; [porffor-span-oom-check.ts](../scripts/porffor-span-oom-check.ts)),
[39](#39-compiler-size-flags-for-cold-compilation-units) (Compiler size flags; Downstream; `make daemon`, `make dist`),
[40](#40-gc-mark-builtin-object-roots-as-objects) (GC roots; Ready; `make porffor-gc-root-type-check`),
[41](#41-gc-check-block-kind-and-extent-before-tracing) (GC tracing; Ready; `make porffor-gc-root-type-check`),
[42](#42-codegen-keep-loop-captures-with-their-function) (Codegen; Ready; `make porffor-loop-closure-check`),
[43](#43-retry-the-ada-download) (native dependency download; `make porffor-compiler`),
[bcryptjs-cipher](#bcryptjs-cipher-dependency-patch) (`bcryptjs`; Downstream; `make porffor-bcrypt-check`).

## Compiler and runtime patches (`patches/porffor/`)

### `01`: codegen: keep thenables returned by annotated async functions

[01](../porffor/patches/01-codegen-keep-thenables-returned-by-annotated-async-functions.patch) (`compiler/codegen.js`): stops `generateFunc` applying TS return annotations to non-generator `async` functions; drops `unwrapPromise` from `extractTypeAnnotation` (unwrapping `Promise<T>` mistyped forwarded thenables like query wrappers as `T`).
Repro: `async function f(p: Promise<string[]>): Promise<string[]> { return p; } console.log((await f(Promise.resolve(['ok'])))[0]);` (`undefined`→`ok`); `make porffor-async-return-check` ([script](../scripts/porffor-async-return-check.ts)).
Upstream: Ready; ref `#377` (closed post-`6398dff6`; maintainer invited follow-up if a case still fails); `./selfhost verify`.

### `04`: codegen: walk nested member expressions once

[04](../porffor/patches/04-codegen-walk-nested-member-expressions-once.patch) (`compiler/codegen.js`): hoists `objectOut` in `objectHack` so fallback reuses `node.object` instead of recursing twice per nested `MemberExpression` (ends `O(2^depth)` stalls on deep Paseo server/validator chains).
Repro: compile 25+ nested accesses (`a.b.c...`), compare time; `make porffor-cli`, `make porffor-worker`.
Upstream: Ready with synthetic repro/timing; `./selfhost verify`.

### `05`: builtins: RegExp read UTF-16 sources as UTF-16

[05](../porffor/patches/05-builtins-regexp-read-utf-16-sources-as-utf-16.patch) (`compiler/builtins/regexp.ts`): adds `__Porffor_regex_escapeWide` so UTF-16 (`TYPES.string`) `RegExp.prototype.source` handles 16-bit units (Latin-1 `bytestring` unchanged; byte-wise escaping of `/` and line terminators broke UTF-16 patterns like LinkifyIt full-width punctuation at startup).
Repro: `console.log(new RegExp('\u4e2d/').source === '\u4e2d\\/');` (`false`→`true`); `make porffor-regexp-check` ([smoke](../porffor/smoke/regexp-smoke.mjs)).
Upstream: Ready post-`1822edd`; consider width-parameterized `source$get` (kept separate to shrink `ec1cba0` diff), regen `builtins_precompiled.js`, run `test262` `built-ins/RegExp/prototype/source`.

### `06`: runtime/node: add `node:sqlite` through `node:ffi`

[06](../porffor/patches/06-runtime-node-add-node-sqlite-through-node-ffi.patch) (`runtime/node/{sources,sqlite}.js`): adds `node:sqlite` (`DatabaseSync`) over `node:ffi` (Linux `libsqlite3.so.0`, macOS `/usr/lib/libsqlite3.dylib`, Windows `libsqlite3-0.dll` + `sqlite3.dll` fallback) with 128-entry per-DB LRU `sqlite3_stmt` + column-name cache (uncached overflow on concurrent same-SQL iteration; finalized on eviction/`close()`, no GC finalizers). Alpha 30 lacks `node:sqlite` (daemon agents/timelines/workspaces/state); caching avoids repeated `sqlite3_prepare_v2`/decoding.
Check: `make porffor-sqlite-check` ([script](../scripts/porffor-sqlite-check.mjs)).
Upstream: Open issue (subset: no named params, custom funcs, session API; uses `node:ffi`, not direct link).

### `08`: runtime/node: build with OpenSSL 3.0 and libuv 1.48

[08](../porffor/patches/08-runtime-node-build-with-openssl-3.0-and-libuv-1.48.patch) (`runtime/node/{crypto,tls}.js`, `runtime/node/internal/uv.js`): replaces OpenSSL 3.3 `EVP_MD_CTX_dup` with `EVP_MD_CTX_new`+`EVP_MD_CTX_copy_ex`; guards `X509_STORE_get1_objects`/`sk_X509_OBJECT_pop_free` on `OPENSSL_VERSION_NUMBER >= 0x30300000L` (fallback `X509_STORE_get0_objects`); guards `UV_TCP_REUSEPORT`/`UV_UDP_REUSEPORT` on `UV_VERSION_HEX >= 0x013100` (`UV_ENOTSUP`). Needed for Ubuntu 24.04 OpenSSL 3.0.13 / libuv 1.48.0 (`porffor-latest` + plugins).
Check: build `node:crypto`/`tls`/`net` vs Ubuntu 24.04 `libssl-dev`+`libuv1-dev`; [porffor-latest.yml](../.github/workflows/porffor-latest.yml).
Upstream: Open issue (CI pins newer deps); split OpenSSL/libuv PRs.

### `10`: runtime/node/perf_hooks: add `monitorEventLoopDelay`

[10](../porffor/patches/10-runtime-node-perf_hooks-add-monitoreventloopdelay.patch) (`runtime/node/perf_hooks.js`): `monitorEventLoopDelay({ resolution = 10 })`: unreferenced `setInterval`, bounded log-bucket histogram (`enable()`, `disable()`, `reset()`, `min`, `max`, `count`, `percentile(p)`). Used by `paseo/packages/server/src/server/websocket/event-loop-delay.ts`.
Check: `make porffor-event-loop-delay-check` ([smoke](../porffor/smoke/event-loop-delay-smoke.mjs)).
Upstream: Open issue (`IntervalHistogram` subset; omits `mean`, `stddev`, `exceeds`, `percentiles`).

### `11`: runtime/node/stream: keep web stream adapters on named import

[11](../porffor/patches/11-runtime-node-stream-keep-web-stream-adapters-on-named-import.patch) (`runtime/node/internal/webstreams/adapters.js`, `runtime/node/stream.js`): adds `newWritableStreamFromStreamWritable` (`Writable.toWeb`); attaches `Readable.{from,to}Web` + `Writable.toWeb` inside `/* @__PURE__ */` export initializers (linker dropped top-level side effects on named imports leaving `Readable.toWeb` undefined; child-process/stream bridges need `Writable.toWeb`).
Repro: `import { Readable } from 'node:stream'; console.log(typeof Readable.toWeb);` (`undefined`→`function`); `make porffor-web-stream-check` ([script](../scripts/porffor-web-stream-check.mjs)).
Upstream: split (1) `Readable.{from,to}Web` fix (ready), (2) `Writable.toWeb`.

### `13`: runtime/node: wake for unreferenced file watchers

[13](../porffor/patches/13-runtime-node-wake-for-unreferenced-file-watchers.patch) (`runtime/node/internal/fs/watchers.js`, `runtime/node/internal/uv.js`): increments `porf_uv_signals` on `uv_fs_event_t` init, decrements on `UV_FS_EVENT` close (`porf_uv_signals > 0` polls libuv instead of sleeping under JS timers alone).
Repro: `fs.watch(path, cb).unref()` + `setTimeout`, modify `path`, verify `cb` runs first; `make porffor-fs-watch-check` ([smoke](../porffor/smoke/fs-watch-smoke.mjs)).
Upstream: Ready (2 files; ask about renaming `porf_uv_signals`).

### `26`: runtime/node/ffi: read 32-bit BigInt limbs

[26](../porffor/patches/26-runtime-node-ffi-read-32-bit-bigint-limbs.patch) (`runtime/node/ffi.js`): updates `porf_ffi_u64` for alpha 30 32-bit LE limbs (`limbs[0]` sign, `limbs[1]` count, `limbs[2..3]` low 64 bits); `porf_ffi_bigint` uses `porf_bigint_alloc64` (old layout zeroed 64-bit pointers/ints in generic FFI, incl. 5+ arg `node:sqlite`).
Repro: round-trip `>= 2n ** 51n` (`-1n`, `0x1_0000_0000_0000_0001n`) via `int64`/`pointer` FFI (>4 args or non-specialized `dlopen`); `make porffor-sqlite-check` ([script](../scripts/porffor-sqlite-check.mjs)).
Upstream: Ready (net deletion).

### `27`: runtime/node/child_process: accept `undefined` `maxBuffer`

[27](../porffor/patches/27-runtime-node-child_process-accept-undefined-maxbuffer.patch) (`runtime/node/child_process.js`): maps explicit `undefined` (and `null` in `spawnSync`) `options.maxBuffer` to `Infinity` before validation (`spawnSync`/`execFile`), matching Node (needed by CLI probes like OpenCode version detection).
Repro: `spawnSync('echo', ['hi'], { maxBuffer: undefined })`, `execFile('echo', ['hi'], { maxBuffer: undefined }, cb)`; `make porffor-child-process-check` ([smoke](../porffor/smoke/child-process-smoke.mjs)).
Upstream: Ready; check `null` parity (Node throws `ERR_INVALID_ARG_TYPE` in `execFile`).

### `28`: gc: keep the closure of an unstarted generator

[28](../porffor/patches/28-gc-keep-the-closure-of-an-unstarted-generator.patch) (`compiler/render.js`): marks `call->env` (`TYPES.__porffor_closureenv`) in `porf_coro_gc_scan` (direct coroutine calls lack `callee`, so `call->env` is sole root before first step; GC freed live closures causing crashes/corrupt state writes).
Repro: capture heap object in generator, GC before `.next()`, read value; `make porffor-generator-gc-check` ([smoke](../porffor/smoke/generator-gc-smoke.mjs)).
Upstream: Ready (2 lines); `./selfhost verify`.

### `29`: Windows support

[29](../porffor/patches/29-windows-support.patch) (30 files, `compiler/` & `runtime/`): Windows x64 (`win32`, MinGW-w64 CLANG64) support for the native backend executables bundled with `hexu-server` (upstream targets Linux/macOS):
- **Compiler/modules** (`compiler/{ada,index,modules,parse,precompile,uwebsockets}.js`, `runtime/index.js`): drive/backslash norm, `file:///`, `USERPROFILE` cache, `TEMP`/`TMP` scratch, COFF align cap, 64 MB stack, Win libs, unquoted `spawnSync('xargs', ...)`, `core.autocrlf=false` (uSockets).
- **C shims** (`compiler/render.js` `RUNTIME_HEAD`): `_WIN32` `_setjmp`/`_longjmp`, `VirtualAlloc`/`VirtualFree` `mmap`/`munmap`/`mprotect`/`madvise`, `BCryptGenRandom` `getentropy`, `_fullpath` `realpath`, `GetModuleFileNameA` `readlink`, `sysconf`, `fpurge`/`fcntl` stubs, `O_*`/Winsock errnos, `localtime_s`/`_mkgmtime`, `Sleep(ceil)` `porf_idle_sleep`, UTF-8 UCRT locale, vectored crash diagnostics.
- **Win64 FFI/sockets** (`runtime/node/ffi.js`, `compiler/uwebsockets/porf_uws.cpp`, `runtime/node/internal/uv.js`): `porf_ffi_win64_invoke` float/int dispatch, `LoadLibraryA`/`GetProcAddress`, `WSADuplicateSocketW` HTTP→WS detach, Win32 `SOCKET` in `guessHandle`, `uv_os_sock_t` casts in `setTypeOfService`.
- **Node APIs** (`runtime/node/{c-helpers,child_process,fs,module,os,path,process,tls,url,worker_threads}.js`, `runtime/node/internal/{bytes,fetch,file-url,glob,host,loop,stdin}.js`, `runtime/node/internal/fs/{binding,watchers}.js`): `path.win32` (`resolve`, `relative`, `toNamespacedPath`, `matchesGlob`); Win32 `process` (`ioctl` size, `getrusage`/memory, `uv_kill`, `_putenv_s`, binary stdio); `ROOT` cert store (`CertOpenSystemStoreA`); `-UV_*` errors (`fs/binding.js`, `spawnSync`); `cmd.exe` spawn; `tmpdir`/`EOL`/`devNull`/errno guards; `file://`; file-stdin fallback.
Check: [porffor-release.yml](../.github/workflows/release.yml) (Windows x64).
Upstream: Open issue; split (1) compiler portability, (2) `RUNTIME_HEAD`, (3) `path.win32`, (4) Win64 FFI/`LoadLibraryA`, (5) Node APIs (`process`, `fs`, `tls`, `os`, `child_process`, `uv`, `porf_uws.cpp`); decide on `porf_win_crash`.

### `30`: runtime/node/buffer: `Buffer.concat` empty list

[30](../porffor/patches/30-runtime-node-buffer-concat-empty.patch) (`runtime/node/buffer.js`): returns `Buffer.alloc(0)` when `list.length === 0` (matches Node even with explicit `totalLength`).
Repro: `console.log(Buffer.concat([], 3).length);` (`3`→`0`); `make porffor-node-parity-check` ([bytes.mjs](../porffor/smoke/node-parity/bytes.mjs)).
Upstream: Ready (1 line).

### `32`: runtime/node/ffi: use statically linked libraries

[32](../porffor/patches/32-runtime-node-ffi-use-linked-libraries.patch) (`runtime/node/ffi.js`): under `-DPORF_FFI_LINKED`, replaces `dlopen`/`dlsym`/`dlclose`/`dlerror` with `porf_ffi_linked[]` ([programs.c](../deps/static/programs.c), [speech.c](../deps/static/speech.c)) since static musl Linux lacks `dlopen(3)` (enables `node:sqlite`, `node-pty`, Sherpa speech via `node:ffi`).
Check: Linux static builds, `make porffor-smoke`, `make porffor-pty-check`, `make porffor-speech-check`, `readelf` in [porffor-release.yml](../.github/workflows/release.yml).
Upstream: Downstream only.

### `33`: gc: report span allocation details on OOM

[33](../porffor/patches/33-gc-report-span-allocation-details.patch) (`compiler/render.js`): on `porf_gc_alloc_span` failure, scans free-page bitmap and prints `req`, `type`, `live_bytes`, `free_pages`, `largest_free_run` to `stderr` before `abort()` (separates fragmentation from exhaustion).
Check: [porffor-span-oom-check.ts](../scripts/porffor-span-oom-check.ts).
Upstream: Ready (OOM-path only, zero hot-path cost; standalone or with `34`).

### `34`: gc: scan across run cursor when wrapping in `porf_gc_pool_run`

[34](../porffor/patches/34-gc-pool-run-wrap-across-cursor.patch) (`compiler/render.js`): extends wrap pass of `porf_gc_pool_run` to `min(top, resume + npg - 1)` (skipped if `resume == base`), fixing runs straddling `porf_gc_run_cursor` that caused premature growth/false OOM.
Check: [porffor-span-oom-check.ts](../scripts/porffor-span-oom-check.ts), `make porffor-gc-pause-check`.
Upstream: Ready (3 lines); `./selfhost verify`.

### `35`: gc: mark large heaps in a forked snapshot

[35](../porffor/patches/35-gc-mark-large-heaps-in-a-forked-snapshot.patch) (`compiler/render.js`): Linux, live heap >=32 MB: forks child to mark CoW snapshot into shm while parent runs; tracks promoted blocks via `PORF_GC_B_BORN` (4th bit plane), discards cycle if `WeakRef.deref()` sees snapshot-dead object, sweeps weak structures vs snapshot, sweeps dead pages in ~0.5 ms slices (cuts WS/UI stalls; [measurements](https://github.com/hexuai/hexu/blob/main/docs/performance/performance.md#daemon-latency-with-a-large-heap)).
Check: `make porffor-gc-pause-check` ([smoke](../porffor/smoke/gc-pause-smoke.mjs)).
Upstream: Open issue (`fork`+CoW+shm; share benchmarks + worker-thread interaction).

### `36`: codegen: do not resolve shadowed or unscoped call return types

[36](../porffor/patches/36-codegen-do-not-resolve-shadowed-or-unscoped-call-return-types.patch) (`compiler/codegen.js`): stops `getNodeType` resolving call/`fn.call(...)` return types from unrelated named functions when callee is shadowed (local/param/closure) or target is unscoped function expression (`@noble/curves` E2EE: closure `swap` hit `: void` function, breaking `({ x_2, x_3 } = swap(...))`).
Repro: top-level `function swap(): void {}`, closure `const swap = () => ({ a: 1 })`, assert `swap() != undefined`; `make porffor-call-return-type-check` ([script](../scripts/porffor-call-return-type-check.ts)), `make porffor-standard-client-check`.
Upstream: Ready; re-check post-`1822edd`.

### `37`: builtins: hash BigInt keys by value in collections

[37](../porffor/patches/37-builtins-hash-bigint-keys-by-value-in-collections.patch) (`compiler/builtins/_internal_hashtable.ts`): adds `__Porffor_hashBigInt`; `TYPES.bigint` in `__Porffor_hashSvz` hashes canonical `(sign, limb count, limbs)` identically for inline (`< 2^51`) and heap BigInts (identity hashing `__Porffor_hashIdentity` broke `Map`/`Set` lookups of equal `>= 2^51` E2EE scalars).
Repro: `const a = 1n << 80n, b = (1n << 80n) + 0n; console.log(new Map([[a, 1]]).get(b));` (`undefined`→`1`); `make porffor-node-parity-check` ([values.mjs](../porffor/smoke/node-parity/values.mjs)), `make porffor-standard-client-check`.
Upstream: Ready post-`1822edd`; regen `builtins_precompiled.js`, run `test262` `built-ins/Map` & `built-ins/Set` BigInt tests.

### `38`: gc: throw `RangeError` on span exhaustion

[38](../porffor/patches/38-gc-throw-rangeerror-on-span-exhaustion.patch) (`compiler/render.js`): `porf_gc_span_alloc` formats a diagnostic OOM message (requested bytes, pages, largest free run, free pages, live MB) into a small bytestring when at least one slab page is available and throws `RangeError` instead of `abort()` so JS can catch oversized buffers with a useful message instead of an empty `RangeError` or `SIGABRT`; `porf_alloc_slow` small-object OOM calls `exit(1)` (avoids recursive abort).
Repro: allocate `ArrayBuffer` spans in `try/catch` past `PORF_HEAP_LIMIT`; [porffor-span-oom-check.ts](../scripts/porffor-span-oom-check.ts).
Upstream: Open issue; rebase past `1822edd` without `33`; audit C `porf_alloc` callers across `longjmp`, align `exit(1)` vs `abort()` + `stderr` logging.

### `39`: compiler: size flags for cold compilation units

[39](../porffor/patches/39-compiler-size-flags.patch) (`compiler/index.js`): applies `-fvisibility=hidden` on non-Windows release builds and compiles cold polyfill, thunk trampoline, protocol, syntax highlight, provider, plugin, and third-party units with `-Oz` while keeping hot `zod` v4 core/classic and core server units at the base optimization level.
Check: `make daemon`, `make dist`.
Upstream: Downstream only.

### `40`: gc: mark builtin object roots as objects

[40](../porffor/patches/40-gc-mark-builtin-object-roots-as-objects.patch) (`compiler/render.js`): marks every `getptr_*` root as an object. The root's type came from a function name lookup that included user functions, so a method or named function expression called `performance` or `Math` made the collector read that builtin object as a function. Its header (flags, prototype type, shape ID) became a closure address, and this root no longer kept its properties alive. TypeScript's exports have such a `performance` function: `hexu-paseo-plugin-compiler` read a path string as a closure environment with `0x656d6f68` ("home") slots and died with `SIGSEGV`.
Repro: `const o = { performance() {} }; performance.note = {};`, then allocate past the address in the header; `make porffor-gc-root-type-check` ([smoke](../porffor/smoke/gc-root-type-smoke.mjs)).
Upstream: Ready (2 lines).

### `41`: gc: check block kind and extent before tracing

[41](../porffor/patches/41-gc-check-block-kind-and-extent-before-tracing.patch) (`compiler/render.js`): a reference that disagrees with its block about being a function or closure environment keeps the block alive but traces it as the kind it was allocated with. Closure environments, coroutines, promises, promise reactions, ropes, collections, regular expressions and weak arrays are traced only when their header and slots fit their block. A wrong reference can then no longer send the collector outside a block.
Check: `make porffor-gc-root-type-check` passes with `40` or `41` alone and crashes with neither; `make porffor-generator-gc-check`, `make porffor-gc-pause-check`.
Upstream: Ready; propose after `40`.

### `42`: codegen: keep loop captures with their function

[42](../porffor/patches/42-codegen-keep-loop-captures-with-their-function.patch) (`compiler/codegen.js`) keeps per-iteration snapshots on the closure that owns them. When a nested callback invokes a captured function, that function carries its own environment. Copying its loop bindings into the caller's snapshot can try to read a renamed local outside its scope. Run `make porffor-loop-closure-check`.

## Dependency patches (`patches/porffor-node-modules/`)

Applied to `paseo/node_modules/` by `make patches` after `make porffor-deps`.

### `43`: Retry the Ada download

[43](../porffor/patches/43-compiler-retry-ada-download.patch) gives the Ada source download bounded retries for transient failures, including DNS errors. It verifies the pinned release archive's SHA-256 before extraction.

### `44`: gc: segregate small slab and large span page placement

[44](../porffor/patches/44-gc-segregate-small-and-large-page-placement.patch) (`compiler/render.js`): removes the shared next-fit `porf_gc_run_cursor` in `porf_gc_pool_run` and places multi-page small slabs (`2..31` pages, `< 256 KiB`) first-fit low-up from `porf_gc_free_page_cursor` while scanning large spans (`>= 32` pages, `>= 256 KiB`) top-down from `porf_heap_top`. Previously, allocating a large transient span moved the shared next-fit cursor into high addresses and caused subsequent pinned 2-6 page small slabs to be planted throughout the 2 GiB arena, fragmenting 1+ GiB of free space into 2-3 MiB slivers and causing span OOM `RangeError`s.
Check: [porffor-span-oom-check.ts](../scripts/porffor-span-oom-check.ts), `make porffor-gc-pause-check`.
Upstream: Ready.

### `45`: runtime/node/child_process: wire `options.windowsHide` to `UV_PROCESS_WINDOWS_HIDE`

[45](../porffor/patches/45-runtime-node-child_process-windows-hide.patch) (`runtime/node/internal/uv.js`, `runtime/node/child_process.js`): forwards `options.windowsHide` into `UV_PROCESS_WINDOWS_HIDE` in `porf_uv_spawn` (`spawn`/`fork`) and `runSync` (`spawnSync`/`execFileSync`/`execSync`). Previously `windowsHide: true` was ignored, so Windows child processes (daemon worker, plugins, workers) inherited the calling CLI console or flashed a console window and exited with `STATUS_CONTROL_C_EXIT` (`0xC000013A` / `3221225786`) when the CLI console closed.
Check: Windows CI release build and `child_process` spawns.
Upstream: Ready.

### `bcryptjs-cipher` (dependency patch)

[bcryptjs-cipher.patch](../porffor/node-modules-patches/bcryptjs-cipher.patch) (`paseo/node_modules/bcryptjs/index.js`): Blowfish `_encipher` Feistel rounds in inline u32 C (`Porffor.c`) under Porffor (`process.versions?.v8 === "0.0.0"`); salt/cost/password/verify stay JS (pure-JS cost-12 bcrypt took 8 to 35 s, missing CLI auth deadlines).
Check: `make porffor-bcrypt-check` ([smoke](../porffor/smoke/bcrypt-smoke.mjs)).
Upstream: Downstream only.
