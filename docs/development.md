# Development

## Prerequisites

- Rust with the toolchain pinned in the [release workflow](../.github/workflows/release.yml) (`1.101.0`).
- Optional `gust` for distributed Rust compilation. Plain `cargo` supports the same options.
- Node.js 24+, Zig 0.17.1 on Linux, CMake, Zstd, and Python 3 for native backend builds.
- A sibling [hexu-paseo](https://github.com/hexuai/hexu-paseo) checkout at the `HEXU_PASEO_COMMIT` in the release workflow. Set `HEXU_PASEO_DIR` to use a different location.
- A sibling [hexu](https://github.com/hexuai/hexu) checkout at `HEXU_PLUGINS_COMMIT` for bundled plugins. Set `HEXU_PLUGINS_DIR` to point to a different checkout's `plugins/` directory.
- Go 1.27.5 for the Shared Board helper. Packaging builds it from `shared-board/transport` beside the native plugin in `plugin-runtime/prebuilt/`. Other plugin sets skip it.

## Build and test

Test the Rust launcher, gateway, warm-handover FSM, capability scope validator, and WASM host, plus documentation verification:

```sh
gust cargo test --locked -j 64
python3 scripts/check-docs.py
```

Follow the canonical [Hexu documentation standard](https://github.com/hexuai/hexu/blob/main/docs/documentation-standard.md) when editing Markdown files.

Run the Porffor compiler and runtime smoke checks:

```sh
make porffor-smoke PORFFOR_JOBS="$(nproc)"
```

Build the self-extracting server release:

```sh
make porffor-deps
make dist PORFFOR_JOBS="$(nproc)"
```

When testing a daemon, use a temporary home and a spare loopback port. Set `HOME`, `HEXU_HOME`, and `PASEO_HOME` to isolated directories. Keep the existing daemon on port `6767` available.

Run the Linux loopback benchmark against the gateway and a test backend (measures round-trip latency, throughput, and gateway RSS):

```sh
gust cargo test --locked -j 64 --release -p hexu-server --test gateway benchmark -- --ignored --nocapture
```

## Gateway source map

| Path | Responsibility |
| --- | --- |
| `src/server.rs` | Unpacked `hexu-server` entry point for `daemon run`, `serve`, `daemon handover`, `--version`, and CLI passthrough |
| `src/gateway.rs` | Tokio listener, transparent TCP/WebSocket forwarding, and signal handling |
| `src/handover.rs` | `updates.replacement` v1 warm-handover FSM, `handover.json` control plane, and Unix `SCM_RIGHTS` listener fd transfer |
| `src/systemd.rs` | Linux `sd_notify` (`MAINPID` / `READY=1`) integration |
| `src/wasm.rs` | Import-free ABI v1 `wasmi` server plugin host with strict memory, message, frame, and fuel limits |
| `src/capability_scope.rs` | `HEXU_CAPABILITY_SCOPE_CONFIG` parser and fail-closed startup enforcement |
| `src/listener_config.rs` | Listener bind target and `HEXU_GATEWAY_PUBLIC_URL` validation |
| `src/projection/mod.rs` | Snapshot and revision-ordered session projection interface |
| `src/crash.rs`, `src/daemon_log.rs` | Redacted crash records (`~/.hexu/crashes`) and `daemon.log` scanner |
| `src/backend/mod.rs`, `src/backend/paseo.rs` | `Backend` lifecycle contract and `PaseoBackend` supervisor adapter |
| `scripts/build-porffor-plugin-so.mjs`, `scripts/plugin-host/` | Compile plugin UIs for `hexu-ui` (`scripts/stage-plugin-ui-compiler.ts` stages both into `plugin-runtime/`) |
| `launcher/Cargo.toml`, `src/main.rs` | `hexu-server-launcher` self-extracting package and `--unpack` entry point |
| `scripts/stage-gateway.ts`, `porffor/gateway.patch` | Stage native compiler inputs and apply gateway adapter patches to disposable copies |

## Make targets

| Target | Outcome |
| --- | --- |
| `make porffor-compiler` | Fetch pinned Porffor, apply local patches, and precompile |
| `make porffor-smoke` | Run native compiler, GC, FFI, and Node-parity smoke tests |
| `make porffor-latest` | Advance the Porffor pin to the latest upstream alpha and run smoke checks |
| `make gateway` | Compile the standalone Tokio gateway |
| `make porffor-cli` | Build the gateway and compile the sibling Paseo backend CLI |
| `make daemon` | Compile the backend supervisor and workers |
| `make dist` | Stage the gateway, backend executables, and plugins, build the distribution launcher, and write its checksum |

## Releases

Use `hexu-server-vX.Y.Z` to version the server bundle independently of its backend and plugins, and follow the [Hexu release notes standard](https://github.com/hexuai/hexu/blob/main/docs/release-notes-standard.md). The [release workflow](../.github/workflows/release.yml) also accepts legacy tags for compatibility. It embeds the tag in the gateway, then checks it with `hexu-server --version` and in the packaged backend's WebSocket handshake. The bundled `paseo` compatibility binary continues to report the backend version.

1. Tag `hexu-server-vX.Y.Z` and push.
2. `.github/workflows/release.yml` checks out `hexuai/hexu-paseo` and `hexuai/hexu` plugins, builds Linux x64 (on `sortie`), Windows x64 (`windows-2025` MSYS2 CLANG64), and macOS (`arm64` and `x64`), installs the Linux and Windows builds on clean runners to verify every bundled plugin starts without runtime compilation (`scripts/check-release.ts`), verifies `SHA256SUMS`, and publishes the GitHub release. Raise `HEXU_PASEO_COMMIT`, `HEXU_PLUGINS_COMMIT`, or `TRANSCRIBE_TAG` in a pull request to ship newer pins.
